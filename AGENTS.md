# AGENTS.md

## Scope

These repository rules apply to `/Users/aleksnick/dev/tradejs/investing`.

## Purpose

Use this file as the default operating guide for automated agents in this repo.
Keep changes small, respect package boundaries, and align with the current TradeJS architecture.

## Workspace Routing

- The canonical workspace map is `~/dev/tradejs/AGENTS.md`. Do not enumerate
  sibling repositories when that map already identifies the owner.
- This checkout owns framework packages, CLI/runtime behavior, the app package,
  indicators, connectors, infra adapters, and TradeJS-specific research skills.
- Strategy behavior lives in the matching standalone
  `~/dev/tradejs/tradejs-strategy-*` repository. Shared strategy-neutral helpers
  live in `~/dev/tradejs/tradejs-strategy-kit`.
- Run personal backtest, replay, Redis, evidence, and research operations from
  `~/dev/tradejs/tradejs-project`; keep this checkout as
  `TRADEJS_SOURCE_REPOSITORY_ROOT` when its code/lineage is under study.
- For personal trade review and indicator research with external services, follow
  the plugin guidance in `~/dev/tradejs/tradejs-project/AGENTS.md` under
  `Плагины для разбора сделок и поиска индикаторов`.
- User-facing docs and landing changes go directly to `tradejs-docs` and
  `tradejs-site` respectively.

## Навыки качества кода

Локальные инженерные навыки находятся в `.agents/skills/`. Перед применением
читай соответствующий `SKILL.md` и только нужные справочники:

- `task-planning` — нетривиальный план по требованиям, коду и рискам.
- `ub-mode` — реализация и рефакторинг с ясными границами и строгими типами.
- `task-unit-test-coverage` — выбор и добавление содержательного покрытия.
- `vercel-composition-patterns` — границы и API общих React-компонентов.
- `vercel-react-best-practices` — запросы, эффекты и производительность React/Next.js.
- `web-design-guidelines` — проверка изменённого веб-интерфейса.

Этот набор не входит в Project bundle из `.codex/skills`, не заменяет его
исследовательские процессы и не меняет владение кодом по карте workspace.

## Read the rules for the current task

Read the owning package's `AGENTS.md` before editing it. The following references
carry the repository rules for their topics. Paths in them are relative to the
framework root unless they name TradeJS-Project.

| Task | Read before working |
| --- | --- |
| Strategy runtime, indicators, plugins, shared helpers, Timescale, signals, replay or backtest parity | [Framework and strategy runtime rules](docs/agent-guides/runtime.md) |
| Research roots, notes, retention, core experiments, candidate selection, rollout or prospective diagnosis | [Strategy research and forward tests](docs/agent-guides/research.md) and the matching skill below. For core experiments also read [CORE_RESEARCH.md](CORE_RESEARCH.md). |
| Backtest metrics, ML exports, gate training, historical windows or cadence | [Backtests, AI gates and ML exports](docs/agent-guides/backtest-and-ml.md) |
| Base context, indicator features or ticker profiles | [CONTEXT_FEATURES.md](CONTEXT_FEATURES.md) and the context rules below |
| Portfolio limits, exits, capacity or portfolio AI inputs | [PORTFOLIO_POLICIES.md](PORTFOLIO_POLICIES.md) and the portfolio rules below |
| Runtime status or diagnostics | Read **MCP access** below before accessing remote evidence. |

## TradeJS workflow skills

Read the matching `.codex/skills/<name>/SKILL.md` in full. Run personal research
from TradeJS-Project. Ordinary framework edits use the engineering skills above.

| Skill | Use when |
| --- | --- |
| `$strategy-backtest-research` | Implement or tune a strategy, prepare figures, run a cached backtest or prepare a core export. |
| `$ai-train-local-research` | Investigate deterministic gates, pockets, drawdown, cadence or gate vs LLM. |
| `$strategy-candidate-report` | Show the last selected candidate and its saved metrics. |
| `$strategy-candidate-compare` | Compare the selected candidate with the deployed composition. |
| `$strategy-factor-check` | Check relative strength versus BTC across Bybit USDT contracts on cached bars. |
| `$strategy-research-review` | Review verified research history, failures and exposure. |
| `$strategy-hypothesis` | Specify a falsifiable mechanism and stopping rules. |
| `$strategy-signal-research` | Measure pretrade events against matched controls. |
| `$strategy-portfolio-research` | Separate ordering and delayed-entry effects in portfolio replay. |
| `$strategy-joint-loss` | Measure overlapping bad days for two frozen core variants. |
| `$execution-shortfall` | Attribute one entry's price difference and fees from an execution calibration report. |
| `$strategy-improvement-plan` | Propose an improvement plan from evidence. Planning ends before running experiments. |
| `$strategy-improvement-research` | Research a new, bounded change to strategy source and its gate. |
| `$strategy-research` | Run or resume an automatic study of fixed configurations through its verified report. |
| `$strategy-period-revalidate` | Test frozen candidates and the deployed control on new dates without retuning. |
| `$strategy-forward-status` | Inspect an existing forward test and its runtime evidence, read-only. |
| `$strategy-forward-start` | Start an explicitly authorized forward test of one exact candidate at risk 1. |
| `$strategy-risk-scale` | Make an explicitly requested risk-only change to the same deployment. |
| `$backtest-config-redis` | Read a named saved backtest configuration. |
| `$save-strategy-config-from-backtest` | Promote a backtest configuration into the Git-owned Project declaration on explicit request. |
| `$runtime-parity-mismatch-analysis` | Explain an existing mismatch JSON file. Inspect the artifact first. |
| `$tradejs-mcp` | Inspect remote TradeJS market and runtime data through authenticated MCP. |
| `$tradejs-docs` | Write or edit user-facing TradeJS documentation. |
| `$strategy-release` | Route legacy release requests to one focused skill. |

