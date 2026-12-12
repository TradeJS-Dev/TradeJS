# Framework and strategy runtime rules

Paths and commands are relative to the repository root unless a Project directory is named.

### Strategy Runtime Rules

`core.ts` in a strategy should:

- evaluate entry/exit logic
- return `skip`, `entry`, or `exit`
- generate `figures` for visual inspection when a strategy depends on recognizable chart geometry such as trendlines, pivots, breakouts, bands, or double-top/double-bottom patterns

`core.ts` should not:

- call AI prompt pipeline directly
- call ML gRPC directly
- place/close orders directly

Use `strategyApi` and shared runtime instead.

`strategyApi.entry(...)` expectations:

- strategy provides `direction` and `orderPlan`
- `code` is optional
- runtime resolves `timestamp`, `currentPrice`, `takeProfitPrice`, `riskRatio`

`entryContext` is the source of truth for runtime execution fields.

Geometry-based strategies should keep visual artifacts in the strategy package:

- build figures from deterministic runtime state, not from UI-only code
- include enough lines/points to inspect why a trade happened in backtest artifacts
- avoid relying on Pine drawings as the source of truth after a strategy is ported to TypeScript

Stateful strategy best practices:

- If a strategy keeps rolling detector state, pivots, zones, trend state, pending signals, or delayed confirmation state, put that logic behind a replayable engine API such as `createXEngine({ initialCandles })` with `next(candle)` and `getState()`.
- Engine construction must rebuild state by replaying `initialCandles` through the same transition path used for live candles. Do not only seed derived arrays from history while leaving pending/confirmation state empty.
- `core.ts` should call the engine for the current candle and keep StrategyAPI side effects, position checks, order planning, and indicators payload wiring outside the detector engine.
- Add unit coverage proving `initialCandles + next(lastCandle)` matches a continuous run, especially for strategies with pending confirmation on the next bar.
- Do not change strategy engine or shared execution behavior unless the user explicitly asks for that implementation change. When a runtime/execution behavior change looks useful, propose it first and continue with data/config work unless approved.

Strategy authoring best practices:

- Build new strategies as replay-safe from the first implementation. The core runner should make decisions from the current closed candle, replayable engine state, and StrategyAPI context helpers, not from ad hoc market snapshots.
- Prefer `strategyApi.getDecisionPriceContext()` for signal-time `timestamp`, `currentPrice`, and current candle access. StrategyAPI does not expose full market history or connector-backed market snapshots to strategy cores.
- Prefer `strategyApi.getCurrentIndicatorsContext()` or `strategyApi.getBaseContext()` for indicator and shared context reads. The indicator snapshot type is inherited from `CreateStrategyCore`; do not provide a generic type argument. Avoid direct `indicatorsState.onBar()` / `indicatorsState.snapshot()` in new strategy cores unless the code is inside an intentional once-per-candle detector transition.
- Do not fetch or read full market history in strategy cores. If a detector or guardrail needs recent candles, keep a bounded replayable history in `strategyApi.createStateController(...)`, seed it from `initialData`, append the current candle once per timestamp, and store only the required tail.
- Keep detector engines pure: no StrategyAPI calls, no positions, no order plans, no AI/ML calls, no connector access. Engines should accept candle/config input and return deterministic signal/state output.
- Keep execution decisions in `core.ts`: position checks, cooldown, policy gates, risk sizing, figures, `strategyApi.entry(...)`, and `strategyApi.exit(...)` belong outside the detector engine. Do not return raw exit objects or provide manual exit price/timestamp fields.
- Build figures from deterministic engine/baseContext/signal data. Do not depend on UI-only code or unbounded market history to explain an entry.
- Resolve BTC/ETH, MTF, derivatives, relative-strength, and venue-spread inputs at or before the evaluated candle timestamp. Prefer fields already normalized in `additionalIndicators.baseContext` / `baseContext` over custom lookup chains.
- For order entry, pass `direction`, `orderPlan`, optional `code`, `figures`, `indicators`, and `additionalIndicators` to `strategyApi.entry(...)`; let the shared runtime resolve entry context fields.
- Add focused unit tests for every new strategy covering continuous run vs `initialCandles + next(lastCandle)`, same-timestamp idempotence, delayed/pending confirmation state, entry/exit payload shape, and any bounded-history guardrail behavior.

