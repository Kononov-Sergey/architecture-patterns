---
name: full-send
description: Trigger this if the user says 'full send'.
---

If a step requires `preferred-models` and it is missing, report that dependency and pause that step. Do not substitute models.

# Full Send

An explicit "full send" authorizes the following workflow through merge,
subject to the mandatory approval rule below. Otherwise do not assume autonomy.

The user grants you permission to:

- Merge the PR once the merge gate and mandatory approval rule both pass.
- Force-push the PR's own branch with `--force-with-lease` after a rebase.
- Use the test methods that Proof needs, without asking first.

## Mandatory approval for irreversible changes

Before work, before each push or side effect, on watcher wake and at the
final gate, inspect the actual diff, migration and deployment path. Include
CI triggers, queued merges and delegated actions. Classify reversibility
per [file-pr](../file-pr/SKILL.md) even when a PR already exists. Verify
the classification yourself. A small diff can delete data, publish a release,
send real notifications or break existing clients.

- **Two-way** — proceed within the normal grant and merge gate.
- **Unknown** — investigate safely first. If still uncertain, state the gap
  and require explicit user approval as for One-way. Keep all other gates.
- **One-way** — always ask the user before the first irreversible action
  and before merging a PR containing irreversible changes. This includes
  enabling auto-merge, entering a queue or triggering an automated deployment.
  Approval for merge alone does not authorize running a migration separately.

For One-way or Unknown without valid approval, immediately disable existing
auto-merge and remove queued entries on this task's PR. Keep it unmerged.
If unable to prevent automatic merging, alert the user and stop.
Do only safe, reversible work in the meantime, such as isolated tests.
Apply this rule to every child and automation. Testing permission cannot
override it.

For each action requiring consent, use the question tool in "Asking the user".
Include the action, target,
PR link and head SHA if available, lasting effects, recovery limits and a
safer option. Require an explicit affirmative answer from the user covering
that action and revision. A prior "full send", green checks, a reviewer vote,
silence or a timeout never counts. On refusal or no answer stop safely.
After approval recheck the live head, target and effects. If any change,
reassess and ask again for any remaining One-way or Unknown action. Use
a head-bound merge when available. Report the decision in the final receipt.

## Testing permission

A "full send" request is the permission. If a project file or other
instruction says to ask before a test method, or to leave testing to the
user, this request replaces that rule for this task.

That includes ask-first rules for computer use, browser automation,
simulators and devices, running the app or a dev server, screenshots, and
visual checks. Use the method that gives direct proof. List it in the
report.

Rules about how to test still apply. Follow rules that name the correct
command, fixture, or check. This permission only removes the ask-first or
leave-it-to-the-user step. If a preferred method cannot prove the change,
use a gated method under this permission.

It covers only the tests needed for this task. It does not add permission
for the steps under "Asking the user", such as production changes or data
deletion. It also does not bypass a harness or system approval prompt if
one appears.

## Steps

1. **Finish the change.** Complete the goal from the user's request with the
   smallest change that works. Fix the case that happened, not every case
   that could. If you are on the default branch, create a branch first.
   Use the approved FullPrepare plan and TODO when available. Carry each
   relevant risk, decision and scenario with its expected result into the
   implementation brief. Preserve the original case through fixes. Apply
   [ponytail](../ponytail/SKILL.md) at `full` by default and honor
   the user's selected level, including `off`. Pass the level, scope,
   approved reuse decisions, existing results and remaining proof gaps in
   implementation briefs. Tell children which checks CI will handle.
   Resolve material deviations from the approved plan before implementing them.
   Follow the separately installed `preferred-models` skill for role selection.
2. **Plan verification.** Apply "Proof" below. Collect needed pre-push
   evidence and mark checks that await PR CI as pending. Review can start.
3. **Get feedback.** Use the `sol-loop` skill to verify
   changes. Pass the Ponytail level, original risk scenarios, decisions
   and matching TODO checks with their actual status into review. Reuse
   the same evidence at the merge gate if it covers the final behavior.
4. **File the PR** with the `file-pr` skill. Rebase onto the latest default
   branch first. Summarize observed evidence and any checks awaiting CI.
