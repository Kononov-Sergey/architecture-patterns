---
name: file-pr
description: File a concise pull request. Use when the user asks to file, open, or create a PR.
---

# File PR

Before filing, check whether a PR for this branch already exists. Review the
diff locally against the base branch (usually `origin/main`) to make sure its
contents match the goal.

PR titles usually become commit messages, so follow the repository's title
conventions. Look at recently merged PRs and Git history for examples. Prefer a
concise, human-readable title that explains why the change matters:

BAD

> ❌ perf(server): negotiate permessage-deflate on the websocket

GOOD

> ✅ perf(server): cut websocket frame size by 70%+ with gzipping

Open the description with a simple explanation of the problem based on the
user's original prompt, then briefly explain the solution. Do not lead with an
implementation inventory:

BAD

> ❌ Removed implicit workspace carry-over from every "new thread" entry point (cmd+n / cmd+shift+o, sidebar v1/v2 buttons, command palette). New threads inherit only the project from context; branch, worktree, and env mode always come from the configured defaults. Deleted buildContextualThreadOptions, startNewThreadInProjectFromContext, and the v1 sidebar's seed-context machinery.

GOOD

> ✅ My "new worktree" default was ignored when starting new threads on existing worktrees. Super unintuitive. Now your preferences always apply.

After the summary add one `Merge Danger` line using the current diff and
release path. Give the reason. Two-way means reverting restores behavior
without lasting effects. One-way means data or external effects survive
revert. Unknown means evidence is missing — name the check needed.
For risky changes include before/after evidence and any recovery limits.
The description conveys risk only. It never grants approval to merge.

## Review walkthrough

Include a walkthrough if either condition holds:

- The PR diff against the base merge point exceeds 300 added plus deleted
  lines, excluding generated output and lockfiles from the count.
- Any size changes a critical boundary or poses material risk, including
  auth, permissions, migrations, critical external APIs, concurrency,
  irreversible effects or unresolved rollback risk. Inspect generated and
  dependency changes for risk even when excluded from the count.

Otherwise skip the walkthrough. Preserve the repository's PR template.
After the summary and Merge Danger, give up to five ordered steps (one or
two for small risky patches). Trace behavior from entry point to effect
and proof. Link each step to a changed file or symbol at the current PR
head. Say what to verify there. Avoid a file inventory.

Under "Needs human attention", highlight up to three concrete decisions,
risks or tradeoffs. Omit this heading when there is nothing to add.
Distinguish checks actually run from suggested checks. Recheck scope,
links and risk against the final diff after changes when maintaining a PR.
Keep this in the description, without extra comments or reviewers.

## Submission

End the description with the public model name and harness that made the
changes, for example `Created with <model> in <harness>.` Include subagent
models that wrote part of the change. Use the model name the harness reports.
If model identity is unavailable, name the harness without guessing a model.

Before submission, check the title, description, quotes, and attachments for
secrets and private details.

Open a real PR rather than a draft so review bots run. If `gh pr create` fails
because the GraphQL rate limit is used up, open it through REST with
`gh api repos/<owner>/<repo>/pulls -f title=... -f head=... -f base=... -F body=@<file>`. If the user also asked
to babysit it, continue with the `babysit-pr` skill.

Do not post a follow-up PR comment unless it serves the user's request. When a
comment is needed, use the `leaving-pr-comments` skill.
