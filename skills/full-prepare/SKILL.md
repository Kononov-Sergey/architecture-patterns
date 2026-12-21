---
name: full-prepare
description: >-
  Trigger this if the user says "full prepare", "FullPrepare",
  "full-prepare", or "фулл препэр" after describing a task.
  Write a plan and TODO, using Lite for small reversible tasks. No implementation.
---

# Full Prepare

The user described a task and said full prepare. Finish at two plan files
and a short report. Do not change product code, commit, or open a PR.

No task in the thread: ask once what to do, then stop. Do not launch agents.

Write the chat report and both plan files in the language of the task
description (the first message that invoked full prepare, or the earlier
message that described the task if the trigger alone is empty). Pass that
language to every child. Section titles and checklist labels use that
language. Keep protocol tokens in English: `VERDICT`, `PROPOSAL`, `AGREE`,
`PATCH`, `BLOCKER`, `PREFERENCE`, `PRODUCT`, `NEED_FACT`, `APPLIED`,
`REBUTTED`, `NEED_USER`, `OPEN`, `DECISIONS`, `TODO`, `PLAN`.

## 0. Choose depth before delegation

Snapshot `git status --short`. Inspect the task, directly affected code,
callers and available checks yourself. Estimate expected pain from how
likely a revision is and how costly it would be. A one-line migration can
be high risk. Decide before any capability lookup or research delegation.

**Lite** only when all hold:
- One clear local outcome, established implementation pattern and simple undo.
- A focused check can demonstrate success. No unresolved product choice.
- No shared contract, persistent data, permissions, security, concurrency,
  cross-service behavior, deployment or irreversible side effects change.

Example: rename a local button label and verify the rendered text.
The current parent writes both files directly per §5. Keep the plan to
goal, evidence (path and symbol), change and verification. Use one TODO
with a testable result. No child agents, architecture rounds or empty
sections. Report Lite, why, file paths and the check in a few lines.
Stop here. If inspection uncovers wider impact, switch to Full before writing.

**Full** for everything else, uncertainty, or an explicit request for both
architects or deep review. A bare `full-prepare` allows automatic selection.
Never select Lite because of a quota failure.

## Models (Full only)

Follow [preferred-models](../preferred-models/SKILL.md) for all settings.
Researcher / NEED_FACT = Composer Fast, Lead A = Astra xhigh, Critic B =
Neon xhigh. If any required role is unavailable, cancel unused running tasks,
report the missing role and stop without plan files or model substitution.

Every prepare child: `isolation: "shared"`, new `clientRequestId`,
`mode: "async"`. End the turn and follow `next`. Do not poll
`task_status`. Do not use `mode: "wait"` (45s caps kill healthy digs).
After each child finishes, read untruncated text via `t3_thread_read` when
`task_status.summary` clips. Children do not see parent history: put the
task verbatim and the full dossier in every brief.

Compare git status with the initial snapshot after each child. Restore only
edits attributable to that child. Preserve unrelated edits. Only the parent
writes the two files after closure.

## 1. Dossier

One Composer Fast researcher (`role: "research"`). Brief:

    Facts only. Do not edit, commit, write files, propose architecture,
    or start subagents.
    Repo: <abs path>
    Task verbatim: <task>
    User constraints: <constraints or "none">
    Write TASK, FACTS, CONSTRAINTS, TESTS, UNKNOWN, and NOT FOUND in <language>.
    Read the code, schemas, routes, tests, project rules, and plans.
    Anything missing from the repo or the task is an UNKNOWN item.
    Do not read secrets from .env, and do not quote them.
    Reply:
    TASK
    FACTS — path:line and what the code does now
    CONSTRAINTS
    TESTS — what exists and the command that runs it
    UNKNOWN
    NOT FOUND — what the task seems to assume is not in the repo

Drop recommendations. Do not write the dossier to disk.

When the sibling `architecture-patterns` skill is installed **and** the
task touches persistence, concurrency, delivery, retries, overload,
security/auth, or migrations: select topics via its `references/graph.json`,
embed short note excerpts and precise source links in one ENGINEERING
REFERENCES block (include corpus git commit when available), and pass that
block verbatim to both architects. Otherwise omit the block.

