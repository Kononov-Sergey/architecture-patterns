---
name: openrouter-typescript-sdk
description: Use when integrating OpenRouter in TypeScript via @openrouter/sdk (`callModel`, tools, streaming, OAuth PKCE). Do not use for querying model pricing/catalog (use `openrouter-models`).
---

# OpenRouter TypeScript SDK (Gotchas & Quick Reference)

Full API & event shapes live in [references/full-reference.md](references/full-reference.md) — read specific sections only when needed.

## Key Directives & Gotchas

1. **Always prefer `callModel` over low-level `chat.send`:**
   - Use `@openrouter/sdk` (`callModel`, `tool`, `stepCountIs`) for agentic/tool flows; use `@openrouter/sdk` platform methods only for credits, keys, and OAuth.
   - `callModel` accepts string `input`, message arrays, or multimodal content, plus `instructions` for system prompt.
2. **Tool schemas must use Zod (`inputSchema`):**
   - Define tools with `tool({ name, description, inputSchema: z.object(...), execute })`.
   - Generator tools (`async function*`) stream preliminary results before yielding the final value; manual tools omit `execute` so you handle tool calls yourself.
3. **Always set `stopWhen` for multi-turn tool loops:**
   - Default tool loops can spin if unbounded — always pass `stopWhen: stepCountIs(N)` or a custom predicate inspecting `steps`.
4. **Consume responses via helper methods:**
   - `await result.getText()` (final text), `await result.getResponse()` (full structured response), or `for await (const chunk of result.getTextStream())` / `result.getFullResponsesStream()`.
   - Do not read the same stream twice; pick one consumption mode per `callModel` invocation.
5. **Context injection between turns:**
   - Use `nextTurnParams` to dynamically adjust `model`, `instructions`, `temperature`, or injected context between tool turns based on `TurnContext`.
6. **Format conversion & OAuth PKCE:**
   - Use built-in OpenAI/Claude format converters instead of hand-rolling message mappers.
   - For user-supplied keys in web apps, use PKCE (`createAuthCode` → `exchangeAuthCodeForAPIKey`) and never expose server `OPENROUTER_API_KEY` to clients.

## When to open [references/full-reference.md](references/full-reference.md)
- OAuth PKCE full flow: lines 126–268
- Tool types (Regular / Generator / Manual) & `nextTurnParams`: lines 404–601
- Responses API message shapes & stream event types: lines 702–1051
- Client methods & HTTP error status codes: lines 1052–1130