5. **Babysit the PR** with the `babysit-pr` skill. Fix real findings and CI
   failures. Inspect the failed job first. Apply "Proof" to the fix and
   verify the new head in CI. If a fix or rebase changes behavior
   after approval, have SolLoop recheck the changed
   behavior before the merge gate or FullStop handoff.
6. **Merge** only after rechecking mandatory approval and the merge gate.
7. **Report** in your final message: the PR link, the merge commit, your proof,
   and each decision you made for the user. Include deliberate shortcuts
   and their upgrade triggers. Use [ponytail-debt](../ponytail-debt/SKILL.md)
   for a ledger on request, [ponytail-gain](../ponytail-gain/SKILL.md) for
   benchmark figures, and [ponytail-help](../ponytail-help/SKILL.md) for
   usage questions.

Stay active from step 1 to step 7. If you end your turn while checks or bots are
pending, the work stops, because nobody will prompt you again. Wait with the
watcher from `babysit-pr`, so something wakes you when the PR changes. In T3
Code that is `watch_pull_request`. If you stop before the merge, call
`unwatch_pull_request` first.

## Proof

Use CI for the lint, typecheck, tests and build it actually covers. Inspect
the workflow triggers, filters and relevant jobs. Do not mirror the suite
locally before a PR, on review, on watcher wake or after every fix.
Honor explicit user and mandatory project checks, including pre-push rules.
Never defer a prerequisite for an irreversible action to CI triggered by
that action. These rules alone grant no permission to push or merge.

- Reuse verifiable evidence across implementation, review and handoff.
  Pass a short summary of the check, revision or working diff, result
  and source. Reassess coverage after edits or rebases, including test,
  dependency, config and environment changes. Revisit only affected gaps.
- Run a focused local check when it answers a new question, e.g. reproduce
  a bug, iterate on uncertain logic or diagnose a CI failure. For visible
  UI changes, inspect the rendered result directly or use current visual
  evidence. Use existing failure evidence. Add a regression
  test when coverage is missing and a test setup exists. Confirm the fix
  against that case locally or in CI.
- Without applicable CI (including local-only work), verify uncovered
  outcomes with the smallest sufficient checks. Use broader checks when
  necessary. Never defer to a run that will not happen.
- Expected CI may stay pending through review and reversible push. Before
  merge or Full Stop readiness, inspect actual results for the current PR
  head, including any associated merge test. A previous head's green CI
  cannot clear a new one. Pending, skipped, cancelled or missing checks
  supply no proof. Resolve gaps or report them under "Asking the user".
  Local results cannot replace required CI.

## Merge gate

Full confidence means all of these are true on the latest commit:

- The mandatory approval rule passes for the current merge and its effects.
- The required independent review passed for the current behavior.
- Your proof covers every change in the diff.
- Required checks and applicable PR verification jobs are green for the
  current head, even if branch protection lists no required checks.
- Review bots have finished, and each finding is fixed or dismissed with a
  written reason.
- No human review still requests changes.
- The branch is up to date with the default branch, and GitHub reports it as
  mergeable.

Merge with the method the repo uses. Check the allowed methods and recent merged
PRs. If the repo uses a merge queue or auto-merge, stay until GitHub reports the
PR as merged. Merge through branch protection as configured. Never use `--admin`
or other bypasses. Automated reviews do not grant user approval.

## Asking the user

In T3, unwatch a watched PR before asking. Use the harness question tool
and wait for the user's answer. Provide the PR link if available, what
blocks you and your recommended option. Ask in these cases:

- Mandatory approval for One-way or unresolved Unknown actions.
- You cannot prove the change.
- The merge gate cannot pass, and you cannot fix that yourself.
- The next step is outside the grant above: deleting data, touching production,
  changing things outside the repo, closing a PR, or force-pushing any other
  branch.
- The goal is ambiguous in a way that changes the result.
- Another PR makes this one obsolete.

Decide everything else yourself with sensible defaults, and list those decisions
in the report.

If no question tool is available or there is no answer, leave any PR open
and unmerged, prevent any pending irreversible action and start your final
message with the question.