Runtime AI config conventions:

- Jev uses one current nine-question set in backtests and runtime. `--jev`
  enables enrichment; there is no question-set selector or old-version fallback.
  Reject obsolete recordings/models and collect current answers instead.
  Jev supplies AI-gate features and never owns entry approval.

- `AI_ENABLED` remains the primary runtime AI on/off switch, matching the existing `ML_ENABLED` convention.
- `AI_MODE` selects the AI decision source when `AI_ENABLED=true`.
- Supported `AI_MODE` values are:
  - `llm` — default; runtime calls the configured AI provider and uses the LLM analysis for the AI quality gate.
  - `gate` — runtime uses the local deterministic strategy AI gate for entry quality, while still calling the configured AI provider for Telegram commentary and later gate-vs-LLM comparison.
- In `gate` mode, persist the LLM analysis with gate comparison metadata (`gateAnalysis`, `gateDecision`, `llmDecision`, `gateContradictsLlm`) so later research can compare live gate and LLM behavior.
- Keep `MIN_AI_QUALITY` as the shared quality threshold for both `gate` and `llm` decisions.
- Runtime/replay/signals config normalization goes through `packages/cli/src/lib/runtimeModeConfig.ts`; use that helper instead of duplicating `ENV`, `INTERVAL`, `MAKE_ORDERS`, or mode-specific overrides in scripts.

### Indicator Rules

- Keep shared indicator logic neutral and reusable.
- Do not add strategy-specific branches inside shared indicator modules unless explicitly requested and architecturally justified.
- If a strategy needs extra series, prefer general-purpose derived fields that other strategies can reuse.
- `additionalIndicators.baseContext` is the canonical current shared indicator snapshot for runtime AI/gate/Telegram/prompt logic.
- `signal.indicators` is the historical indicator/series transport for backtest, replay, and ML transforms. Do not treat it as the primary current-value source for AI/runtime decisions when `baseContext` is available.
- Avoid current-value fallback chains from `additionalIndicators.baseContext` back to legacy flat fields; migrate call sites to the canonical context instead.
- Keep base-context volatility logic in `packages/core/src/utils/indicatorBaseContextVolatility.ts`; do not inline new volatility helpers back into `indicatorBaseContext.ts`.
- Base shared context should stay grouped by purpose:
  - `raw`: current MA / ATR / BB / OBV / price stats / levels / BTC correlation / venue spread
  - `regime`: trend, volatility, and momentum state
  - `structure`: level distance, range position, breakout/rejection state
  - `participation`: volume, turnover, OBV slope, effort-vs-result
  - `relative`: BTC relative strength and benchmark MA bias
  - `derivatives`: Coinalyze-derived positioning summary
  - `mtf`: compact MTF candle snapshots

### Market Context / Timescale

- Timescale bulk upserts must stay below PostgreSQL bind-parameter limits. Use the focused command modules under `packages/infra/src/timescale/marketContext/commands.ts` and `packages/infra/src/timescale/hyperliquidWhales/commands.ts` for market trade flow, order book depth, market breadth, and whale rows instead of building one huge INSERT.

### Signals / Backtest Parity Rules

