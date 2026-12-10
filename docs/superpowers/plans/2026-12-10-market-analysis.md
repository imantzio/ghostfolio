# Market Analysis Implementation Plan

> Execute with superpowers:executing-plans, task by task. The user's autonomous execution instruction supplies the execution method and authorization.

**Goal:** Deliver functional authenticated Market Analysis in Ghostfolio QA.

**Architecture:** Lazy Angular studio, opaque-origin Vela workspace, bounded PineTS workers, modular public-data adapter and user-owned PostgreSQL documents.

**Tech Stack:** Angular 22/Nx, NestJS, Prisma/PostgreSQL, Vela 0.11.0, adapter 0.3.6, PineTS 0.13.1, CodeMirror 6, esbuild.

**Spec:** ../specs/2026-12-10-market-analysis-design.md

## Global constraints

- No production branch, production service, Home Assistant or unrelated service changes.
- Real prices, real Pine execution, no mock product behavior.
- Preserve existing decimal precision and portfolio logic.
- Staging deployment uses --no-refresh to retain scripts/layouts.

## Review focus

- Untrusted scripts cannot access authentication or stall the app indefinitely.
- Weekly/monthly timeframes retain their calendar semantics and historical warm-up.
- User identity comes from authentication, never request content.
- Failed saves and stale revisions stay visible and do not destroy editor content.
- Restored layouts retain custom source, styling, inputs and drawings.

### Task 1: Data, execution and formulas

Files: tools/market-analysis/{provider,execution,indicators,frame}.mjs, index.html, build.mjs, market-analysis.test.mjs.
Interfaces: DataProvider.getBars(ticker,timeframe,range), subscribe(...), LimitedPineEngine.prepare/execute, BUILTIN_INDICATORS manifest.

- [ ] Run node --test tools/market-analysis/market-analysis.test.mjs; observe missing behavior.
- [ ] Implement paginated provider, bounded worker wrapper, formula examples and message protocol.
- [ ] Test real PineTS outputs, timeout recovery, unsupported features and data errors.

### Task 2: Authenticated persistence

Files: Prisma schema and additive migration; apps/api/src/app/endpoints/market-analysis/{module,controller,service,dto,validation} files and tests.
Interfaces: GET/POST /api/v1/market-analysis/documents, GET/PUT/DELETE documents/:id; server-generated IDs, optimistic version.

- [ ] Write and run failing validation and ownership/conflict tests.
- [ ] Implement bounded, authenticated CRUD and database migration.
- [ ] Run API tests and API compilation.

### Task 3: Studio integration

Files: apps/client/src/app/pages/market-analysis/*; routes/header integration; isolated frame security headers; client copy-assets sandbox build hook.
Interfaces: frame ready/state/run/result/status messages; authenticated documents HTTP service.

- [ ] Write browser acceptance checks for scripts, layouts and persistence.
- [ ] Implement responsive chart/studio UI, syntax editor, import/export, save/rename/duplicate/delete and theme controls.
- [ ] Build Angular, inspect actual chart, run full tests/lint/format.

### Task 4: Review and QA release

- [ ] Fresh whole-branch review; resolve material findings.
- [ ] Commit, push develop, run existing build-code CI and ARM64 staging image publication.
- [ ] Deploy immutable image with existing script, --no-refresh and isolated develop source.
- [ ] Verify real QA workflows, user isolation, persistence and existing functionality; capture actual screenshots.
- [ ] Report commit, CI URL, image digest, QA status and precise limitations.
