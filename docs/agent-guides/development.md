# Framework development and verification

Paths and commands are relative to the framework root.

## Repository Shape

TradeJS is a monorepo for:

- strategy authoring
- backtesting
- live signal generation
- optional auto-trading
- ML train/infer flows

Main areas:

- `apps/app` — publishable Next.js UI and API package, also used internally in the workspace
- `packages/core` — browser-safe public API, shared helpers, plugin config API
- `packages/node` — Node-only runtime, plugin loading, backtest/pine execution helpers
- `packages/types` — shared contracts and types
- `packages/infra` — Redis / Timescale / ML / IO adapters
- `packages/indicators` — built-in indicators
- `packages/connectors` — built-in connectors and market data providers
- `packages/cli` — operational commands
- `examples/sandbox` — standalone deterministic external-user style example app that installs published `@tradejs/*` packages from npm

Public web repos now live outside this monorepo:

- `TradeJS-Site` — source of truth for `tradejs.dev`
- `TradeJS-Docs` — source of truth for `docs.tradejs.dev`

This monorepo no longer carries the source code for those public web surfaces.

Public package and operations repos also live outside this monorepo:

- `TradeJS-Base` — `@tradejs/base`
- `TradeJS-Strategy-Kit` — `@tradejs/strategy-kit`
- `TradeJS-Strategy-*` — one repository/package per strategy, except the
  combined TrendLine/ReverseTrendLine family
- `TradeJS-Project` — generated personal composition, runtime config, local
  Compose, research artifacts/notes, and app image
- `TradeJS-Deploy` — production Compose, TLS, volumes, and server lifecycle
- `TradeJS-Workflows` — reusable CI and publication workflows
- `TradeJS-Strategy-Template` — template for new strategy repositories

See `REPOSITORIES.md` and `GITHUB_CONFIGURATION.md` for the canonical ownership
and credential-routing maps.

Local checkouts for those repos in this environment:

- `TradeJS`: `~/dev/tradejs/investing`
- `TradeJS-Site`: `~/dev/tradejs/tradejs-site`
- `TradeJS-Docs`: `~/dev/tradejs/tradejs-docs`
- `TradeJS-Base`: `~/dev/tradejs/tradejs-base`
- `TradeJS-Project`: `~/dev/tradejs/tradejs-project`
- `TradeJS-Deploy`: `~/dev/tradejs/tradejs-deploy`
- `TradeJS-Strategy-Kit`: `~/dev/tradejs/tradejs-strategy-kit`

Local clone policy for `TradeJS-Dev` repositories:

- keep local clones under `~/dev/tradejs/...`
- do not clone or stage working copies under `/tmp`

## Audience Rules For Documentation

This rule is important and should be treated as architectural, not editorial.

- `TradeJS-Docs` is for external package users.
- package `README.md` files are also for external package users.
- When a user asks to update public docs articles or site content, search and edit the external repo directly instead of adding surrogate notes in this monorepo.
- If the user says "docs", "knowledge base", "documentation", or similar user-facing wording without explicitly saying "internal", default to the external `TradeJS-Docs` repo at `~/dev/tradejs/tradejs-docs`, not to internal markdown, notes, skills, or `AGENTS.md` in this monorepo.
- Do not document repo-only flows in `TradeJS-Docs`.
- Do not tell external users to run monorepo-only commands like `yarn dev`, `yarn workspace @tradejs/app dev`, or similar internal workflows in public docs unless the package flow truly supports them.
- Internal repository workflows belong in root markdown files:
  - `README.md`
  - `QUICKSTART.md`
  - `STRATEGY_API.md`
- User-facing setup and account-management articles belong in `TradeJS-Docs`, not in root markdown files here.

If a feature is not publish-ready for external users, document that limitation explicitly instead of implying a working package flow.

## Architecture Rules

### Package Boundaries

- `@tradejs/core` is browser-safe public API.
- `@tradejs/node` is Node/server runtime.
- `@tradejs/types` contains shared contracts.
- `@tradejs/infra` contains infra adapters and storage/network integrations.
- `@tradejs/strategy-kit` contains browser-safe, strategy-neutral authoring
  helpers, is owned by `TradeJS-Strategy-Kit`, and must not own registry,
  infra, or order-placement behavior.

Do not blur these boundaries without explicit request.

### Public Surface Rules

- `@tradejs/core`, `@tradejs/node`, `@tradejs/infra`, and
  `@tradejs/strategy-kit` are subpath-first packages.
- `@tradejs/core` has no root export.
- `@tradejs/node` has no root export.
- `@tradejs/infra` has no root export.
- `@tradejs/strategy-kit` has no root export.

Keep public APIs expressed through explicit subpaths such as:

- `@tradejs/core/data`
- `@tradejs/core/strategies`
- `@tradejs/node/pine`
- `@tradejs/node/registry`
- `@tradejs/infra/redis`
- `@tradejs/infra/logger`
- `@tradejs/strategy-kit/figures`
- `@tradejs/strategy-kit/risk`

### Import Rules

For production code:

- import plugin registration from `@tradejs/core/config`
- import browser-safe helpers from public `@tradejs/core/*` subpaths
- import Node runtime helpers from public `@tradejs/node/*` subpaths
- import infra adapters from public `@tradejs/infra/*` subpaths
- import strategy-neutral authoring helpers from public
  `@tradejs/strategy-kit/*` subpaths
- import shared contracts from `@tradejs/types`
- inside `packages/core`, import core-internal helpers through package-local `imports` such as `#utils/*` and `#constants`
- inside `apps/app`, prefer app-local `imports` such as `#app/*`, `#actions/*`, `#store`, `#shared/*`, `#ui`, `#components/*`