Read [ponytail](../ponytail/SKILL.md) and pass the selected level to both
architects. Default `full`. At `off`, omit Ponytail criteria.

## 2. Independent proposals

Lazy senior: one decision, the smallest change that finishes the task, on
seams that already exist. New abstractions only when the current seam
cannot do the task, proven from a dossier file. Ideas outside the task go
under "Out of scope". Keep unresolved dependencies in OPEN. Do not write code.

Round 1 — Lead (Astra) and Critic (Neon) in one turn, identical brief,
`role: "design"`, both `mode: "async"`. Wait until **both** complete.

    You are architect <A|B> (<Lead|Critic>). Decide the plan yourself.
    Do not guess the partner yet.
    Do not edit the repo, write files, or start subagents.
    Prefer dossier FACTS for repository claims. If you must cite a path
    outside FACTS, quote path:line and a short verbatim snippet.
    Task: <verbatim>
    Dossier: <full dossier>
    Engineering references: <shared block or "none">
    Ponytail level: <level>. At full, check existing repo seams first,
    then native capabilities and installed dependencies. Cite what you
    will reuse or why those options fall short. At lite, give the user
    the smaller option. At ultra, flag requested scope that does not
    serve the underlying need.
    Size the plan by expected pain. Identify affected callers. Where a
    boundary changes, show the key contracts or signatures, invariants,
    compatibility, failure behavior and rollback limits. Distinguish proposed
    names from existing symbols. Omit irrelevant sections.
    Order TODOs by observable outcome across layers. For each material
    risk, put the failure case and chosen behavior in a decision (Dn).
    Link Dn in the matching TODO with input or prior state, action and
    observable result. Include lasting effects after rollback where relevant.
    Give the verified repo command and relevant test or planned assertion,
    or a manual observation. Include required setup. If a missing
    fact or product choice changes the answer, keep the case in OPEN.
    Identify any irreversible step that needs explicit user approval.
    Preserve validation, security, data integrity, and accessibility.
    Record deliberate shortcuts with their limits and upgrade triggers.
    Decide standard engineering questions yourself. For each material
    choice that needs a general guarantee (DB, concurrency, delivery,
    retries, overload, auth), state the invariant, approach with a
    precise primary source, repo prerequisites, a tradeoff/counterexample,
    and an observable check. Skip primary-source essays for routine
    wiring or preference-only choices.
    Write DECISIONS, TODO, PLAN, and OPEN in <language>.
    Reply:
    VERDICT: PROPOSAL
    DECISIONS:
    - D1 <decision> — <engineering rationale and evidence>
    TODO:
    1. <outcome> — <path and symbol> — <Dn if relevant, scenario → expected result>
    PLAN — sections: Task, Decision, Facts, Contracts (if needed), Vertical slices, Proof, Out of scope, Open
    OPEN — empty, or PRODUCT/BLOCKED: without this call the plan would differ

Parent does not invent design. Promote verified new `path:line` quotes into
shared facts. Compare the task, dossier and **both** proposals for material
failure cases, including those raised only in prose or by one architect.
Keep each case through every exit, including after user clarification.
It needs a consistent decision and matching TODO check, evidence ruling
it out, or an explicit unresolved gap. Report substantive matches,
remaining differences, and the next step.

### Fast exit

- Required `PRODUCT` fork (user-owned product invariant / business
  tradeoff) → Deadlock / `NEED_USER` immediately: start interview-me via
  [references/need-user.md](references/need-user.md).
- Complete plan passing §5 and no material difference (same contracts,
  files, behavior, stages) → write **Lead's (Astra) plan verbatim**, folding in only
  dossier-verified citations from Neon with zero behavior edits. Done.
- Missing, dropped or contradictory behavior/check counts as a material
  difference even when both verdicts agree. Route it and other contract,
  structural or file-boundary differences to Stage 3.

## 3. Lead+Critic ping-pong

Max **4** sequential messages via fresh `delegate_task` (`mode: "async"`,
new `clientRequestId` each time). Parent relays **verbatim** `DECISIONS` /
`OPEN` plus a short conflict index (`D1…Dn`). Parent does not paraphrase
plans or reclassify tags.

**Msg1 → Lead:** dossier + Astra R1 + verbatim Neon R1 `DECISIONS`/`OPEN` +
conflict list including the exact failure cases and missing checks. Output canonical **Working Draft v1** (adopt valid Neon
improvements; answer each open `Dn`).

