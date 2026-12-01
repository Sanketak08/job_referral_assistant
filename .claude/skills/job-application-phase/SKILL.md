---
name: job-application-phase
description: Automates ATS form filling using Playwright, and Claude in Chrome for logged-in sites such as Welcome to the Jungle, strictly handling mandatory vs. optional fields.
---
# Job Application Phase

## Tools
- **Playwright MCP** (`mcp__playwright__*`): an isolated browser with no user logins. Fills direct ATS forms (Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Recruitee, Personio, company career sites).
- **Claude in Chrome** (`mcp__claude-in-chrome__*`): the user's real Chrome, already logged in to their accounts. Used to find an application link the other methods could not find, and to apply on sites where the user is logged in (Welcome to the Jungle). Load the tools you need in one ToolSearch call. When more than one browser or Chrome window is connected and Claude in Chrome asks which to use, always pick the **first one listed** (the user's primary browser) without asking. Call `tabs_context_mcp` first, open a new tab with `tabs_create_mcp`, work only in tabs you opened, and close them when the job is done. Never touch the user's own tabs, never click anything that raises a browser dialog, and stop and report after 2-3 failed attempts at the same action. If Chrome is not connected, say so and treat the Chrome step as unavailable (continue with the next fallback).

## Account safety (read before any Chrome step)
Chrome acts as the user, on accounts they rely on for referrals. Protect them over finishing a job.
- **LinkedIn** (high risk: it watches for automated browsing on logged-in accounts and can restrict them):
  - At most **5 LinkedIn pages per day** through Chrome, across all runs. Before each one, read `output/chrome_usage_log.csv` (no header: `Date, Site, URL`, date in `system.timezone`), count today's `linkedin` rows, and skip the Chrome step when the cap is reached. Append one row per page opened.
  - Read-only: open the job page, read it, close it. Never click Apply, Easy Apply, Connect, Follow, Message or Save. Never open search results, never page through lists, never open profiles.
  - Wait 20-40 seconds between LinkedIn page loads, and open one page at a time.
  - If LinkedIn shows a security check, CAPTCHA, "unusual activity" or sign-in prompt: stop at once, do not retry, append `Date, linkedin, BLOCKED` to the log (no more LinkedIn Chrome use that day), and tell the user.
- **Indeed** (lower risk, same idea): at most **10 Indeed pages per day** (logged as `indeed`), read-only, 10-20 seconds apart, same stop rule.
- **Welcome to the Jungle, company career sites and ATS pages:** no account risk; no cap. Welcome to the Jungle access is pre-granted, so do not stop to ask about it.
- Never log in, sign up, accept new terms, change account settings, or enter a password for the user. If a page needs a login the user does not already have in Chrome, skip the job and say so.

## Steps
1. **Load Queue**: Read target URLs from the newly generated `daily_jobs_[DATE]_[TIME].csv`.
2. **Resolve the Application Link** (never skip a job only because its link is not a direct application form):
   - **Direct ATS links:** use them as they are.
   - **`welcometothejungle` links** (Source `welcometothejungle` or a welcometothejungle.com URL): open the job directly in Claude in Chrome; the user is logged in there. If the apply button leads to an external company page, use that page (and it may be filled with Playwright, see step 3). If the application is on WTTJ itself, apply there in Chrome.
   - **LinkedIn / Indeed / other aggregator links:** find the company's own application page in this order, and stop at the first that finds it:
     1. **Known ATS:** check the company's ATS API when known (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable; tokens are in `profile.yaml` under `job_search.discovery`).
     2. **WebSearch:** search for the company's careers page / ATS posting with the job title, company and location.
     3. **Tavily:** `tavily_search` (and `tavily_extract` on the best candidate page) with the same details.
     4. **Claude in Chrome:** open the aggregator posting in the user's Chrome and read the apply link (the "Apply on company website" target). Follow **Account safety**: for LinkedIn and Indeed only within the daily cap, read-only. When the queue has many LinkedIn links, save Chrome for the ones WebSearch and Tavily could not resolve, highest Match Score first; once the cap is used up, skip the rest.
     5. **Skip:** if nothing above found a direct application page, skip the job.
   - For every candidate page, confirm the match by company, title and location, and check that the posting is still open.
   - **Always tell the user about every skipped job:** one line each with the company, the title, the CSV link and what was tried (`WebSearch: not found | Tavily: not found | Chrome: LinkedIn cap reached`). List them together at the end of the run as well, so none goes unnoticed.
   - Do not log in to aggregators and do not ask the user to log in. Only pause for the user if the company's own site requires an account (e.g. Workday) or shows a CAPTCHA.
3. **Open the form**:
   - Direct company/ATS forms: open with Playwright MCP (`browser_navigate`).
   - Forms on Welcome to the Jungle, or forms that only work with the user's login: use Claude in Chrome.
   - Never use Chrome to fill a form on LinkedIn or Indeed (no Easy Apply).
4. **Smart Data Mapping**: Fill the form from `input/profile.yaml` (Playwright `browser_fill_form`; in Chrome `form_input` / `computer`).
   - Check `candidate.application_answers` in `profile.yaml` first (salary, notice period, work authorization, diversity answers, language levels, etc.) before treating a question as unknown.
   - **Mandatory Fields:** Must be filled. If a mandatory field cannot be explicitly answered by `profile.yaml`, pause execution and prompt the user.
   - **Optional Fields:** If the answer exists in `profile.yaml`, fill it. If the answer is unknown or missing, leave it blank and proceed. Do not pause execution for unknown optional fields.
   - In Chrome, check fields the site pre-filled from the user's account (WTTJ profile) against `profile.yaml`, and correct them only from the profile.
5. **Resume Upload**: Attach `input/resumes/*.pdf` (Playwright `browser_file_upload`). Select the resume based on the job title and location, or default to `Sanket_Backend_Engineer_EU.pdf` if no match is found. In Chrome, if the site already holds a resume on the user's account, make sure the selected one is the right PDF; if Chrome cannot attach the file, pause and ask the user to attach it in their Chrome tab, then continue.
6. **Review Gate**: Capture a screenshot (Playwright `browser_take_screenshot`, or Chrome `computer` screenshot), present it to the user, and wait for the "Approve" command. Never submit without it, in either browser.
7. **Finalize & Log**:
   - Click submit in the browser that holds the form. Append the Job URL to `applied_jobs.csv`; when the application was done on another page than the CSV link (company page, or the external page a WTTJ job led to), log both the original CSV link and the application URL so the job is not picked up again.
   - The CSV must strictly contain these columns: `Company, Job Title, Job Link, Timestamp`
   - Close any Chrome tabs you opened for the job.
