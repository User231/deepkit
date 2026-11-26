# Deepkit Todo Tracker

> **Init prompt**: `open docs/todo.md and continue the work`
>
> **Last updated:** 2026-07-28 (pruned to current state; the feat/next-era tracker —
> upstream-issue triage tables, JIT-CSP/BSON phase plans, per-package improvement grids —
> lives in this file's git history).

This is the central task tracker for this fork. Read this entire section before starting.

---

## Current State (read this first)

**This fork (`User231/deepkit`) owns Deepkit v2.** Upstream abandoned `feat/next`; the v2
work (expression-tree JIT, serializer rewrite, BSON rewrite) was completed here and is merged
on **`master`** — there is no pending "big PR", no local-first embargo, and no plan to sync
upstream's issue tracker. The fork is vendored as a submodule by the applications that
consume it, and each records its own integration history in its own docs.

**This repo is self-contained: nothing consumer-specific belongs in it** — not a product
name, not a directory layout, not a build or docs convention from downstream. The fork is
SHARED, so anything true of only one consumer is both stale here the moment that consumer
changes and visible in every other checkout that vendors this tree. Describe the framework;
let each consumer describe how it uses the framework.

Landed and verified (see `CHANGELOG.md` for the full v2 record):

- **v2 JIT** (`core/src/jit/`, six modules since 2026-11-17 — `src/jit.ts` re-exports them): tiered exec, `canJIT` fallback — CSP/Workers-safe. The last
  CSP gap (`fnJITTop()` compiled unconditionally → `getBSONDeserializer` threw under blocked
  codegen) was fixed 2026-07-28; regression: `packages/bson/tests/csp-fallback.spec.ts`.
  Since 2026-11-16 the two modes are held to the SAME answer by
  `packages/core/tests/jit-differential.spec.ts`: every expression and statement kind, every kind
  nested in every operand position, break / continue / return / throw in every loop shape, every
  literal in every position, and seeded random programs, each run compiled and interpreted. Its
  tables are checked against `EXPR_KINDS` / `STMT_KINDS`, so a new kind without a row fails. The
  rule it enforces: compiled JavaScript is what a tree means; the interpreter matches it.
- **v2 type serializer + BSON rewrite**: suites green (bson+core 915/915, type ~2000).
- **TypeScript 6.0.3** everywhere; **standard TC39 decorators** (dual-mode runtime).
- **`node:test` via `@deepkit/run`** (Jest fully removed).
- **Angular constellation + website removed** (2026-07-22, `aee7067e3`) — desktop-ui,
  ui-library, devtool, api-console-*, framework-debug-gui, orm-browser*, angular-ssr,
  type-angular, typedoc pipeline. Don't resurrect any of it piecemeal.

---

## Active Work

| Item | Status |
|------|--------|
| **TypeScript 7: reflection leaves `tsc`** ([#658](https://github.com/deepkit/deepkit-framework/issues/658)) | The one live workstream; plan written 2026-11-26, nothing built. TS 7 runs no transformer inside `tsc`, and upstream says it never will (microsoft/TypeScript#63771). Reflection becomes a source-to-source step before any type-erasing emitter, as `DeepkitLoader` already is. Four steps: TS 7 type-checks while TS 6 emits; every emit path (ts-node, `build:dist`, this fork's own build) moves onto the loader shape and the `tsc` patch is deleted; the compiler moves to the TS 7.1 JS API after 7.1 final; TS 6 is dropped. Plan, the 7.1 API inventory and the open questions: `../docs/02-platform/deepkit/typescript-7-plan.md` in the app repo. Until step 2 lands the fork stays on TS 6.0.3. Gate any TS bump on emitted `__type` in `dist/`, never on the version number. |

## Known Remaining Work (optional, not scheduled)

- **`CompilerContext` (v1 string-JIT) is gone** (2026-11-17). Its three users moved to the JIT
  of `packages/core/src/jit/` — `workflow` (`benchmarks/apply.ts`), `http` (`benchmarks/router.ts`),
  `injector` (`benchmarks/built.ts`) — and `packages/http/tests/csp-fallback.spec.ts` serves whole
  requests in a process that cannot build code from a string. What still builds code from one is
  listed, with how it is strict, in `packages/core/tests/generated-code-strict.spec.ts`: the JIT's
  own `new Function`, `createDynamicClass`, `sql-builder`, the benchmark harness and two schema
  parsers.
- **The injector's `resolver()` keeps a resolver it had to create in the SETTER table**
  (`lookupSetter[containerToken] = resolver` in `Injector.build()`), as the string generator did.
  It reads like a slip for the getter table, where it would have to be wrapped
  (`found(scope)` is called on what the table holds). Left as it was: nothing shows what was meant.
- **Building an injector is quadratic in its providers**: 304 providers take about 70 ms, most of
  it in `module.ts` / `types.ts` (`getPreparedProvider`, `nominalCompatibility`), not in the
  generator (`packages/injector/benchmarks/built.ts` measures it).
  Migrating them to `jit.ts` only matters if those packages ever need to run under blocked
  codegen (edge runtimes). No current need.
- **AOT tier** from the JIT/CSP design (`docs/design/jit-serializer-design.md`): never built. The
  interpreter fallback covers CSP environments; AOT would only close the perf gap there.
- **The interpreter is slow.** `packages/bson/benchmarks/modes.ts` measures both modes side by
  side and keeps this machine's baseline (`benchmarks/baselines/modes.json`, 2026-11-17, Node 26,
  Apple arm64): interpreted is 4–56× the compiled time — type serialize 0.50 µs → 2.2 µs, type
  guard 0.16 µs → 2.7 µs, BSON serialize 0.19 µs → 8.2 µs, a BSON page of 50 rows serialized
  7.7 µs → 436 µs. That is the mode a browser under a strict CSP runs. One thing has been done
  (2026-11-17: one expression compiler, completion signals instead of objects — 3–20% off the
  interpreted times); the AOT tier above is the designed answer.
- **BSON union choice: what is left** (after the object and array fixes of 2026-11-17,
  `bson/tests/object-unions.spec.ts`, `array-unions.spec.ts`). (a) A union of ARRAYS at the top
  level is refused when the function is built — `getBSONSerializer<string[] | number[]>()`
  throws `Type 'union' cannot be serialized to BSON`, the deserializer likewise; only a union of
  objects is taken there. Loud, and no caller has one. (b) The deserializer's choice between
  object members has no "the document IS this member" rule, which the serializer's has: a type
  mismatch costs 5 points against 100 for a field the member declares, so `{ items: string[];
  x?: number } | { items: number[] }` reads `{ items: [1], x: 2 }` as the first member, `items:
  ['1']`. Our serializer never writes such a document (it writes the second member, without
  `x`); another writer could. (c) Members that differ only more than three levels of containers
  down are not told apart (`MATCH_DEPTH`): the first is taken.
- **`npm run test:interpreted` is run by hand.** It runs every suite with
  `DEEPKIT_JIT_MODE=interpreted` (all of `core`, `type`, `bson`, `rpc`, `orm`, `http`, `injector`
  … pass, 2026-11-16) and no CI job runs it. The switch covers the JIT; the truly blocked
  environment is covered by one subprocess test per package (`type/tests/csp-fallback.spec.ts`,
  `bson/tests/csp-fallback.spec.ts`), not by whole suites.
- **Cross-runtime CI** (Deno/Bun/Workers): not built. The no-codegen environment is covered
  in-suite by `csp-fallback.spec.ts` (subprocess with
  `--disallow-code-generation-from-strings`).
- **BSON deserialize perf ceiling**: the original author considered 2.5–13× vs bson-js
  improvable; per-element cost plateaus ~55–60 ns. Benchmarks + baselines exist
  (`benchmarks/`).
- **Test-harness quirk**: under `--disallow-code-generation-from-strings`, the `@deepkit/run`
  loader mis-imports `uuid` in a few bson specs (`uuid_1.v4 is not a function`); plain
  `require('uuid')` works under the flag, so it's loader interop, test-only. Annoying, not
  urgent.

- **Inline generic type arguments are resolved per call** (`cast<T[]>(x)` emits
  `cast.Ω = [() => __ΩT, 'n!F']` as a fresh array at the call site, so `resolveReceiveType` finds no
  cached `__type` and runs the processor every time — ~15 µs a call). The leak this fed (the
  serializer's type-guard cache keyed strongly by Type) was closed 2026-11-06 (`serializer.ts`,
  `serializer-build-cache.spec.ts`); the CPU cost stands. The fix would be the type-compiler hoisting
  the packed program of a call-site type argument to a module-level constant (as it does for
  named types' `__Ω…`), so the `__type` cache holds. Consumers on hot paths hoist by hand meanwhile
  (`const T = typeOf<…>()`).

Upstream's GitHub issue backlog is **not tracked here anymore** — this fork fixes what its
consumers need. The old triage tables (and the 35+ issues fixed during the feat/next work)
are in this file's git history and in `CHANGELOG.md`.

---

## Agent Instructions

### Your Role

You are an **orchestrator/supervisor**. You coordinate work but delegate execution to sub-agents.

### How to Continue Work

1. **Check `docs/todo/` folder** for existing issue folders (only open items live there —
   completed-work archives were removed 2026-07-28, see git history)
2. **Pick an item** from Active Work / Known Remaining Work, or whatever a consumer needs
3. **Skip items marked `BLOCKED` or `NOT-YET`**

### How to Work

**CRITICAL: Never modify files directly. Always delegate to sub-agents.**

```
You (orchestrator)
  ├── Sub-agent: Explore codebase, find relevant files
  ├── Sub-agent: Analyze issue, investigate root cause
  ├── Sub-agent: Implement fix (writes code)
  ├── Sub-agent: Write tests
  ├── Sub-agent: VERIFY (run all quality gates)  ← REQUIRED
  └── Sub-agent: Document changes
```

Why: Keeps context clean, prevents orchestrator from getting lost in details.

### Quality Gates (before every commit)

```
Gate 1: TYPECHECK    - npm run typecheck
Gate 2: LINT         - prettier --check
Gate 3: TESTS        - npm run test packages/<affected>/
Gate 4: BENCHMARK    - For hot-path packages (type, bson, orm)
Gate 5: SECURITY     - For http/rpc/orm/sql changes
Gate 6: DX AUDIT     - For error handling, API changes
Gate 7: DOCUMENTATION - JSDoc, README, examples updated
Gate 8: IMPACT       - For core package changes

ANY GATE FAIL → Fix and re-verify
```

### Rules (Non-Negotiable)

1. **Commits**
   - Only commit when a valuable chunk is complete (safe checkpoint)
   - Never amend commits
   - Never commit if typecheck, lint, or tests fail
   - Conventional commit format (enforced by the commit-msg hook)

2. **Tests**
   - Always run tests before committing: `npm run test packages/<pkg>/`
   - Never simplify or weaken existing tests
   - Never run only a subset of tests to "make it pass"
   - Add regression tests for every bug fix

3. **Documentation**
   - Non-trivial efforts get a `docs/todo/<issue-id>/` folder (template:
     `docs/todo/_ISSUE_TEMPLATE`); update its `notes.md` as you investigate
   - Update JSDoc for changed public APIs; update README if behavior changes
   - Update this file's Active Work table

4. **Performance** (for hot-path packages: type, bson, orm, injector)
   - Run benchmarks before and after changes; block commit if >10% regression
   - `cd benchmarks && npm run benchmark -- --compare-baseline`

5. **Security** (for http, rpc, orm, sql, mongo)
   - Review against the security checklist (`docs/team/security.md`)

### Hooks (Implemented in lefthook.yml)

- [x] Pre-commit: block if typecheck fails
- [x] Pre-commit: block if lint (prettier) fails
- [x] Commit-msg: enforce conventional commits

### Team Roles

See `docs/team/README.md` for the full team intro and pipeline diagram.

| Avatar | Name | Role | When Active |
|--------|------|------|-------------|
| 🧑‍💼 | Max | Lead | Every task - coordinates pipeline |
| 🔍 | Scout | Explorer | Phase 1 - find files, investigate |
| 🔧 | Alex | Implementer | Phase 2 - write code |
| 🧪 | Tess | Tester | Phase 2 - write tests |
| 🏎️ | Turbo | Perf | Phase 3 - hot-path changes |
| 🔒 | Sam | Security | Phase 3 - http/rpc/orm/sql |
| 🎨 | Devon | DX | Phase 3 - error/API changes |
| 📝 | Dana | Docs | Phase 3 - all changes |
| 🌊 | River | Impact | Phase 3 - core packages |

## Issue Folder Structure

Each issue folder should contain:

```
docs/todo/<issue-id>/
├── README.md       # Issue description, context, approach
├── notes.md        # Investigation notes, findings
├── tasks.md        # Sub-tasks checklist (if complex)
└── comments/       # GitHub comments sync (if needed)
```

Housekeeping 2026-07-28: the completed-work archives (numbered issue folders, `bson-rewrite/`
phase docs, jit-csp tracker/failing-tests) were **removed** (git history keeps them), and the
durable design records were promoted to **`docs/design/`** (`jit-serializer-design.md`,
`jit-exec-mode.md`, `bson-{serialization,deserialization}-strategy.md`). What still sits under
`docs/todo/` besides the template is an **open item**.
