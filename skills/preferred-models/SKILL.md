---
name: preferred-models
description: "Choose models and reasoning effort for planning, implementation, review and delegation across Cursor, Codex and Antigravity."
---
# Preferred Models (variant C)

Use the roster below unless the user explicitly names another model.
Resolve only roles needed for the chosen workflow. Before the first
`delegate_task` call `orchestrator_capabilities` once per thread. Repeat
only after an error or a user-named provider change. Put settings in
`target.options`. Never launch `gemini-pro-orchestrator-*` as a child.

## Unavailable model

No automatic substitutions. On a missing model, quota, rate limit or access
failure, stop the dependent step and name the unavailable role and model.
Cancel remaining children no longer needed. Do not change providers, reduce
effort or downgrade a full plan to Lite. A missing review leaves approval
pending. Only the user's explicit direction can change the assignment.

## Gemini via Antigravity only (every parent provider)

Whoever orchestrates — Composer on **Cursor**, Sol/Astra on **Codex**, Neon on
**Antigravity**, or any other parent from `orchestrator_capabilities` — must
spawn **all Gemini** children with `target.providerInstanceId: "antigravity"`.
Never use Cursor’s Gemini catalog (`providerInstanceId: "cursor"` + `gemini-*`).
Never route Gemini through Codex or other providers. Child
options: `{ thought_level: "…" }`, not Cursor’s `reasoning_effort`. Nested
Gemini delegates follow the same rule; non-Gemini helpers (e.g. Composer Fast)
stay on the provider the roster or user specifies.

## Latest pin (do not hardcode versions)

Skills and prompts name **families**, not versioned ids. Resolve the concrete
id from `orchestrator_capabilities` at call time. Do not edit this skill (or
downstream skills) just because a new Sol, Neon, Astra, Hydrogen, or Grok
shipped.

| Family | Provider | How to resolve |
| --- | --- | --- |
| **Sol** | `codex` | Newest id matching `gpt-*-sol` (or ending in `-sol`). Prefer higher major.minor (e.g. `gpt-6.2-sol` over `gpt-6.1-sol` over `gpt-6-sol`). Never Terra or Luna. Do not resolve Sol to an Astra id. |
| **Neon** | `antigravity` | Newest id matching `gemini-*-neon` / `gemini-4-neon` on **Antigravity only** (not Cursor's Gemini). Default `{ thought_level: "xhigh" }` for Architect B / full-prepare Critic / heavy architecture. |
| **Astra** | `codex` | Newest id matching `gpt-*-astra` (or ending in `-astra`). Prefer higher major.minor. Default `{ reasoningEffort: "xhigh" }` for main brain (plan, architecture, hard debug, plan audit) and full-prepare Lead. Never Terra or Luna. |
| **Hydrogen** | `antigravity` | Newest id matching `gemini-*-hydrogen` / `gemini-4-hydrogen` on **Antigravity only**. Default `{ thought_level: "high" }` when the user asks for Hydrogen. |
| **Grok** (High Fast seat) | `cursor` | Newest id matching `grok-*` on the Cursor provider. Prefer higher major.minor (e.g. `grok-4.7` over `grok-4.6`). Use High Fast options below when the model exposes them. |
| **Composer** | `cursor` | Newest `composer-*` with `{ fastMode: true }` when available; today typically `composer-2.5`. |
| **Auto** | `cursor` | `default`. |

When speaking to the user: say **Sol** / **Neon** / **Astra** / **Hydrogen** /
**Grok High Fast** (no version) unless you are reporting the resolved id for a
launch. When a skill still shows an old versioned id, ignore the pin and
resolve via this table.

Record the resolved provider, model id, and options when you launch.

## Roster

| Role | Provider | Model | Options |
| --- | --- | --- | --- |
| Write code / daily parent | `cursor` | Auto (`default`) | — |
| Fact-gather, repo digs, renames, cheap parallel | `cursor` | latest Composer | `{ fastMode: true }` |
| full-prepare Critic (seat B) | `antigravity` | latest Neon | `{ thought_level: "xhigh" }` |
| Main brain: plan, architecture, hard debug, plan audit | `codex` | latest Astra | `{ reasoningEffort: "xhigh" }` |
| Standard review / sol-loop | `codex` | latest Sol | `{ reasoningEffort: "medium" }` |
| High-risk or irreversible changes authored by Codex | `antigravity` | latest Neon | `{ thought_level: "high" }` |
| Grok (only if user asks) | `cursor` | latest Grok | `{ fastMode: true, reasoning_effort: "high" }` |
| full-prepare Lead (Architect A) | `codex` | latest Astra | `{ reasoningEffort: "xhigh" }` |
| Hydrogen (only if user asks) | `antigravity` | latest Hydrogen | `{ thought_level: "high" }` |

User shorthand: "Soul" / "Sol" → latest Sol. "Neon" → Antigravity Neon
xhigh (Architect B / Critic / full-prepare).
"Astra" / "GPT Astra" → Codex Astra xhigh (main brain & full-prepare Lead).
"Hydrogen" → Antigravity Hydrogen high — only when the user asks.
"Composer" → latest Composer Fast. "Auto" → Cursor `default`.
"Grok High Fast" / "Grok" → latest Grok with High Fast options — use only
when the user names Grok.

## Applying the roster

- [Full Prepare](../full-prepare/SKILL.md) decides depth before delegation.
  Lite uses the current parent alone. Full uses Composer Fast for facts,
  Astra xhigh for the plan and Neon xhigh for independent critique.
  On substantive disagreement recommend Astra unless its plan is blocked.
- Auto implements agreed changes. Composer Fast handles repository evidence.
  Send ambiguous design, Full planning and hard debugging to Astra xhigh.
- [Sol Loop](../sol-loop/SKILL.md) uses exactly one reviewer. Choose Neon high
  for a high-risk or irreversible diff with Codex-authored changes, including
  mixed authorship. Examples include auth, migrations, data loss and
  concurrency. Otherwise use Sol medium. Keep the reviewer independent
  of the writer. Report a role conflict if independence cannot be met.
- This roster governs model selection across skills. A harness-specific tool
  instruction does not select a model.

## Effort

| Seat | Default effort |
| --- | --- |
| Astra main brain / full-prepare Lead (plan / architecture / hard debug) | `reasoningEffort: "xhigh"` (→ `max` / `ultra` only on user ask or high-stakes security/data-loss) |
| Sol review (sol-loop) | `medium` (→ `high` / `xhigh` / `max` for security budget or user ask) |
| Neon Architect B / Critic | `thought_level: "xhigh"` |
| Neon independent high-risk review | `thought_level: "high"` |
| Hydrogen (user-asked only) | `thought_level: "high"` |
| Grok (user-asked only) | `reasoning_effort: "high"` + `fastMode: true` |

Default Astra thinking seats (plan/architecture/hard debug/full-prepare Lead) to `xhigh`. Antigravity uses `thought_level`, not `reasoningEffort`. Codex Sol/Astra use `reasoningEffort`.
