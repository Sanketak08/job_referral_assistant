import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { RunFinishedEvent, RunKind, TabId } from '@jobhunt/shared';
import {
  APPROVAL_TIMEOUT_MS,
  CLAUDE_BIN,
  IDLE_PROCESS_MS,
  REPO_ROOT,
  type TabPreset,
} from '../config.ts';
import { recordEvent as record } from '../events.ts';
import { broadcast } from '../live.ts';
import { cancelApprovals } from '../mcp/approvals.ts';
import { createParser } from '../parser/parse.ts';
import * as store from '../store/db.ts';
import { buildArgs } from './args.ts';

/**
 * One live `claude` process per tab. It stays alive between turns, like a terminal session, so
 * its MCP servers keep their state: Playwright's browser stays open with a half-filled form while
 * Claude waits for an answer. Each turn is recorded as its own run.
 */
interface Proc {
  /** Used in the approval MCP URL, so a permission request finds the turn it belongs to. */
  id: number;
  tab: TabId;
  preset: TabPreset;
  child: ChildProcessWithoutNullStreams;
  sessionId: string | null;
  /** The turn in progress, or null while the process waits for the next message. */
  turn: { runId: number; kind: RunKind } | null;
  /** Messages that must wait for the current turn to end (sent during /compact). */
  queued: string[];
  /** The CLI reports a running total; each turn's cost is the difference. */
  costSoFar: number;
  /** Stop or retire was requested, so an exit is expected. */
  ending: boolean;
  stderrTail: string;
  idleTimer?: NodeJS.Timeout;
}

export interface RunOptions {
  kind: RunKind;
  prompt: string;
  /** Shown in the UI instead of the prompt. */
  display?: string;
  /** Continue this Claude session; null starts a new one. */
  resumeSessionId: string | null;
}

const STOP_GRACE_MS = 5000;
const STDERR_TAIL_CHARS = 2000;

const procs = new Map<TabId, Proc>();
const procsById = new Map<number, Proc>();
let nextProcId = 1;

/** True while a turn is in progress (an idle process between turns does not count). */
export function isRunning(tab: TabId): boolean {
  return procs.get(tab)?.turn != null;
}

/** The turn a permission request from process `procId` belongs to. */
export function currentTurn(procId: number): { runId: number; tab: TabId } | null {
  const proc = procsById.get(procId);
  return proc?.turn ? { runId: proc.turn.runId, tab: proc.tab } : null;
}

/**
 * Starts a turn. It reuses the tab's live process when it is idle in the session being continued;
 * otherwise it retires that process and starts a new one (with --resume when continuing).
 */
export function startRun(tab: TabPreset, options: RunOptions): number {
  const existing = procs.get(tab.id);
  if (existing?.turn) throw new Error(`${tab.label} is already running`);

  const reuse =
    existing &&
    !existing.ending &&
    options.resumeSessionId !== null &&
    existing.sessionId === options.resumeSessionId;

  const proc = reuse ? existing : spawnProc(tab, options.resumeSessionId, existing);
  return beginTurn(proc, options);
}

function beginTurn(proc: Proc, { kind, prompt, display, resumeSessionId }: RunOptions): number {
  clearTimeout(proc.idleTimer);
  const runId = store.createRun(proc.tab, kind, display ?? prompt);
  proc.turn = { runId, kind };
  record(runId, proc.tab, {
    type: 'run_started',
    prompt,
    kind,
    resumedSessionId: resumeSessionId,
    ...(display ? { display } : {}),
  });
  writeUserMessage(proc, prompt);
  return runId;
}

function spawnProc(tab: TabPreset, resumeSessionId: string | null, previous?: Proc): Proc {
  if (previous) retire(previous);

  const id = nextProcId++;
  const child = spawn(CLAUDE_BIN, buildArgs(tab, id, resumeSessionId), {
    cwd: REPO_ROOT,
    env: claudeEnv(),
  });
  const proc: Proc = {
    id,
    tab: tab.id,
    preset: tab,
    child,
    sessionId: resumeSessionId,
    turn: null,
    queued: [],
    costSoFar: 0,
    ending: false,
    stderrTail: '',
  };
  procs.set(tab.id, proc);
  procsById.set(id, proc);

  // EPIPE here means the process already exited; 'close' reports that, so don't crash on it.
  child.stdin.on('error', () => {});

  const parse = createParser();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    for (const event of parse(line)) {
      if (event.type === 'run_finished') {
        endTurn(proc, event);
        continue;
      }
      if (event.type === 'session') {
        proc.sessionId = event.sessionId;
        if (proc.turn) store.setRunSession(proc.turn.runId, event.sessionId);
        setTabSession(proc.tab, event.sessionId);
      }
      if (proc.turn) record(proc.turn.runId, proc.tab, event);
    }
  });

  readline.createInterface({ input: child.stderr }).on('line', (line) => {
    proc.stderrTail = `${proc.stderrTail}${line}\n`.slice(-STDERR_TAIL_CHARS);
    if (proc.turn) record(proc.turn.runId, proc.tab, { type: 'log', text: line });
  });

  child.on('error', (err) => {
    proc.stderrTail += `Could not start ${CLAUDE_BIN}: ${err.message}`;
    // A process that never spawned emits no 'close', so clean up here.
    if (child.pid === undefined) onExit(proc, null);
  });
  child.on('close', (code) => onExit(proc, code));
  return proc;
}

