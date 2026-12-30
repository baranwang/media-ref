<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Imports

Import `defineConfig` from `vite-plus` in `vite.config.ts`. Import test APIs (`describe`, `it`/`test`, `expect`, `vi`, hooks) from `vite-plus/test`, not from `vitest` or `@jest/globals`. A single `vite-plus` install provides them; `vp test` resolves its bundled Vitest 5 even if `vitest` is not in `package.json`, so run `tsc` and `vp lint` to catch leftover `vitest` imports that npm hoisting masks.

- Keep test configuration in the `test` block of `vite.config.ts` and remove `vitest.config.*` — Vitest loads `vitest.config.*` before `vite.config.ts` and ignores `test` settings in `vite.config.ts` while it exists.
- Custom matchers (`expect.extend`): declare methods directly on `interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>` inside `declare module 'vite-plus/test'` with `import 'vite-plus/test'`. Keeping `declare module 'vitest'` requires a direct `vitest` dependency pinned to Vite+'s exact bundled version. Return `R` for synchronous matchers and `Promise<void>` for asynchronous matchers. Avoid legacy `Assertion<T>` declarations that return the received type, `unknown` or `any`. Keep generic defaults identical or `tsc` reports `TS2428`.
- Register jest-dom matchers with `import '@testing-library/jest-dom/vitest'` in a file listed in `test.setupFiles` or in each test file that uses them. The root entry targets Jest. For type checking, include the TypeScript setup file in `tsconfig.json` or add `@testing-library/jest-dom/vitest` to `compilerOptions.types`. The `types` entry loads declarations only. With jest-dom `<8` or `TS2428`/`TS2320` in `node_modules` `.d.ts` files, set `skipLibCheck: true` and verify matcher types in `.ts` files with `@ts-expect-error` probes. For global test types without a direct `vitest` dependency, use `"vite-plus/test/globals"` in `tsconfig.json` `types` instead of `"vitest/globals"`.
- Migrating from Jest? Follow `node_modules/vite-plus/docs/guide/migrate-jest.md`: `vp migrate` does not convert Jest tests or config. Move `jest.config.*` into `test` in `vite.config.ts` (merge `setupFiles` + `setupFilesAfterEnv` into `test.setupFiles`), convert `jest.*` to `vi` from `vite-plus/test`, rewrite `moduleNameMapper` aliases/extension regexes (anchor with `^.*` and absolute paths), remove `'jest'` from `tsconfig` `types`, and uninstall `jest`, `ts-jest`/`babel-jest`, `@types/jest`, and `jest-environment-*`.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

## Workspace commands

Install with `bun install`, then run `vp run gen` once: generated files (Protobuf-ES descriptors, `apps/api/src/gen`, `apps/website/src/routeTree.gen.ts`, `apps/website/.cloudflare/types`) are gitignored, never committed. Package tasks (`test`, `build`, `dev`, `deploy`, `check`) regenerate what they need through `dependsOn`, but root `vp check` does not, so rerun `vp run gen` after changing `proto/`, `packages/mcp-app` or the website routes before checking. Run `node_modules/.bin/vp check` for formatting, lint and types, `vp run -r test` for workspace tests, or `vp run ready` for checks, tests and builds together. The tests require local PostgreSQL (see `README.md`).

## Project constitution

Read [`CONSTITUTION.md`](./CONSTITUTION.md) before designing anything. In short: no maintainer intervenes at runtime; every flow ends automatically (approved or rejected, never "wait for a human"); outside people may take part, but their input is evidence that goes through the same gates. It overrides ADRs, the glossary, code and prompts.

## Rules versions

Rule fixes must reach data already settled under the old rules, without editing the data by hand. Three version constants make that happen. Raise the matching one, and add a line to its doc comment, in the same PR that changes the rules:

- `REVIEW_RULES_VERSION` (`packages/core/src/review-rules-recheck.ts`): the review agent's code-enforced rejection rules that can be judged from a confirmed platform association alone. Each confirmed association is checked once more.
- `CATALOG_SEASON_RULES_VERSION` (`packages/core/src/catalog-season-recheck.ts`): where a recorded Douban/Bangumi entry belongs among its media's seasons. Each candidate entry is checked once more.
- `CATALOG_MERGE_RULES_VERSION` (`packages/core/src/catalog-merge-rules-requeue.ts`): orphan-season merges, season placement and merge-conflict rules applied in catalog exploration (`exploration-agent.ts`, `duplicate-merge-policy.ts`, `duplicate-merge.ts`, catalog placement in `tmdb-sync.ts`). Catalog demands that settled as `not_found` before the new version took effect become due again, in hourly batches. `not_found_count` is left as it is. It is also the version on external-ID conflict alerts (`CONFLICT_RULE_VERSION`, `external-id-conflict.ts`, is set to it; never give that one a number of its own): a conflict that a resolved alert already recorded under the same version, evidence and block reason is not recorded again. So raise it too when only the conflict checks in `external-id-conflict.ts` change.

## Agent skills

### Issue tracker

Issues live in GitHub Issues for `baranwang/media-ref` (via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

All workspaces share the root `GLOSSARY.md`. See `docs/agents/domain.md`.
