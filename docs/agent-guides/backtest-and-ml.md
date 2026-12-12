# Backtests, AI gates and ML exports

Framework paths are relative to the repository root. Run personal operations from TradeJS-Project.

Keep these conventions stable unless explicitly changing the ML pipeline.

- Use `yarn ml-train:latest -- --strategy <Strategy> --model <model>` for model training; legacy `ml-train:trendline:*` package scripts are not CLI dispatch commands.
- Backtest workers write chunked JSONL files:
  - `ml-dataset-[strategyName]-[chunkId].jsonl`
- `yarn ml-export` merges chunk files to canonical JSONL export.
- Training consumes base JSONL exports, not derived split files.
- Feature-window parity must remain consistent between backtest write path and inference path.
- Keep causality guards intact unless explicitly debugging.
- For all future backtest/config research sweeps, set `MAX_LOSS_VALUE` to `10` when the config includes that field.
- When updating a backtest `:ai` config, enable both `LONG` and `SHORT`; let the AI gate disable a side later if needed.
- When a symmetric core/lifecycle candidate improves only one direction, keep
  the rejected aggregate experiment and create a separate direction-specific
  follow-up with explicit `_LONG` and `_SHORT` parameters. Keep both sides
  enabled in the combined config, compare it with the same control, and do not
  infer the mixed-side result by silently promoting a global parameter.
- In backtest research and result summaries, report average trade PnL as
  `PnL/trade = total PnL / completed trades`. Do not present the CLI progress
  `avg` as PnL/trade: that value is average PnL per completed test/symbol. Keep
  it only when explicitly labelled `PnL/test` or `PnL/symbol`; use `n/a` for
  PnL/trade when there are no completed trades.
- Every core/backtest report must show three cohorts in this fixed order for
  every reported config and window: `ALL (aggregate portfolio)`, `LONG`, and
  `SHORT`. Show `N`, `PnL`, `PnL/trade`, `PF`, `WR`, `realized MaxDD`, and
  `cadence/day` for each cohort. `N` is completed trades; `PnL` is summed net
  realized trade PnL; `PF` is gross winning PnL divided by absolute gross
  losing PnL; `WR` is winning trades divided by `N`; `realized MaxDD` is the
  maximum peak-to-trough decline of the cohort's chronological completed-trade
  net-PnL equity curve; and `cadence/day` is `N / exact calendar days`.
  Calculate each directional cohort by filtering trades before computing its
  metrics. Calculate aggregate `PnL/trade` as
  `(LONG PnL + SHORT PnL) / (LONG N + SHORT N)`, never as the unweighted average
  of the two side averages. Label directional drawdown explicitly as
  `side-only realized MaxDD`: its time-ordered equity contains only that side's
  completed trades. Label `ALL` drawdown as `aggregate portfolio realized
MaxDD`; do not substitute one for the other. Assign and report baseline or
  candidate status separately for `ALL`, `LONG`, and `SHORT`; never infer a
  side status from the aggregate status.
- Keep both `LONG` and `SHORT` enabled throughout raw-core research and in the
  resulting core config. Do not silently disable, omit, or hide a negative
  direction. The later AI-gate stage evaluates the reconciled LONG and SHORT
  cohorts separately and may apply an explicit held-out-tested `long_only`,
  `short_only`, or direction-aware gate; it does not retroactively change the
  raw-core report. Prefer a gate block because it preserves raw counterfactual
  telemetry. A core side toggle is only an explicit equivalence candidate and
  requires separate runtime authorization.
- For a direction-targeted hypothesis, preregister the target side, the
  supposedly unaffected side, and the matched-control acceptance rule before
  running it. Judge the causal hypothesis primarily on the target cohort:
  require the preregistered improvements in `PnL`, `PnL/trade`, `PF`, `WR`, and
  `side-only realized MaxDD` (a smaller drawdown is better). Require exact
  signal/trade identities and exact `N` on the non-target side, plus equal
  `PnL` within only the documented reconciliation-rounding tolerance, only
  when the architecture makes that side invariant. If shared position
  occupancy, cooldown, order lifecycle, or another interaction can change the
  non-target side, explicitly report occupancy spillover (added/removed trade
  identities, `N`/cadence, and all economic-metric deltas) and require its
  preregistered non-regression rule instead of claiming identity. Evaluate
  aggregate portfolio PnL and aggregate portfolio realized MaxDD as separate
  promotion guardrails. An aggregate failure can block config promotion, but
  it must not be folded into the target-side causal verdict or used alone to
  conceal a side improvement or regression.
- In full-universe backtest research, define portfolio cadence as completed
  trades divided by the exact requested calendar days. Do not divide it by the
  number of tested symbols. Do not extrapolate a full-universe cadence to an
  approximate exchange symbol count. For a deliberately sampled universe,
  any linear universe projection must be reported separately from observed
  cadence, with the tested count, target count, and scale factor.
- Freeze one eligible ticker list, ordered-symbol checksum, exact start/end
  timestamps, config snapshot, and git lineage across a core robustness
  comparison. A mutable Redis universe or config key alone is not sufficient
  evidence. Record missing/error tests per config and never aggregate multiple
  grid `configId` buckets into one strategy result.
