---
name: architecture-patterns
description: Find engineering approaches and primary sources when choosing how to preserve a system invariant across persistence, concurrent changes, message delivery, HTTP retries, and overload.
---

# Architecture Patterns

Read README.md for the supported lookup commands. Use references/graph.json as
a topic-to-source index. Pick topics from the task and repository facts, follow
relevant links, and load only the matching notes. The JSON is usable directly
when jq is unavailable.

Explain important decisions in your own words. Identify the invariant, the
approach and precise primary source for its guarantee, repository evidence that
its assumptions hold, a tradeoff and counterexample, and a scenario with an
observable expected result. The notes supply background. Verify guarantees
against the version used by the project.