- `yarn signals` evaluates only the last closed candle; do not include the still-forming newest candle in strategy decisions.
- `yarn signals` is the one-shot/manual runtime path. `yarn signals:daemon` is the long-running production path and must preserve keyed StrategyAPI state only for the next sequential closed candle.
- Do not retain a full strategy runtime or indicator controller per symbol/strategy in the signals daemon. Runtime wrappers and indicator history are disposable per evaluation; only bounded detector state from `createStateController` may survive between cycles.
- Keep the production daemon heap bounded through `SIGNALS_DAEMON_HEAP_MB` and retain its per-cycle RSS/heap/state-key log line when changing process supervision.
- The signals daemon must rebuild a strategy from the rolling warmup history after restart, a candle gap, an effective config change, or its bounded live-bar limit. Catch-up recovery must not place historical orders or send historical notifications.
- The signals daemon must re-read the Git-owned deployment declaration and optional Redis pause controls every cycle. Pause/resume must take effect without a restart; a newly deployed Project image changes the computed revision/config/ticker/account identity and rebuilds the lifecycle.
- Runtime lifecycle identity includes connector, symbol, interval, strategy, and the computed `strategyRevision` from verified packages plus parsed effective config. The target-level `deploymentCompositionId` binds the complete deployment. Production must not merge `users:<user>:strategies:*` config or results overlays. Removed tickers or strategies must be evicted from memory.
- Production runtime declarations live only in `TradeJS-Project/tradejs.config.ts`. Redis owns trading accounts, optional pause overrides, audit events, heartbeats, signals, and trades; it does not own deployments, release pointers, or strategy config.
- `users:<user>:runtime:controls` is optional. An absent key or strategy override means “follow Git enabled”; malformed controls or Redis unavailability must fail closed. Pause writes only `entriesPaused: true`; resume removes the override and deletes an empty document.
- Do not add Redis strategy-state persistence unless every participating engine exposes a complete versioned transition checkpoint and restore path. Diagnostic `getState()` snapshots are not sufficient checkpoints.
- AI/ML/gate approval decisions must be strictly signal-time causal. `yarn signals`, `yarn backtest`, `yarn replay`, and `ai-train --localOnly` must decide from data available at the signal candle decision time, not from later execution or outcome fields.
- Delayed-entry execution telemetry such as `backtestExecution.executionPrice`, `entryDelayMoveBps`, delayed entry timestamps, realized exit reason, or final trade result may be exported and analyzed after the fact, but must not be used as inputs to AI-gate approval, deterministic quality, or prompt-time decision context for the same signal.
- `BACKTEST_ENTRY_DELAY_BARS` may change fill timing, execution price, and PnL. It must not change the signal-time gate decision unless an equivalent live/runtime pre-entry re-evaluation path exists and is used by both `yarn signals` and `yarn backtest`.
- `yarn signals` runs on a separate runtime server in the current production workflow. The local Redis in this checkout is not the source of truth for live runtime signals, runtime signal evaluations, or runtime trade records unless the user explicitly says they synced/copied runtime data locally.
- Local research Redis does not own production deployment/account bindings.
  Missing local deployment, account, credential, signal, or trade keys are not
  production blockers and are not evidence of absence. Produce a secret-free
  portable release handoff locally; resolve and verify deployment/account
  identity only against the runtime server before forward or live execution.
- Cross-machine composition matching compares committed source plus canonical
  core/gate/runtime-logic/context identity. Operational config key/id,
  `ACCOUNT_ID`, `DEPLOYMENT_ID`, and `MAX_LOSS_VALUE` are separate
  binding/risk provenance and must not cause a false logic mismatch.
  API credentials are server secrets and must never be exported, hashed into
  release evidence, or compared between environments.
  Do not create a new release when only runtime `MAX_LOSS_VALUE` or a server
  binding changes. Preserve its deployed `compositionId` and retain those
  changes as separate immutable markers.
  `ENABLE`, `AI_ENABLED`, `AI_MODE`, quality thresholds, detector/side policy,
  interval/universe, and execution/context semantics still require parity.