- Evaluate long-window core candidates on terminal `365d`, `180d`, `90d`, and
  `30d` half-open slices `[end - days, end)` anchored to the immutable backtest
  window end. Include zero-trade windows. A `--fast --ai` run may be used to capture raw core trade rows for
  this analysis because the BACKTEST entry policy does not apply the AI gate;
  document that distinction explicitly. Confirm shortlisted variants without
  `--fast`, then run standalone shorter horizons when reset/warmup sensitivity
  can change stateful strategy results.
- After a `--fast --ai` run, use reconciled completed-trade JSONL rows as the
  authoritative source for trade-level PnL, PF, PnL/trade, terminal windows,
  and realized portfolio MaxDD. Use Redis per-result `stat` for completion and
  N/W/L/PnL reconciliation; do not replace row-level totals with its aggregate
  when only per-symbol cent rounding explains a small PnL delta.
- Treat the standalone horizons as reset/preload sensitivity tests, not as
  substitutes for terminal slices of the same long run. If their metrics differ,
  investigate replay/state initialization and report both; do not choose the
  more favorable result.
- A multi-cell parameter family may use an all-universe 180d grid as a cheap
  first-stage screen. Label it selection-only, retain every cell, and rerun each
  shortlisted cell on the frozen long window before making any robustness or
  promotion claim. Do not optimize the short screen and report it as long-run
  stability.
- Run shortlisted long-window parameter cells as isolated single-config runs.
  Do not fan out several 1100d full-universe cells inside one worker group: it
  raises peak heap usage and can mix lifecycle/execution state when a strategy
  shares replay state under an incomplete config key. A multi-cell 180d screen
  is allowed only after proving per-config state isolation; otherwise split the
  screen into single-cell runs too. Treat OOM/partial manifests as failed runs
  and never derive aggregate or terminal metrics from their completed subset.
- Treat backtest worker parallelism as one host-wide budget, including runs
  launched by other agents or terminals. Before starting another full-universe
  run, count active tester workers and inspect memory pressure/swap; do not
  launch a third concurrent batch when two batches already create sustained
  pressure. Reduce `-p`, finish an active run, and let memory recover instead
  of relying on per-worker heap limits to prevent an OOM.
- A raw-core JSONL export is acceptance-grade only when its per-config
  N/W/L exactly reconcile with the complete Redis result stats and PnL differs
  only within the documented per-symbol rounding tolerance. Any missing row,
  duplicate conflict, partial manifest, or nonzero N/W/L delta invalidates its
  PF, PnL/trade, terminal windows, and portfolio MaxDD; fix the writer/export
  path and rerun rather than imputing missing outcomes.
- Never run `ai-export` against a backtest whose manifest is still `running`.
  Workers can still own open append streams after some checkpoint results are
  visible; merging or deleting those chunks creates a partial dataset. Keep
  source chunks by default, require a finished manifest, and perform cleanup
  separately only after exact Redis/export reconciliation.
- Treat a cadence floor such as `0.2/day` as a per-window requirement unless
  the research question says otherwise. At `0.2/day`, the minimum completed
  trades are 220/73/36/18/6 for 1100/365/180/90/30-day windows. Preserve failed
  hypotheses and their full resolved configs in immutable local research notes
  so future sweeps do not silently repeat them.
- Treat membership inputs selected outside price candles—wallet registries,
  top-symbol/perp universes, benchmark baskets, allowlists, and similar
  snapshots—as point-in-time data. A current cohort applied retrospectively is
  a provenance limitation, not signal-time causal leakage. Label its estimand
  honestly, keep control/candidates on the identical cohort, emphasize matched
  deltas, and run incumbent/history-age/concentration sensitivity without
  inventing listing dates. It blocks an unconditional historical robustness
  claim, but not bounded core/gate research or selection of one immutable
  `MAX_LOSS_VALUE=1` prospective candidate. Effective-dated membership remains
  required before claiming exchange-wide historical robustness.
- Label a core candidate `strictly robust` only when PnL is non-negative,
  PF is at least 1, and the cadence floor is met on the full window and every
  required terminal window. A still-negative strategy may be retained as an
  `improved research candidate` only when full-window PnL and PnL/trade improve
  over the frozen baseline, required-window cadence remains adequate, and the
  terminal-window/drawdown table makes every regression explicit. Do not call
  aggregate improvement stability when one terminal window collapses.
- Treat `runtime-parity` as core/backtest execution parity, not live AI/ML approval parity:
  - it replays in `ENV=BACKTEST` with order placement enabled and compares replayed entry orders to saved runtime trade records
  - `runtime=0` and `backtest=0` for a strategy means the selected replay targets produced no comparable entries in that window; it does not measure how many AI rows would be approved
  - if AI/ML gates matter, inspect runtime signals/evaluations or run `ai-train` separately
