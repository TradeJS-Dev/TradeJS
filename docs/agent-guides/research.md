# Strategy research and forward tests

Framework paths are relative to the repository root. Run personal operations from TradeJS-Project.

## Internal Notes

- Internal notes live under `$PROJECT_CWD/notes/` in `TradeJS-Project`, not in
  this source repository. Everything there is local-only and permanently
  ignored by Git. Never stage, commit, or force-add a research note.
- Internal research notes and audit-style markdown files live under strategy/category directories, never directly under `notes/` or in the repo root.
- Strategy research path: `notes/<Strategy>/YYYY-MM-DD-<short-kebab-slug>.md`, using the exact strategy name exported by its package.
- Repository-wide architecture/ML records live under `notes/Shared/`; one comparison spanning several strategies lives under `notes/CrossStrategy/`.
- One research question plus one immutable run/export lineage equals one file. A new export, run, hypothesis family, or decision requires a new file; do not append dated entries to a rolling strategy log.
- Every new record must follow `.codex/skills/strategy-backtest-research/references/research-notes.md` and use `schema: tradejs-research/v2` frontmatter with a verified compact metric snapshot. Existing v1 records remain immutable.
- The local note is the durable metric record relative to disposable exports and caches. For `reproduction: complete`, embed the full secret-free resolved config, exact commands/selection/partitions, git and gate/config/context lineage, and the complete machine-readable metrics JSON needed to rebuild every displayed table after exports, Redis data, cache, or `data/ai/output` artifacts are deleted.
- Artifact paths and mutable config names are inventory only, not sufficient reproduction evidence. Never fill missing historical fields from current defaults; mark them `partial`, `blocked`, or `legacy-partial`.
- Migrated historical examples now live under paths such as `notes/TrendLine/`, `notes/Shared/`, and `notes/CrossStrategy/`.
- Keep root markdown focused on stable repository guidance and runnable internal workflows.
- Strategy-specific agent workflows may live under `.codex/skills/` when they capture repeatable internal research or tuning procedures.

## Completed research storage

Keep compact research results and all frozen candidates permanently, including
rejected hypotheses, exact code/config/gate, comparison scope, structured
ALL/LONG/SHORT metrics and selection reasons. Before choosing new hypotheses,
read these records and the trial ledger. At the end of the entire study, after
all core/gate/comparison stages and charts are finished, verify those permanent
records and remove its temporary trade rows, feature exports, trace streams,
intermediate datasets and run-specific caches. Follow
`.codex/skills/strategy-backtest-research/references/research-retention.md`.
Do not delete shared inputs still needed by another study or infer completion
from age. Runtime evidence and shared market history have separate policies.
Saved metrics support comparison on the recorded scope; new trade-level
analyses require rerunning the frozen candidate.

Recover old compact results and candidate definitions from existing files only.
If filling the gaps would require another run, retire the study with its
original partial/blocked status, record the missing evidence and delete its
temporary payloads without rerunning it. After final handoff, archive exact
source/dirty changes and remove the dedicated worktree, including selected
candidates. Retain their commit/branch and compact source archive. Protect
canonical checkouts and worktrees still used by active research.

## Research Roots

- `PROJECT_CWD` is the personal project and artifact root. Resolve `.env`,
  `tradejs.config.ts`, `data/`, `notes/`, and research output relative to it.
- `TRADEJS_SOURCE_REPOSITORY_ROOT` is the source repository whose Git SHA,
  remote, dirty diff, code, and build artifacts provide experiment lineage.
- `TRADEJS_FRAMEWORK_REPOSITORY_ROOT` is the exact framework checkout whose
  built Node/CLI modules execute source-aware research. It is required by
  AI-gate ablation when the source root is a standalone strategy; when the
  framework itself is under study, both roots may be the same checkout.
- Source-aware research requires `TRADEJS_SOURCE_REPOSITORY_ROOT` explicitly.
  The two roots may be the same for a standalone developer checkout, but
  research tooling must never infer one from the other.
- Run personal backtest, replay, AI, and research commands from
  `TradeJS-Project`; use this repository as the source root when exercising
  unreleased framework changes.
- When a TradeJS strategy research workflow applies alternative strategy
  source candidates, create one dedicated worktree from the frozen baseline SHA
  per immutable lineage. Keep `TradeJS-Project` canonical and point
  `TRADEJS_SOURCE_REPOSITORY_ROOT` at that exact worktree. Preserve rejected
  diffs and evidence before restoring or removing the disposable worktree;
  commit only the selected candidate.

