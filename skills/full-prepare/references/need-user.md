# Full Prepare — NEED_USER / Deadlock (via `interview-me`)

Use this reference when Stage 1–3 surfaces a required `PRODUCT` fork, an
evidenced `BLOCKER` Lead did not close, a required role failure, or any
decision the user must own. Do not write plan files until the user
confirms the decision.

## Steps

1. `task_cancel` every open prepare `taskId`. Confirm they stopped. Do
   not poll.
2. Check if this is an infra/seat failure or a non-interactive run:
   - Any required role failure, missing required model family, or non-interactive
     context (CI, scheduled run, `/loop`, unattended): report the
     unresolved technical blocker / unavailable seat and stop. Do **not**
     start `interview-me`.
3. For any user-owned fork or unresolved architect disagreement:
   - Do **not** launch a deadlock clerk.
   - Read and follow [interview-me](../../interview-me/SKILL.md) directly
     as the parent, in the language of the task.
   - Do **not** dump a multi-option A/B/C matrix or batch multiple
     questions. Walk the user to the decision one question at a time.
4. **First turn (start the interview):**
   - Start with `VERDICT: NEED_USER`.
   - Give a tight cold-start context (3–5 lines, plain words, no seat
     jargon): what we're building, what is already agreed, and the exact
     fork that blocked progress.
   - Immediately run `interview-me` Step 1 + Step 2:
     - `HYPOTHESIS:` one-sentence read of what the user actually wants on
       this fork.
     - `CONFIDENCE:` honest % + one-line reason if below ~70%.
     - `Q:` one focused question to resolve the core tension.
     - `GUESS:` your best guess (grounded in the dossier / Lead's stance
       unless Lead is blocked) and why.
   - End with `Models: ...` and `No files written. No code changes.`
   - Stop the turn. Do not call `delegate_task` in this turn.
5. **Continue `interview-me` across turns** (Steps 2–5):
   - One question at a time with `GUESS` attached, watching for
     "want vs. should want".
   - When confidence hits ~95% (you can predict the user's reaction to the
     next three questions), restate the resolved decision (including
     `Out of scope`) and get an explicit **yes**.
6. **After explicit confirmation:**
   - The parent combines the agreed design with the confirmed decision.
     Update its scenario and expected result in the matching TODO. Apply
     the pre-write check in [§5](../SKILL.md#5-files) to all original cases.
     If complete, write
     `.agents/plans/<feature>-plan.md` and
     `.agents/plans/<feature>-todo.md` without another architect round,
     then post the short chat report from `SKILL.md` §6.

## First-turn chat shape

    VERDICT: NEED_USER
    Full prepare needs your call — switching to interview-me.

    Context:
    - Building: <one sentence>
    - Agreed: <short summary of what is already settled>
    - Stuck on: <the fork in plain words — behavior and risk, not seat names>

    HYPOTHESIS: <one-sentence read of what you actually want here>
    CONFIDENCE: ~<N>% — <what is still unresolved>

    Q: <one focused question>
    GUESS: <your best guess and why>

    Models: <only models actually used and resolved ids>.
    No files written. No code changes.

Decision text talks about behavior and risk, not "agree with architect A".
Seat names may appear under `Models` only.
