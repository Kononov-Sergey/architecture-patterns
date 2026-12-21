---
name: architecture-patterns
description: Find engineering approaches and primary sources when choosing how to preserve a system invariant across persistence, concurrent changes, message delivery, HTTP retries, overload, database constraints, HTTP APIs, caching, authorization, sessions, validation, migrations, domain logic, observability, queues, integrations, distributed systems, and recovery.
---

# Architecture Patterns

1. Start with the problem cards in README.md. Match the symptom and the
   invariant to the task and repository facts. Open only the relevant cards
   and the pattern pages they point to. Use references/graph.json for topic
   and neighbor lookup when useful. Open the pattern page to check limits
   and follow the exact primary source.
2. If no card matches or none of its patterns fit the invariant and project
   constraints, search the relevant original catalog, standard, or official
   documentation directly. Use references/primary-sources.md as a starting
   point. Search by problem and required guarantee, including approaches
   absent from the local catalog. Read the original pattern page or exact
   section and compare applicable candidates. If no source establishes the
   required guarantee under the project's conditions, state what is missing.

Explain important decisions in your own words. Identify the invariant, the
approach and precise primary source for its guarantee, repository evidence that
its assumptions hold, a tradeoff and counterexample, and a scenario with an
observable expected result. Cite the original page or section. Verify guarantees
against the version used by the project.