## ML Workflow Notes

### Professional core research contour

- Use `yarn research:core` and `CORE_RESEARCH.md` for every new core
  control-versus-candidate hypothesis. Preregister one causal mechanism,
  ordered-universe checksum, full resolved configs plus canonical hashes,
  immutable window/costs, target direction, hypothesis family, explicit stage,
  selection rules, and variants before running a screen.
- Treat `data/research/core/<researchId>/spec.json` as immutable. A changed
  hypothesis, config, export lineage, or decision gets a new `researchId`.
  Preserve rejected trials in the append-only hash-chained family ledger so
  multiple-testing correction includes the full denominator.
- Use `stage=screen|isolated_long|confirmation`, require parent research IDs
  for later stages, and regenerate `yarn research:core index`. Never infer a
  stage from period length, artifact names, or the presence of a run ID.
- A selection result is valid only after one-config run manifests complete and
  export N/W/L/PnL reconcile with Redis. Review matched/control-only/candidate-
  only identities, signal-time regimes, ALL/LONG/SHORT metrics, folds,
  bootstrap, overfitting diagnostics, cost stress, and the evidence matrix.
- Add `--researchTrace` only when setup/entry/skip attribution is needed. It is
  compact opt-in telemetry and must not change decisions. Completed AI rows
  carry deterministic setup identity; trace aggregates skips rather than
  logging every candle.
- `report.html` is an inspection artifact. `result.json`, `spec.json`, manifest
  hashes, normalized `trades.jsonl`, and the ledger are authoritative. Run
  `yarn research:core verify --spec <path>` before handoff.
- Treat the research contour as a public testing seam. After changing its spec,
  ingest, metric, comparison, statistical guardrail, reconciliation, trace,
  report, or orchestration behavior, run `yarn research:core:test` and
  `yarn research:core:coverage`. The latter enforces the contour's checked-in
  coverage floor. Test observable specs/results/artifacts and decisions; mock
  only true system boundaries such as Redis, process execution, time/randomness,
  or the filesystem. Do not couple tests to internal call order.
- Keep JSONL ingest single-pass: update the SHA while streaming and parsing rows.
  Do not add a separate full-file read or retain raw rows in memory. Reject a
  completed trade row without a stable signal identity. Full normalized trades
  may remain in memory because chronological portfolio metrics and causal setup
  matching require them.
- Reuse chronologically ordered trade arrays in metric/report paths; sort only
  after detecting an inversion. Group regimes in one pass. Write normalized
  `trades.jsonl` and large matched-pair artifacts through a backpressure-aware
  stream rather than constructing one export-sized string.
- Keep report rendering bounded independently of metric precision. HTML/SVG may
  downsample only the visual curve while preserving endpoints and local extrema;
  never downsample `result.json`, normalized `trades.jsonl`, reconciliation, or
  selection inputs. `report.html` remains non-authoritative.
- Use the shared threshold-rule evaluator for full, terminal, and cost-stress
  checks so null and infinite-PF semantics cannot drift. Enforce terminal cadence
  floors for every preregistered terminal window even when `terminalRules` is an
  empty list.
- Calendar-cluster bootstrap must span the full immutable experiment window,
  including zero-trade clusters. Do not condition uncertainty estimates only on
  active days. Treat CSCV/PBO as unavailable when candidate fold vectors are
  identical and no selection ranking exists.

### Strategy improvement, forward tests, and prospective diagnosis

- All Project-installed TradeJS skills have one editable source under
  `.codex/skills`. `create-tradejs` stages a checksum-bound package bundle from
  that source during build; do not maintain parallel committed copies under
  `packages/create-tradejs/templates`. Existing Projects receive an explicit
  `create-tradejs --update-skills` snapshot and must verify its bundle manifest.
- Use `.codex/skills/strategy-research/SKILL.md` for the automatic
  `research:strategy` workflow on frozen configurations, including resume,
  new-period revalidation, reports, and retention. It does not edit strategy
  detectors or replace the multi-round source-improvement workflow.
- `strategy-improvement-research` owns end-to-end improvement orchestration.
  It delegates preregistered core experiment execution to
  `strategy-backtest-research` and frozen deterministic-gate analysis to
  `ai-train-local-research`; specialist skills must not recreate the complete
  multi-round lineage.