**Msg2 → Critic:** dossier + Draft v1 + original conflict list + Neon R1
`DECISIONS`/`OPEN`. Trace each case through the draft and TODO. Reply:

    VERDICT: AGREE | REVIEW
    Items (tag every open point):
    - PATCH — surgical fix with path:line (at most 1–3)
    - BLOCKER — concrete failure case (input/state → broken result) +
      path:line or verified primary source; without that evidence tag
      PREFERENCE instead
    - PREFERENCE — non-blocking alternative
    - PRODUCT — user-owned call
    - NEED_FACT — exact repo question(s) needed for a PATCH/BLOCKER

Early stop after Msg2:
- Any `PRODUCT` → `NEED_USER`.
- Only `AGREE` and/or `PREFERENCE` (no `PATCH`, evidenced `BLOCKER`, or
  `NEED_FACT`) → write Draft v1; note Neon preferences under Decision.

**NEED_FACT (max 1 per prepare):** only before Msg1 or after Msg2 — never
in Msg4. One scoped Composer Fast dig (`role: "research"`, `mode:
"async"`). Append verified `NEW_FACTS` to the shared dossier; pass them to
later messages.

**Msg3 → Lead:** Draft v1 + Neon `PATCH`/`BLOCKER` + `NEW_FACTS`. Output
**Working Draft v2** and per-item `APPLIED` or `REBUTTED` with evidence.

Early stop after Msg3: Lead made zero edits to Draft v1 and offered zero
new evidence against an open evidenced `BLOCKER` → `NEED_USER` (skip Msg4).

**Msg4 → Critic:** Draft v2 + Lead dispositions + `NEW_FACTS`. Scoped only
to Msg3 edits and remaining `BLOCKER`s. Allowed: `AGREE` (optional
`PREFERENCE` notes), evidenced `BLOCKER`, or `PRODUCT`. No new
`NEED_FACT`, no new unrelated `PATCH`.

## 4. Closure

- `AGREE`, or only `PREFERENCE` left → Lead's latest Working Draft is
  authoritative. Closed Neon preferences become one line under Decision
  (`Alternative noted (Neon): …`), never under Open. Verify git vs
  baseline, apply §5 before writing plan files, post the short report.
- Remaining evidenced `BLOCKER`, `PRODUCT`, or any required role failure →
  `task_cancel` live prepare tasks; start interview-me (or report
  infra/seat failure) per
  [references/need-user.md](references/need-user.md). Write no plan files.

## 5. Files

Write at the repo root:

`.agents/plans/<feature>-plan.md`
`.agents/plans/<feature>-todo.md`

`<feature>` = task in a few lowercase hyphenated ASCII words (e.g.
`inbox-status-filter`). Create `.agents/plans/` if missing. If either
file exists, use `<feature>-2-…`, then `-3`, and so on. Do not commit.

Lite uses the compact format in §0 and stops after the Lite report.
For Full, preserve the agreed plan sections and verified locations in Facts.
Before writing on any exit, check every slice and each original risk per
§2 against the final plan and TODO. Would the check fail for the identified
bad outcome? Use the remaining rounds for gaps. If a required fact, decision
or check is still missing, report the exact case in OPEN and write neither
file. Follow §4 for blockers and user decisions.

`<feature>-todo.md`:

    # TODO — <feature name>
    - [ ] What: …
          Where: `path` — symbol
          Done when: [Dn where relevant] <setup and action> → <observable result and check>
          Blocked by: <other TODO item>   # only when this item truly waits; omit otherwise

End with "Out of scope" and "Open".

## 6. Report in chat

Short. Same language as the plan. Do not paste the plan again.

    Full prepare is done.
    Task: <one line>
    Decision: <one line>
    Files: .agents/plans/<feature>-plan.md, .agents/plans/<feature>-todo.md
    Depth: Full — <one reason>
    Agreement: <fast-exit | MsgN AGREE | Lead closed PREFERENCE>
    Models: Composer Fast; Astra xhigh + Neon xhigh (<resolved ids>).
    Resolved: <items, or "no disagreements">
    Open: <items, or "none">
    No code changes.