Do not:

- use non-public deep imports like `@tradejs/core/src/*` or `@tradejs/node/src/*`
- use non-public deep imports like `@tradejs/infra/src/*`
- reintroduce root imports like `@tradejs/core`, `@tradejs/node`,
  `@tradejs/infra`, or `@tradejs/strategy-kit`
- add global root-level TypeScript aliases for package-internal modules like `@utils/*` or `@constants`; keep package-internal aliases package-local

### Build Isolation Rules

- Package builds must not depend on `apps/app/.next` or other generated app artifacts.
- `tsup` packages should use package-local `tsconfig.build.json`, not the root build config.
- Tests should live in the package that owns the code under test.
- Do not leave `core` tests pointing at `node` or `infra` internals.

## External User Reality Check

Before documenting or implementing an external-user flow, verify that it truly works outside the monorepo.

Examples:

- `@tradejs/app` and `@tradejs/cli` are publishable packages and should be treated as external entrypoints.
- `examples/sandbox` is intentionally outside the workspace graph and should continue consuming published `@tradejs/*` packages from npm rather than local workspace sources.
- If an npm flow does not work, do not paper over it in public docs.

## Development Commands

Use the existing scripts from root `package.json`.

Common internal commands:

- `yarn dev`
- `yarn infra-up`
- `yarn infra-down`
- `yarn doctor`
- `yarn build:ci`
- `yarn ai-pocket-search`
- `yarn backtest`
- `yarn results`
- `yarn signals`
- `yarn signals:daemon`
- `yarn bot`
- `yarn build`
- `yarn lint`
- `yarn typecheck`
- `yarn unit`
- `yarn prettify`

Sandbox:

- `yarn sandbox:install`
- `yarn sandbox:infra-up`
- `yarn sandbox:e2e`
- `yarn sandbox:infra-down`

Publishing:

- `yarn publish:packages:dry`
- relevant pushes publish only a unique next-patch beta candidate
- the npm `beta` tag moves only after quickstart, sandbox, and production-like
  Project image validation succeeds
- stable `latest` versions and source tags are created only by the protected
  promotion workflow after the exact beta has soaked in production; source
  manifests stay on the shared
  `3.1.0+development` compatibility version and the workflow must never push a
  release commit to `stable`
- resolve the next package patch from npm `latest`; do not restore a deploy key,
  PAT, or branch-protection bypass for release bookkeeping
- TradeJS-Project polls the verified framework `beta` tag but commits and
  deploys only one complete exact cohort; Base, Kit, and strategies remain
  stable-only
- use `yarn publish:packages` or `yarn bump:packages` only for an explicitly
  approved release recovery, never as the routine development path

## Testing Expectations

Minimum relevant checks:

- `yarn lint`
- `yarn typecheck`
- `yarn unit`
- `yarn checks` is the preferred umbrella verification when practical

Verification deduplication rule:

- if `yarn checks` was run successfully for the current diff, do not also run its constituent verification commands separately just to repeat the same coverage
- use targeted commands like package-local `typecheck`, specific `jest` paths, or standalone `yarn prettify` only when narrowing down a failure, preflighting a risky change before the full run, or verifying a package in isolation by explicit need

For public docs/site changes:

- make the change in `TradeJS-Docs` or `TradeJS-Site`, not in this monorepo
- run the relevant build in that external repo when practical

For package boundary / import refactors:

- run at least `yarn typecheck`, `yarn build`, and `yarn unit`
- for package-local moves, also run the affected package build/tests directly when practical

For app/runtime changes:

- prefer verifying `yarn build`
- if docs mention a runnable flow, verify the flow is actually supported

For sandbox changes:

- verify `yarn sandbox:install`
- run `yarn sandbox:e2e` when infra is available
- do not re-couple sandbox to workspace-local package sources

## AI Discovery Files

Public web surfaces also include AI discovery assets:

- `TradeJS-Site/public/llms.txt` in `TradeJS-Dev/TradeJS-Site`
- `TradeJS-Site/public/llms-full.txt` in `TradeJS-Dev/TradeJS-Site`
- `TradeJS-Docs/static/llms.txt` in `TradeJS-Dev/TradeJS-Docs`
- `TradeJS-Docs/static/llms-full.txt` in `TradeJS-Dev/TradeJS-Docs`

Keep them aligned with:

- current public package boundaries
- current docs URLs
- current external install flow

## Generated / Build Files

- Do not rely on generated files as source of truth.
- Do not commit `dist` assumptions into architectural decisions.
- If build tools regenerate files like `next-env.d.ts`, treat that as expected generated output.

## Editing Policy

Use Node.js 24 from `.nvmrc` for builds, checks, and research. Run `nvm use`
before commands; do not inherit an unrelated project's Node 20 shell.

- Keep diffs focused.
- After any code changes, run `yarn prettify` before further verification or committing.
- Do not rewrite unrelated formatting.
- Do not change public APIs without explicit intent.
- Do not add backward-compat fallbacks unless requested.
- Prefer clear architectural cleanup over transitional indirection when the user explicitly asks for clean breaking refactors.

## When Updating Root Markdown

Use root markdown files for internal repo guidance:

- `README.md` — repository overview and internal workflows
- `QUICKSTART.md` — internal developer startup flow
- `STRATEGY_API.md` — strategy contract and runtime behavior

Keep them aligned with:

- current package boundaries
- actual import policy
- actual runnable commands

## When Unsure

- Prefer the current code and root markdown over stale assumptions.
- If public docs and actual package behavior disagree, trust the package behavior and fix the docs.
- If a flow only works inside the repo, document it only in root markdown, not in `TradeJS-Docs`.