- Use `.codex/skills/strategy-improvement-research/SKILL.md` for a new bounded
  core plus deterministic-gate research lineage,
  `.codex/skills/strategy-forward-start/SKILL.md` only for an explicitly
  authorized risk-1 rollout, and
  `.codex/skills/strategy-forward-status/SKILL.md` for read-only prospective
  inspection. Candidate reporting, comparison, period revalidation, planning,
  and risk scaling have their own focused skills. The deprecated
  `.codex/skills/strategy-release/SKILL.md` is only a compatibility router.
  These contours are strategy-local; portfolio allocation and daily-loss policy
  are out of scope. `MAX_LOSS_VALUE` remains user-selected.
- For every strategy study, report, comparison, revalidation, and chart, resolve
  the current Git-owned `production` deployment before freezing the control.
  When the strategy is present, its exact verified package/config/gate/context
  composition is the only `BASELINE`; an old stable package, historical
  control, or previously selected candidate cannot replace it. Re-evaluate
  that composition on the common research scope because deployment identity
  does not carry a fixed trade count. If the strategy is absent, label the
  chosen control `research baseline`, never production. Follow
  `.codex/skills/strategy-backtest-research/references/production-baseline.md`.
- Treat release work as causal trading research, not an audit checklist. Before
  round 1 write the market thesis, build an opportunity map across formation,
  timing, risk geometry, lifecycle, side/regime, concentration, and execution,
  then choose exploit/repair/explore-or-falsify families from competing
  mechanisms. After every round update the belief ledger from metrics,
  identities, traces, regimes, costs, and support before selecting children.
  Audit, report generation, bug fixes, and infrastructure work do not consume a
  strategy-improvement round or justify a final answer while a safe bounded
  experiment remains.
- Before inventing release hypotheses, audit the strategy's full Git history,
  imported shared helpers, immutable notes, research ledger/index, config
  snapshots, and release artifacts. Persist a hash-linked inventory that
  classifies behavior changes as verified, rejected, partial, untested,
  refactor-only, duplicate, or unreconstructable. Bridge every materially
  stronger prior result to the current frozen window/universe/config/cost
  contract. A weaker current baseline cannot silently replace an unexplained
  historical result.
- Bound release core research to three sequential improvement rounds across at
  most three causal families: one anchor candidate per family, then two
  evidence-driven child candidates per still-viable family in each of two
  refinement rounds. Use causally distinct untested historical changes before
  novel anchors. Keep at most five candidates per family in these rounds, then
  run one mandatory cadence-diverse rescue child for each of up to three best
  valid diagnostic seeds, for 18 core candidates total at most. Freeze the
  complete reconciled core board, then run one independently checksum-bound
  deterministic gate board for the baseline and every behavior-changing core
  candidate; each board has at most five causal gate variants. Freeze a
  chronological core release tail before round 1; improvement and rescue rounds
  may not inspect it, while the post-rescue finalist opens it once on the
  maximum common cached half-open window. Every historical command uses
  `--cacheOnly`.
- After every core round, review the authoritative `research:core` metrics,
  normalized trades, matches, and compact research trace before specifying the
  next variants. Preserve ALL/LONG/SHORT and payoff/DD/cadence, matched/added/
  removed/changed outcomes, occupancy spillover, trace-funnel/skip deltas,
  signal-time regimes, folds/months, concentration, cost stress, bootstrap,
  Holm, DSR/PBO, and a `supported|falsified|inconclusive` mechanism verdict.
  A child round must name parent research IDs, exact config deltas, and the
  predicted trace/metric effect before it runs. Never continue from a PnL-only
  leaderboard or create adjacent threshold nudges without a causal mechanism.
  Persist and hash one causal-handoff payload per family/round with its eligible
  carried control, parent result hashes, mechanism verdict, remaining failure
  mode, and next variant deltas. A candidate that failed the frozen economic
  rule may motivate a child but cannot be relabelled the next control.
