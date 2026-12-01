# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

An agent-driven daily job-hunt workflow run entirely through Claude Code skills and MCP servers (no Python entry point). Ask Claude to "run daily pipeline" and it executes the skills below. Runs on macOS only.

## Layout

- `.claude/skills/` — the workflow (source of truth). `.agents/skills/` is an older copy; edit `.claude/skills/`.
- `.claude/settings.json` — shared permissions (everything allowed, `bypassPermissions`). `.claude/settings.local.json` — gitignored, holds the MCP secrets as `env` values.
- Claude in Chrome (`mcp__claude-in-chrome__*`) comes from the Chrome extension, not `.mcp.json`; start Claude with `--chrome` (the UI passes it for Search and Apply).
- `.mcp.json` — MCP servers: `playwright`, `apify`, `apollo-io`, `tavily`, `gmail`. Secrets are `${VAR}` references filled from `settings.local.json`.
- `.agents/jobspy_mcp.py` — JobSpy MCP server. `search_and_filter` runs the LinkedIn part of Tier 4 with every hard filter applied in code by `.agents/jobspy_search.py` (also runnable directly). `scrape_free_job_boards` is a single raw search. Progress: `output/jobspy_last_run.log`; results: `output/jobspy_results_*.json`.
- `.agents/gmail_mcp.py` — custom Gmail SMTP MCP server (tool `send_email_with_attachment(to_email, subject, body, attachment_path)`, uses `GMAIL_ADDRESS` / `GMAIL_APP_PASSWORD`). Needs the `mcp` Python package.
- `input/profile.yaml` — candidate source of truth (titles, exclusions, tech stack, answers to form fields, `email_signature`). `input/resumes/` holds the PDFs (`Sanket_Backend_Engineer_EU.pdf`, `Sanket_Data_Engineer_EU.pdf`, `Sanket_Agentic_AI_Engineer_EU.pdf`).
- `output/` — `daily_jobs_[DATE]_[TIME].csv`, `applied_jobs.csv` (no header: `Job Link, Timestamp`), `contacted_people.csv`.
- `ui/` — local web UI (TypeScript, npm workspaces: `shared`, `server`, `web`) that runs the skills through `claude -p`: Search/Apply/Referral tabs with chat (`--resume`), Matches table from the latest CSV with handoff to Apply/Referral, Allow/Deny approvals via `--permission-prompt-tool` (a tiny MCP server at `/mcp/<runId>`), run history, a profile editor, and "Edit with Claude" for the profile and each tab's skill (a hidden `editor` tab in `config.ts`, prompts in `editPrompt`). Per-tab presets, models, MCP servers and ask rules live in `ui/server/src/config.ts`. Start with `./start.sh`; see `ui/README.md`. Check with `npm run typecheck && npm run lint` in `ui/`.
- Runs started from the UI use `--permission-mode manual`, not the `bypassPermissions` default, so tools outside a tab's allow list wait for an Approve click. Skills should still ask in plain text before submitting or sending; `AskUserQuestion` is disabled in UI runs.
- `scratch/` — one-off Playwright scripts; root PNGs and `hyra_job.html` are throwaway artifacts.

## Skills (run in order by `daily-pipeline`)

1. `job-search-phase` — Tier 1: public ATS JSON APIs (Greenhouse/Lever/Workday); Tier 2: target companies; Tier 3: EU open APIs; Tier 3b: Indeed connector; Tier 4: JobSpy (LinkedIn) + extra boards (Xing, Reed, NoFluffJobs, BerlinStartupJobs) via headless Playwright in `scripts/fetch_boards.py`; Tier 5: Welcome to the Jungle (Matches page only, filters saved as preferences per title × country set of ≤5) read only through Claude in Chrome in the logged-in browser (`browser_device_id`), Source `welcometothejungle`, freshness/snapshot via `fetch_boards.py --group wttj --from`. Hard-discard jobs older than 24h, dedupe against `applied_jobs.csv`, score against the profile, write `daily_jobs_[DATE]_[TIME].csv` (`Job Title, Company, Date Posted, Match Score, Ranking, Source, Job Link`). Output only the file path.
2. `job-application-phase` — Resolves aggregator links to the company's own form (known ATS → WebSearch → Tavily → Claude in Chrome → skip, every skip reported). Claude in Chrome on LinkedIn/Indeed is read-only and capped (5 and 10 pages a day, logged in `output/chrome_usage_log.csv`); WTTJ jobs are applied to in Chrome. Playwright MCP fills each direct ATS form from `profile.yaml`. Mandatory field unknown → pause and ask; optional unknown → leave blank. Upload the resume, screenshot, **wait for explicit approval before submit**, then log to `applied_jobs.csv`.
3. `job-referral-phase` — Tavily finds 5–6 engineers per company (Principal/Staff/Senior first, step down to mid/junior; never managers, directors or recruiters). Pause for the user to supply business emails (Apollo is not used for this step in the skill text). Draft plain human emails (no "delve", no em dashes, no generic openings, append `email_signature`), get approval, send via Gmail MCP with the PDF attached (never a Drive link), log to `contacted_people.csv`.

`daily-pipeline` ends with only "Pipeline Complete." (no summaries).

## Rules that apply everywhere

- Never invent profile data; ask when a mandatory answer is missing.
- Even though permissions are fully open, keep the human gates: approval before submitting an application and before sending any email.
- Never commit secrets; `.agents/mcp_config.json` contains hardcoded keys and is now gitignored.