## Development and verification

Use Node.js 24 from `.nvmrc` (`nvm use`) and Yarn 4. After changing code run
`yarn prettify`, review the diff, then run the checks relevant to the change.
Prefer `yarn checks` for full verification. It includes the deterministic
Codex guide check. Run `yarn agents:check` for guide-only changes. See
[the routing evaluation](bin/agent-routing/README.md) to compare instructions
against the same Russian requests in fresh Codex sessions.

Use public package subpaths and package-local imports. Keep `core` browser-safe,
server execution in `node`, persistence in `infra` and shared contracts in
`types`. Read [framework development and verification](docs/agent-guides/development.md)
before changing imports, package boundaries, builds, tests, published flows,
release tooling, sandbox behavior or documentation. It also lists the component
checks and which repository owns each kind of documentation.

Keep diffs focused and preserve public APIs unless the task changes them.
Use the current source and runnable package behavior to resolve documentation
discrepancies. Public user documentation belongs in TradeJS-Docs.

## Trading risk notices

Keep a visible [trading risk notice](https://docs.tradejs.dev/introduction/trading-risks)
in the framework and trading package READMEs. Cover investment advice, simulated
performance, possible loss of capital, leverage, automation failures and user
responsibility. Explain the limits of indicators and flag real funds for
connectors that can place orders. Label simulated results alongside figures.
Keep these notices separate from license terms.

## MCP access

Prefer the authenticated TradeJS `/mcp` endpoint for remote market/runtime data,
backtest jobs, and verified runtime-evidence/feedback/parity reports. Check
`tradejs_info` and `runtime_get_status` first: local storage never establishes
production state. Bind every investigation to the exact user, deployment,
account, time window, `strategyRevision`, and `deploymentCompositionId`.

Use `diagnostics_list_reports` and `diagnostics_get_report` before requesting a
new diagnostic run. Download full artifacts through `artifact_get`, decode
base64 chunks and verify size plus SHA-256 before local analysis. Do not infer
no activity from missing retained records. Aggregate skip counters are debug
telemetry, not immutable evidence.

Only start/cancel background jobs when requested by the user. Reuse an
idempotency key for an identical request; a disconnect never cancels a job.
MCP cannot place/cancel/close live orders, edit runtime config, deploy, or send
notifications. Do not fall back to SSH or broader credentials without an
explicit operational request. OAuth consent/login remains user-managed.

## Context features and ticker profiles

Before changing baseContext, AI marketContext or indicator feature exports, read
`CONTEXT_FEATURES.md`. Keep canonical measurements separate from strategy setup
state and gate policy. New strategy/indicator AI inputs must declare their unit,
role, scope, version and source through `aiFeatures`, with an export/reconstruction
and pocket-discovery test. Arrays require explicit causal projections. Never
expose outcomes, current gate decisions or dataset coverage as approval evidence.
Preserve existing public fields and gate semantics unless a versioned migration
is explicitly part of the task. Monthly ticker profiles are immutable shared
market snapshots; prepare them cache-only from an explicit USDT universe and do
not delete them with research payloads. Benchmark hot-path changes against the
same source/config/history fixture and report actual strategy compatibility.

## Portfolio execution policies

Before changing portfolio limits, profit exits, opposite-fill exits or portfolio
AI inputs, read `PORTFOLIO_POLICIES.md`. Keep rules in the pure core and use the
same coordinator in runtime and shared replay. Never equate order acknowledgement
with fill or close acknowledgement with disappearance. Persist capacity before
submission, include pending orders, and fail closed on uncertain ownership or
state. Isolated symbol backtests cannot validate portfolio rules. Preserve the
pre-admission feature snapshot and test no-order mode as well as enabled execution.

## Reuse tools created during a task

Before completing a task, review every new helper, script and analysis tool for
future reuse. If it has a concrete repeatable use, add it to its owning package
or workflow in the same task instead of leaving the only copy in `output/`,
`data/`, a temporary directory or a research note. Check existing tools first;
extend their public seam rather than creating a competing implementation.

- Framework-neutral calculations and CLI reports belong in the framework;
  strategy logic belongs in its strategy repository. Workflow-only automation
  may live in the owning skill. Follow the workspace routing map.
- Replace study dates, absolute personal paths, strategy names and mutable
  global assumptions with explicit validated inputs. Keep a small typed entry
  point, reproducible outputs, usage instructions and meaningful tests.
- Keep research payloads, secrets and generated reports outside Git. Preserve
  source/config/input lineage and distinguish diagnostic samples from complete
  populations. Do not copy historical study state into production code.
- Do not build a speculative generic framework for a genuinely one-off step.
  State briefly in the handoff why a new tool was retained or left study-local.
  This rule does not authorize unrelated commits, publishing or deployment.

For reusable trade snapshots, pocket comparisons and drawdown episode charts,
use `research-visuals`; read `RESEARCH_VISUALS.md` for input and evidence rules.