- After round 3, build a Pareto frontier from every complete reconciled non-no-op
  candidate and select up to three seeds while maximizing cadence separation,
  preferably one per observed cadence tercile. Use target-side cadence for a
  direction-targeted family and ALL cadence otherwise; retain ALL cadence as a
  guardrail in either case. Diagnose each seed's dominant failure from metrics,
  identity matching, occupancy, traces, terminals, regimes, and cost stress;
  preregister exactly one causal rescue child per seed. Compare rescue children
  to the original authoritative control and use failed seeds only as diagnostic
  parents. Do not emit `STOP_RESEARCH` before this rescue board and the
  historical bridge are complete. If the 18-variant cap leaves a stronger
  reconstructable historical backlog, report incomplete evidence rather than
  claiming the strategy has no edge.
- Rescue seeds do not need to pass the release rule. Low support/cadence, failed
  Holm, negative terminals, or negative PnL are failure modes to diagnose, not
  reasons to skip a rescue slot. A seed needs only complete, reconciled,
  behavior-changing, non-no-op evidence; leave a slot empty only when no such
  cadence-distinct seed or causal point-in-time child exists.
- For the final composition, always produce one full-statistics matrix for
  trailing 1095d, 1460d, 1825d-or-exact-maximum-available, 365d, 180d, 90d,
  30d, and 7d. Record requested and covered days when the maximum cache is
  shorter than five years. Every window includes ALL/LONG/SHORT N, PnL,
  PnL/trade, PF, WR, realized MaxDD, and cadence. When no composition qualifies,
  the matrix is still mandatory for the authoritative control, best aggregate,
  best LONG, best SHORT, rescue children, and direction-policy attempts.
- Before a release verdict, compare raw-core and gate-approved ALL/LONG/SHORT
  for the baseline and every complete core candidate. Core family decisions use
  only the frozen raw-core board; gate evidence cannot reopen core selection.
  Freeze common calendar development/test boundaries (outer 60/40; three stability blocks inside development) across candidate exports,
  open all sealed gate tails together only after every per-core gate spec is
  immutable, and rank only final `core + own gate` compositions against the
  rebuilt gated baseline. Never compare a gated candidate with a raw baseline
  or reuse another core candidate's gate metrics.
  If the current gate approves zero or negligible support from a profitable raw
  side, that core candidate's gate board must test exactly five preregistered
  direction-aware repair variants (control, side pass-through, causal side
  pocket, protected side pocket, direction-aware replacement). Do not reject a
  strategy merely because its current gate discarded an existing side edge.
- Before concluding that no composition finalist exists, run the mandatory
  direction-policy checkpoint when one raw side passes the frozen useful-side
  rule and the opposite side is the dominant aggregate loss. Keep both sides in
  authoritative raw-core evidence, then test exactly five deterministic-gate
  variants: current gate, failing-side hard block, retained-side pass-through
  plus block, causal repair of the failing side, and direction-aware
  replacement. A tested `long_only` or `short_only` gate may become composition
  policy; silently disabling the core side or skipping gate research may not.
- In release gate discovery, reserve the chronological test tail with
  `ai-pocket-search --validationSplit 0 --testSplit 0.4 --sealTest`. Discovery may retain only
  the sealed tail's bounds/counts; open its economics exactly once after the
  five gate variants are frozen in the permanent ablation spec. An already
  exposed test is permanently historical evidence and cannot support
  `READY_FOR_RUNTIME` in that lineage.
- A recent failing direction gets at most one repair round, and only with at
  least 20 independent target-side trades, a preregistered causal signal-time
  mechanism, an untouched evaluation tail, and no prior repair. Do not fit a
  condition to a sparse/exposed 30d or 7d loser set; retain the long-window edge
  and move it to prospective micro-forward evidence instead.
- End every completed release research run with one complete
  `$ai-train-local-research` report and full-export gate replay for every final
  composition. Generate the checksum-bound final-composition dashboard and
  shared three-panel comparison (cumulative net PnL, realized drawdown, and
  loss streak on one UTC axis with explicit baseline/candidate roles) from
  those reports. This remains mandatory for a
  negative verdict: use the frozen current gate/control or side-qualified
  handoff and label it diagnostic-only when no candidate qualifies. Persist and
  hash every structured output plus the chart lineage. A missing per-core gate,
  raw/gated mixed chart, or different-lineage report/chart blocks a complete
  market-unsuitable verdict and any forward action. From TradeJS-Project, run
  `yarn strategy-release decide`; never leave
  the next action as an unbounded “wait”.