- Treat `ai-train` approved cadence metrics as historical dataset averages over selected rows, not a guarantee of one live approved trade on every calendar day.
- Any claim about expected production cadence must include terminal dataset windows for at least the last `30d` and `7d`, anchored to the export maximum timestamp. Use `yarn ai-train ... -n 0`; its default terminal-window report also includes `90d`.
- Record the export minimum/maximum timestamps and data lag. If the export does not overlap the production period being discussed, report live cadence as unknown instead of extrapolating the full-history average.
- Compare runtime and `ai-train` gate behavior only when git SHA, gate fingerprint, config-id fingerprint, context fingerprint, `MIN_AI_QUALITY`, and the relevant context env agree. Treat a mismatch as a different experiment.
- A strategy release must also bind the canonical resolved core-config SHA-256 and exact core-export SHA-256. Keep AI-research config/context fingerprints separate from effective runtime config/context fingerprints; they hash different representations and must not be substituted for each other. Release evidence from another git/config/export/gate/context logic lineage is invalid even when its file checksum and economics are valid. A different `MAX_LOSS_VALUE` is not logic drift, but it must remain explicit and all monetary comparisons must use the recorded risk-scale normalization.
- A zero-approval terminal window must be reported explicitly even when full-history cadence is healthy. Investigate top reject reasons and current feature availability before changing thresholds.
- After changing a deterministic AI gate, regenerate the terminal-window report and create a new `notes/<Strategy>/YYYY-MM-DD-<slug>.md` record with the resolved config and structured metric snapshot; old notes are not evidence for the new gate lineage.
- `ai-train --localOnly` replays the same local deterministic strategy AI gate used by `AI_MODE=gate`; it does not measure external LLM provider behavior.
- `yarn ai-pocket-search` is the preferred deterministic AI export pocket discovery tool before writing or tuning new AI-gate rules. It reconstructs current strategy AI payloads, groups sharded merged exports, shows progress bars, and writes Markdown reports to `data/ai/output` by default.
- `ai-pocket-search` excludes outcome fields and current deterministic gate output fields from candidate features by default; use `--includeGateContext` only when explicitly auditing existing gate decisions, not when discovering future approval rules.
- `ai-pocket-search` defaults to outer 60/40 (`--validationSplit 0 --testSplit 0.4 --sealTest`). Search uses the whole first 60%; three timestamp-grouped blocks inside it diagnose stability. The last 40% never ranks or refines rules. Freeze candidates before opening it once with native ablation. Internal blocks are development diagnostics, not independent validation. Sparse support stays research-only; historical opened tails never become untouched again. This policy applies equally with and without Jev.
- Treat `AI_MODE=gate` metrics as directly comparable to `ai-train --localOnly`, because both use the local deterministic strategy AI gate with the same `MIN_AI_QUALITY` threshold.
- Do not present `ai-train --localOnly` results as `AI_MODE=llm` expectations; `AI_MODE=llm` depends on external model decisions and must be validated from normal `ai-train`, live runtime records, or another replay that actually includes provider output.
- When reporting approved quality metrics, use `qN+` to mean the effective `MIN_AI_QUALITY=N` live stream, which includes every approval with quality `>= N`.
- Do not present plain `q1` / `q2` / `q3` / `q4` / `q5` as the default approved bucket labels unless the user explicitly asks for the isolated subset; default reporting should use `qN+` notation.
- To compare `AI_MODE=gate` and `AI_MODE=llm`, use live/runtime signal analysis records or explicit replay artifacts that contain both gate and LLM decisions.
- TrendFollow and TrendShift AI gates have recent strategy-specific guardrail tuning; inspect their `guardrails.ts`, `adapters/ai.ts`, and tests before changing thresholds or interpreting qN+ metrics.
- In derivatives gate code, top-level derivatives context is BTC benchmark context. Use `targetContext` / `targetDerived` only for explicitly target-symbol features, name variables accordingly, and treat switching an existing gate from benchmark to target context as a behavior change requiring a new export and validation.
- `DERIVATIVES_CONTEXT_TARGET_ENABLED=false` is a strict data-shape contract in both signals and backtest: never populate `targetContext` or `targetDerived`, even when the target symbol is present in Timescale or in `DERIVATIVES_CONTEXT_EXTRA_REFERENCE_SYMBOLS`. Such symbols may remain available only under `referenceContexts`.
- TrendLine core/runtime config uses `TRENDLINE`; `TRENDLINE_CONFIG` is used in ML payload/training contexts. When applying backtest or result configs to a live/replay strategy config, make sure detector options land in `TRENDLINE`, or the core may run with stale/default trendline detector settings.
- Strategy backtest/config work has a dedicated local skill at `.codex/skills/strategy-backtest-research/SKILL.md`. Use it for strategy implementation, figures, cache-only backtest sweeps, and year-scale `--ai` export prep.
- Local deterministic AI gate research has a strategy-neutral skill at `.codex/skills/ai-train-local-research/SKILL.md`. Use it for `yarn ai-train --localOnly`, `yarn ai-pocket-search`, qN+ metrics, drawdown/winrate reporting, direction/time/symbol stability checks, pocket discovery, and gate-vs-LLM analysis.