/** Claude finished its turn. The process stays alive, waiting for the next message. */
function endTurn(proc: Proc, result: RunFinishedEvent): void {
  const turn = proc.turn;
  if (!turn) return;
  proc.turn = null;

  const total = result.costUsd;
  const event: RunFinishedEvent = {
    ...result,
    // On Stop the CLI still writes an error result before exiting; it was stopped on purpose.
    status: proc.ending ? 'stopped' : result.status,
    costUsd: total === null ? null : Math.max(0, total - proc.costSoFar),
  };
  if (total !== null) proc.costSoFar = total;

  cancelApprovals(turn.runId);
  store.finishRun(turn.runId, event.status, event.costUsd);
  record(turn.runId, proc.tab, event);

  if (proc.queued.length) {
    const prompt = proc.queued.join('\n\n');
    proc.queued = [];
    beginTurn(proc, { kind: 'message', prompt, resumeSessionId: proc.sessionId });
    return;
  }
  proc.idleTimer = setTimeout(() => retire(proc), IDLE_PROCESS_MS);
  proc.idleTimer.unref();
}

function onExit(proc: Proc, exitCode: number | null): void {
  clearTimeout(proc.idleTimer);
  if (procs.get(proc.tab) === proc) procs.delete(proc.tab);
  procsById.delete(proc.id);

  const turn = proc.turn;
  proc.turn = null;
  if (!turn) return; // exited while idle: nothing was in progress

  cancelApprovals(turn.runId);
  const event: RunFinishedEvent = proc.ending
    ? { ...emptyResult(), status: 'stopped' }
    : {
        ...emptyResult(),
        status: 'error',
        result: proc.stderrTail.trim() || `${CLAUDE_BIN} exited with code ${exitCode}`,
      };
  store.finishRun(turn.runId, event.status, event.costUsd);
  record(turn.runId, proc.tab, event);
}

export type Delivery = 'sent' | 'queued';

/**
 * Hands a chat message to the tab's running turn; Claude reads it at its next step, as when
 * typing into a busy terminal. During /compact it waits and becomes the next turn. Returns null
 * when no turn is running, so the caller starts one (reusing the live process).
 */
export function sendToRun(tab: TabId, text: string): { runId: number; delivery: Delivery } | null {
  const proc = procs.get(tab);
  if (!proc?.turn) return null;
  if (proc.turn.kind === 'compact') {
    proc.queued.push(text);
    return { runId: proc.turn.runId, delivery: 'queued' };
  }
  writeUserMessage(proc, text);
  record(proc.turn.runId, proc.tab, { type: 'user_message', text });
  return { runId: proc.turn.runId, delivery: 'sent' };
}

function writeUserMessage(proc: Proc, text: string): void {
  const line = { type: 'user', message: { role: 'user', content: text } };
  proc.child.stdin.write(`${JSON.stringify(line)}\n`);
}

/** Interrupts the running turn like Ctrl+C and ends the process (the browser closes too). The
 *  Claude session stays on disk, so the chat box can continue it. */
export function stopRun(tab: TabId): boolean {
  const proc = procs.get(tab);
  if (!proc?.turn) return false;
  proc.queued = [];
  kill(proc);
  return true;
}

/** New session: end the live process so nothing carries over. */
export function endSession(tab: TabId): void {
  const proc = procs.get(tab);
  if (proc) retire(proc);
  setTabSession(tab, null);
}

/** Ends an idle process gracefully: closing stdin lets Claude Code shut its MCP servers down. */
function retire(proc: Proc): void {
  if (proc.ending) return;
  if (proc.turn) return void kill(proc);
  proc.ending = true;
  clearTimeout(proc.idleTimer);
  if (procs.get(proc.tab) === proc) procs.delete(proc.tab);
  proc.child.stdin.end();
  setTimeout(() => proc.child.kill('SIGKILL'), STOP_GRACE_MS * 2).unref();
}

function kill(proc: Proc): void {
  proc.ending = true;
  proc.child.stdin.end();
  proc.child.kill('SIGINT');
  setTimeout(() => {
    if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill('SIGKILL');
  }, STOP_GRACE_MS).unref();
}

/**
 * Ends every process when the server shuts down (Ctrl+C, nodemon restart), so no Claude keeps
 * working with nobody listening. Their sessions can be continued from the chat box.
 */
export function stopAllRuns(): void {
  for (const proc of procsById.values()) proc.child.kill('SIGINT');
}

export function setTabSession(tab: TabId, sessionId: string | null): void {
  store.setTabSession(tab, sessionId);
  broadcast({ type: 'session', tab, sessionId });
}

function emptyResult(): RunFinishedEvent {
  return {
    type: 'run_finished',
    status: 'error',
    result: null,
    costUsd: null,
    durationMs: null,
    numTurns: null,
  };
}

function claudeEnv(): NodeJS.ProcessEnv {
  // With ANTHROPIC_API_KEY set, Claude Code bills the API instead of the Max plan.
  const env: NodeJS.ProcessEnv = { ...process.env, MCP_TOOL_TIMEOUT: String(APPROVAL_TIMEOUT_MS) };
  delete env.ANTHROPIC_API_KEY;
  return env;
}
