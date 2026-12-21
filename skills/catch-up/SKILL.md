---
name: catch-up
description: Trigger this if the user says "catch up" or "catch me up".
---

# Catch Up

Bring the user back into flow on a stale thread with minimal cognitive load, or clear it out completely if the work is no longer needed.

A `catch up` request authorizes:
- Closing this thread's own PR and obsolete issues with a 1-line reason.
- Posting a handoff comment on a teammate's superseding PR (via `leaving-pr-comments`).
- Rebasing this thread's branch onto the default branch with `--force-with-lease`.
- Cleaning up resources started by this thread and settling the thread in T3 Code on `DROP`.

Never merge or close a teammate's PR. Leave dirty uncommitted user edits untouched.

## 1. Check reality against live repo & GitHub

Run `git fetch origin` and verify against the current default branch and live GitHub state:
1. Is this thread's PR already merged or closed?
2. Does the problem still exist on `origin/<default-branch>` (not already fixed, moved, or obsolete)?
3. Is a teammate's PR already further along on the same fix?
4. Is this work still significant enough to deserve the user's attention?

Choose **DROP** only when the evidence is clear. Choose **CONTINUE** when the work is still needed or borderline.

## 2. If DROP (work no longer needed)

1. **Close own PR / obsolete issues** with a concise 1-line reason.
2. **Teammate handoff:** if closing in favor of a teammate's open PR, comment on theirs (using `leaving-pr-comments`) linking our closed PR and asking them to ping if theirs won't merge.
3. **Safe cleanup:** stop dev servers, watchers, preview processes, temp DBs, or branches started by this thread **strictly by their recorded handle/PID/name**. Never kill processes by port, generic process name, or wildcard pattern. Leave shared data and dirty user worktree files untouched and note them. Call `unwatch_pull_request` if watching a PR.
4. **Settle:** in T3 Code, call `t3_thread_organize` with `settle` as the last tool call, then post a brief 2–3 line receipt. On any failure, report the blocker and leave the thread unsettled.

## 3. If CONTINUE (work still needed)

1. **Modernize the branch/PR:**
   - If the goal still holds but the implementation no longer fits `origin/<default-branch>`, stop and propose a short rewrite path instead of forcing a messy rebase.
   - Otherwise rebase onto `origin/<default-branch>` (push with `--force-with-lease` if a PR exists; leave dirty edits untouched) and run covering checks.
2. **15-second ELI5 summary** (leave thread unsettled; no commit logs or diff play-by-play):
   - **What this is:** 1 sentence on the problem and why it still matters.
   - **Where it's at:** PR/issue links, what's built, rebase/CI/review status.
   - **What's left:** short bullets on actual blockers or remaining work.
   - **Next step:** one concrete recommended action or single decision.