- The `strategy-release decide` input must point to the structured chart report
  by path and SHA; the command must recompute and validate that artifact rather
  than trust a self-declared checksum. Local research may leave the server-owned
  target null and return a portable `MICRO_FORWARD_READY` handoff. On the runtime
  Project bind the exact deployment/account/strategy declaration and rerun the
  decision; never use a self-declared resolved boolean.
- When the user has explicitly authorized automatic forward testing, the exact
  frozen candidate may start only on the resolved forward account/deployment at
  `MAX_LOSS_VALUE=1`. Commit and push the strategy package, its Project package
  dependency, and full config before deploy. Run strict Project composition
  validation and record the resulting `strategyRevision` and
  `deploymentCompositionId`; never add a manual runtime version.
  Production Redis config writes are forbidden. This authorization does not
  permit promotion, risk increases, unrelated runtime edits, manual orders, or
  a production-daemon launch on an ambiguous target.
- After a candidate is successfully deployed and its manifest, runtime
  identity, account binding, enabled declaration, and single-process ownership
  are verified, append an immutable production-baseline record to the existing
  release/candidate ledger. Future research treats that deployed composition as
  `BASELINE` and the prior production baseline as superseded. Do not promote
  the candidate on publication/config change alone, and do not rewrite its
  original historical selection record.
- Build equal-length historical drawdown envelopes with
  `yarn strategy-release profile` from the finalist's normalized
  `trades.jsonl`. Freeze the prospective closed-trade floor, minimum parity
  ratio, maximum order-failure rate, core/gate expectancy, and overfit estimate
  plus minimum causal-regime coverage in the release manifest; do not diagnose
  against mutable thresholds.
- `yarn strategy-release create` must independently hash and semantically
  validate every referenced artifact, derive gate results from the measured
  core/gate/parity/execution payloads, and reject draft booleans that disagree.
  Missing, invalid, unreconciled, or incomplete evidence takes
  precedence over an economic verdict and yields `INSUFFICIENT_EVIDENCE`.
  `READY_FOR_RUNTIME` is advisory and never authorizes runtime config writes,
  `MAX_LOSS_VALUE` changes, orders, daemons, deployment, or promotion.
- In prospective diagnosis, establish immutable lineage and runtime/replay/
  execution parity before economic attribution. A material known mismatch is
  `RUNTIME_DIVERGENCE`; an adequately supported comparable loss inside the
  frozen equal-length envelope is `EXPECTED_DRAWDOWN`; an adequate comparable
  breach is `GENERALIZATION_FAILURE`; unresolved completeness stays
  `INSUFFICIENT_EVIDENCE`.
- Scope every runtime scorecard to exactly one strategy and bind it to the same
  release-manifest strategy before diagnosis. A generalization subtype requires
  prospective shadow-raw-core expectancy, deterministic-gate expectancy, and
  causal regime coverage; do not guess a subtype when those books are missing.
- Require one clean logic lineage across every scoped evaluation, signal, and
  trade. Compare composition id (when bound), git SHA, effective runtime logic
  config, gate, and context with the frozen manifest. Track `MAX_LOSS_VALUE` as
  a separate immutable risk-scale lineage: a change alone does not invalidate
  logic evidence, but PnL/drawdown must be normalized by the runtime/release
  scale ratio. Missing or invalid risk scale blocks economic attribution as
  `INSUFFICIENT_EVIDENCE`; missing, dirty, conflicting, or different logic
  lineage is `RUNTIME_DIVERGENCE`.
- Keep micro-live, shadow composition, shadow raw core, and gate-comparison
  evidence distinct. LLM comparison defaults to AI-approved candidates only and
  is advisory; persist disagreements without letting the LLM affect deterministic
  trading decisions.
- Keep checksum-verified G/L/E/D/P/R marker envelopes in local/CI research.
  Production configuration and the Strategies UI must not depend on them or
  show an evidence availability state.
- Retention defaults to 3 days for operational Redis evidence, 14 days for
  verbose payloads, 90 days for verified aggregate bundles, and permanent
  compact ledgers/manifests/outcomes/disagreements/markers. Cleanup is dry-run
  unless `--apply` is explicit and never deletes unverified or unaggregated
  evidence.
- Treat release manifests, monitoring profiles, diagnosis decisions, marker
  envelopes, retention plans, and dashboard timeline normalization as public
  testing seams. Prefer contract-level tests; mock only filesystem, time,
  process execution, Redis, or other true boundaries.