- Do not conclude that a strategy did not run in live runtime just because local Redis has no `users:root:runtime:signals:*` or `users:root:runtime:signal-evaluations:*` keys. Ask for or inspect the remote runtime server data/artifacts when live-runtime evidence is required.
- Runtime evidence has one accepted composition contract: embedded deployment snapshot schema v2 and runtime lineage schema v3 on every evaluation, signal, trade, and persisted scope. Do not translate another runtime schema or reconstruct identity from `strategyConfigs`, mutable Redis, evaluation names, or current source metadata. Lineage-less `evaluationStatsBuckets` are debug telemetry only: never publish, sync, replay, or score them as immutable runtime evidence.
- `yarn signals` runs over the full active ticker universe by default; use explicit ticker filters only when the task asks for a narrowed run.
- Keep `yarn backtest`, `yarn replay`, and `yarn signals` using the same strategy runtime path where practical. Avoid separate indicator or AI/ML payload logic for only one execution mode.
- Backtest indicator warmup may use cached coverage, but replay must resume from the actual restored checkpoint timestamp, not from the end of a coverage-only prefix. Coverage rows without a matching checkpoint are not a complete runtime state.
- BTC reference series used for relative strength or venue spread may be passed as the full aligned available series, but consumers must resolve values at or before the evaluated candle timestamp to avoid lookahead.
- When checking indicator correctness, compare `additionalIndicators.baseContext`, `signal.indicators` history arrays, and ML/AI payload builders separately; they have different purposes and should not be collapsed into one transport.
- Runtime signal code is split across `packages/cli/src/lib/signals/runtimeStrategies.ts`, `packages/cli/src/lib/signals/evaluations.ts`, `packages/cli/src/lib/signals/skipStats.ts`, and `packages/cli/src/lib/signals/telegram.ts`; inspect these helpers before changing `packages/cli/src/scripts/signals.ts`.
- Detailed runtime signal evaluations are stored for signal/error paths, while skip-heavy evidence may be available only through runtime skip stats unless detailed data was explicitly captured. Do not treat missing detailed skip records as proof that evaluation did not happen.

### Replay / Runtime Diagnostics

- `yarn replay` stores replay results under `users:<user>:backtests:results:replay:<timestamp>` and includes `runtimeComparison` details when runtime compare is enabled.
- When local runtime trades are unavailable, replay comparison falls back to direct exchange entry comparison (`getEntryExecutions` / `getClosedPnl`). In that mode, `RT PNL=0.00$` can mean closed PnL was unavailable from the exchange response, not that realized PnL was actually zero.
- Replay/runtime matching compares expected backtest entries against runtime or exchange entries with an entry timestamp offset of one replay interval. Inspect `packages/cli/src/lib/replay/runtimeComparison.ts` and `packages/cli/src/lib/runtimeParityDetails.ts` for matching, nearest-candidate, slippage, and mismatch-drilldown behavior.
- Use mismatch drilldown classifications carefully:
  - `gated_or_policy_blocked` means a signal/evaluation existed but AI/ML/policy/order status blocked entry.
  - `completed_signal_without_match` means an order path completed but no matching replay/backtest entry was found within tolerance.
  - `no_runtime_evaluation` means no local runtime signal/evaluation was available to the comparison; in this environment, that may simply reflect that live `yarn signals` runs on another server.
- Replay matched details already calculate entry/exit price deltas and slippage cost. Prefer inspecting those fields before adding a broad backtest slippage assumption.

### Plugin Rules

Expected public plugin exports:

- strategy plugin: `strategyEntries`
- indicator plugin: `indicatorEntries`
- connector plugin: `connectorEntries`

Project-level registration goes through `tradejs.config.ts` using:

- `strategies`
- `indicators`
- `connectors`

Default preset:

- `basePreset` from `@tradejs/base`

### Shared Strategy Helpers

- Strategy-neutral AI-gate, config, context, figure, number, position, risk,
  and bounded-state helpers live behind explicit `@tradejs/strategy-kit/*`
  subpaths. Change and test them in `TradeJS-Strategy-Kit`, not in this
  monorepo or a consuming strategy package.
- TrendLine and ReverseTrendLine are the single combined strategy-package
  exception. Their family-wide payload and guardrail primitives live in
  `src/TrendLine/family.ts` in `TradeJS-Strategy-TrendLine` and ship with both
  strategies in `@tradejs/strategy-trend-line`; do not create a separate
  family-kit.
- TrendLine and ReverseTrendLine use the public Strategy Kit number helpers;
  do not move their family-specific guardrails into Strategy Kit.
- Shared causal range geometry is strategy-neutral and lives behind
  `@tradejs/indicators/range-geometry`. Keep Grid-specific config translation
  in the strategy package and detector behavior in the indicator module.
