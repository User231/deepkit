# Roadmap

> **Pruned 2026-07-28.** The original file was the upstream project's public-community
> roadmap (release cadence, npm/Discord growth targets, Q1-2025 documentation and DX
> initiatives, GraphQL/caching/serverless/cloud-platform plans, feature-request process).
> None of that governs this fork, which is not published and is consumed only by the
> applications that vendor it as a submodule. The old text is in git history.

## The fork's actual roadmap

Tracked in [`docs/todo.md`](todo.md):

- **Active:** TypeScript 7 by moving reflection out of `tsc`. TS 7 runs no transformer
  inside `tsc`, and upstream says it never will. Reflection becomes a step before any
  type-erasing emitter. The workspace stays on TS 6.0.3 until that path provably emits
  `__type`.
- **Optional / unscheduled:** cross-runtime CI; BSON deserialize perf ceiling. (`CompilerContext`
  is gone since 2026-11-17: `workflow`, `http` and `injector` are built with the JIT.)
- Otherwise: fix what consumers surface, with tests, per the quality gates in
  `docs/todo.md` and the conventions in `CLAUDE.md` (both this repo's own).

Historical record of what already landed (v2 JIT/serializer/BSON, TS 6, standard
decorators, `node:test`, Angular removal): `CHANGELOG.md`, `docs/MIGRATION.md`, and
[`docs/refactor.md`](refactor.md).
