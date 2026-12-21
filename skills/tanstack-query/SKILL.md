---
name: tanstack-query
description: Use when writing or debugging TanStack Query v5 (`useQuery`, `useMutation`, `queryOptions`, invalidation, SSR hydration). Do not use for routing or forms.
---

# TanStack Query v5 (Gotchas & Directives)

Full patterns & examples live in [references/full-reference.md](references/full-reference.md) — read specific sections only when needed.

## Key Directives & Gotchas (v5)

1. **Always use `queryOptions(...)` helper:**
   - Define shared query definitions with `queryOptions({ queryKey, queryFn, ... })` so `useQuery`, `useSuspenseQuery`, `prefetchQuery`, and `getQueryData` share exact TypeScript types and keys.
2. **Object syntax only (v5 breaking change):**
   - `useQuery({ queryKey, queryFn })` — positional arguments (`useQuery(key, fn)`) were removed in v5.
   - `onSuccess` / `onError` / `onSettled` were **removed from `useQuery`** (they still exist on `useMutation`). Derive UI state from `data`/`error` or handle side effects in mutations.
3. **Status flags gotcha:**
   - `isPending` = no cached data yet; `isLoading` = `isPending && isFetching` (first load). Don't confuse `isPending` with background refetch (`isFetching`).
   - Pagination uses `placeholderData: keepPreviousData` (replaces v4 `keepPreviousData: true`).
4. **Query keys must include every dependency read by `queryFn`:**
   - Treat `queryKey` like a dependency array; pass `signal` from `{ signal }` to `fetch` for automatic cancellation.
5. **Optimistic updates must cancel + snapshot + rollback + invalidate:**
   - In `onMutate`: `await queryClient.cancelQueries(...)`, snapshot previous value, `setQueryData`, return `{ previous }`.
   - In `onError`: restore `context.previous`. In `onSettled`: `invalidateQueries`.
6. **SSR / RSC hydration:**
   - Create a fresh `QueryClient` per server request (never a module-level singleton on the server) and set `staleTime > 0` (e.g. `60_000`) to avoid immediate client refetch after hydration.
7. **Testing:**
   - Wrap tests in a fresh `QueryClient` with `defaultOptions: { queries: { retry: false } }` so error tests don't time out waiting on exponential backoff.

## When to open [references/full-reference.md](references/full-reference.md)
- Optimistic updates on lists & invalidation: lines 267–341
- Infinite / parallel / dependent / paginated queries: lines 342–457
- Suspense, prefetching & SSR/RSC hydration: lines 458–586
- `QueryClient` API, testing & TypeScript error typing: lines 587–752
