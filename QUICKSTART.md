# TradeJS Quickstart

Use this monorepo for framework development and package verification. Run the
personal app, infrastructure, backtest, replay, AI, and research workflows from
`~/dev/tradejs/tradejs-project`; that project owns `.env`,
`tradejs.config.ts`, `data/`, `notes/`, and local Compose.

## 1. Prerequisites

- Node.js `24.19.0` (from `.nvmrc`)
- Yarn `4.x` (`corepack enable`)
- Docker + Docker Compose

## 2. Install Dependencies

```bash
corepack enable
nvm use
yarn
```

## 3. Start Infrastructure

```bash
yarn infra-up
yarn doctor
```

Services:

- TimescaleDB (`127.0.0.1:5432`)
- Redis (`127.0.0.1:6379`)

## 4. Run the App

```bash
yarn dev
```

Open the local URL printed by Next.js (`http://localhost:3000` by default).

Useful routes:

- `http://localhost:3000/routes/backtest` — saved backtest runs and detail pages
- `http://localhost:3000/routes/dashboard` — chart view for signals and market inspection

Single command alternative:

```bash
yarn dev:with-infra
```

## 5. Create Or Update A Local User

```bash
yarn user-add -u root -p 'StrongPassword123!'
```

Use the created credentials on `/routes/signin`.

## 6. Configure Account Settings In The UI

After sign in, open the gear icon in the left sidebar.

Exchange credentials are stored only in canonical trading-account records.
Create a Bybit account in the **Trading accounts** section and bind its id to a
runtime deployment. User profile settings contain shared service settings,
including:

- `AI_API_KEY`
- `AI_API_ENDPOINT`
- `TG_BOT_TOKEN`
- `TG_CHAT_ID`

Use the drawer to:

- create, rotate, disable, and select trading accounts
- change the password
- set per-user OpenAI provider settings
- set per-user Telegram bot delivery settings

## 7. Run Basic CLI Flows

```bash
yarn build:ci
yarn backtest
yarn backtest -- --days 3 --config TrendLine:prod
yarn results
yarn signals -- --deployment <deployment-id>
yarn signals:daemon -- --deployment <deployment-id>
yarn signals:summary -- --printOnly
yarn runtime-parity -- --days 3
yarn bot
```

For a timing breakdown, set `TRADEJS_BACKTEST_PROFILE=1` and use one worker
(`-p 1`). Each completed test or shared candle loop emits one
`backtest-profile` JSON line. `elapsedMs` covers the worker's test, and
`stageMs` sums timed operations such as candle loading, strategy evaluation
and exit checks. Shared groups count their preload once. Remaining time
includes work outside the timed operations. Use a separate wall clock for
CLI startup and persistence.

After upgrading all candle writers, run
`psql -X -v ON_ERROR_STOP=1 -f sql/migrations/20261215_candles_series_index.sql`
against the selected database during a quiet period. The primary key can
serve both time directions for a fixed provider, symbol and interval.
Older writers can recreate the extra index. Test the migration with
`psql -X -f sql/tests/candles_series_index.sql` in an empty disposable
TimescaleDB database.

## Telegram Notifications

Telegram delivery uses per-user settings from the account drawer:

- `TG_BOT_TOKEN`
- `TG_CHAT_ID`

Runtime signal delivery:

- `yarn signals -- --notify` sends Telegram messages for runtime signals
- production runtime runs `yarn signals:daemon -- --notify --makeOrders`; `yarn signals` remains the one-shot manual and recovery command
- Bybit candle streaming is enabled automatically in `signals:daemon`; REST only fills startup/reconnect gaps. Use `SIGNALS_KLINE_WS_ENABLED=0` to roll back to the previous REST-only cycle.
- the production app entrypoint also supervises `yarn market:ws`, which serves dashboard live candles on port `3001` through the deployment proxy path `/ws/market`
- signals with `orderStatus=skipped` or `orderStatus=canceled` are not sent to Telegram anymore
- deliverable signals are sent one by one so the main signal message stays grouped with its optional AI analysis message
- the main signal message tries to send a screenshot with caption first; if photo delivery fails, TradeJS falls back to a text message
- if AI analysis exists for the signal, it is sent as a separate follow-up Telegram message

### Automated strategy research

In a strategy chat, invoke `$strategy-research` to restore its context and run
the process through a verified report. Use `$strategy-research TrendLine` when
the strategy is not clear from the chat.

`tradejs research:strategy` runs a frozen research plan through cached-history
checks, raw backtests, development-only filter discovery, native gated entry
execution, confirmation and an HTML report. It saves each completed stage and
resumes the same plan after an interruption. It never publishes packages or
changes the production declaration.

Run it from `TradeJS-Project` with an exact source checkout in
`TRADEJS_SOURCE_REPOSITORY_ROOT`. The selected CLI and its Node runtime must both include research entry policy
support. The workflow fingerprints the actual executable, its modules and
Project strategy packages. A mixed or outdated execution cohort fails preflight.
In this workspace, the built framework CLI can be selected explicitly from the
Project directory with `node "$TRADEJS_FRAMEWORK_REPOSITORY_ROOT/packages/cli/dist/cli.js" research:strategy <command>`.

Create a plan from an existing `research:core` spec:

```bash
yarn exec tradejs research:strategy init --coreSpec data/research/specs/core.json --out data/research/specs/workflow.json
yarn exec tradejs research:strategy run --spec data/research/specs/workflow.json
yarn exec tradejs research:strategy status --spec data/research/specs/workflow.json
yarn exec tradejs research:strategy verify --spec data/research/specs/workflow.json
```

Alternatively, `init` can read one-cell backtest configs through `--strategy`,
`--config` and optional comma-separated `--candidates`. Also supply
`--researchId`, `--claim`, `--mechanism`, `--symbolsFile`, `--start`, `--end`
and `--out`. It freezes their resolved values instead of relying on mutable
Redis names. A single control core is sufficient to research its own filter.
Source-code alternatives must first be frozen in their owning research
worktree. This command searches bounded filter rules; it does not invent or
apply source edits.

With `testSince: 0`, the workflow freezes the outer 60/40 boundary from the
baseline timestamp groups before searching filters. An explicit `testSince`
sets a common calendar boundary for cross-export comparisons.

The plan records the common calendar test boundary, exposure of the historical
data, independent-event requirements, execution costs, resource budget and
portfolio limits. Defaults classify already studied history as retrospective.
Changing a completed plan requires a new research ID. Reusing an ID with
changed source, runtime or evidence fails verification.

The output is `data/research/strategy/<researchId>/report.html`. It includes
ALL/LONG/SHORT metrics, realized equity, indicator ranges, decision-time charts
and separately revealed outcomes. Missing context, zero trades and failed
native commands remain visible. Every core is executed on DEV with its existing gate and its frozen discovered
gate. Direction selection uses those existing mature DEV trades without three
additional backtests. It freezes supported sides and the primary candidate
before TEST; the original control and that primary receive native confirmation.
Disabling a losing side is a valid research result. A directional version of
the original control remains available during DEV selection. Revalidation
preserves the frozen directions, without selecting again on the new period.
The standalone report includes income and drawdown comparison charts, per-side
DEV decisions, full-history direction curves and separately revealed outcomes.
Only rendered charts are downsampled, preserving local extrema; JSON authority
retains exact values.
Only a DEV-selected candidate can pass TEST;
the workflow never substitutes a different winner after opening TEST.
If the portfolio limit changes the admitted trades, its projection remains
diagnostic and confirmation is blocked pending joint execution.

To evaluate the same frozen rule on a new period:

```bash
yarn exec tradejs research:strategy revalidate --spec data/research/specs/workflow.json --researchId new-period --start 2026-11-01T00:00:00Z --end 2026-12-01T00:00:00Z --out data/research/specs/new-period.json
yarn exec tradejs research:strategy run --spec data/research/specs/new-period.json
```

The new period does not retrain filters. When a core has a recorded/local `JEV` configuration, DEV automatically fits
paired filters with and without Jev features under the shared search budget.
The no-Jev arm removes `JEV` from its runtime config and cannot reference Jev
scores. Before TEST, one same-core pair and its common direction mask are frozen.
Both arms receive native TEST backtests alongside the unchanged control and
selected primary, with identical execution assumptions. TEST cannot swap the
DEV winner. Revalidation keeps the exact pair, directions and rules.
The HTML and `jevComparison` result show PnL/drawdown deltas, ALL/LONG/SHORT,
Jev coverage and a calendar-block interval of daily PnL differences. Sparse or
missing scores remain inconclusive; retrospective data remain retrospective.
Historical teacher-request costs are not deducted from trading PnL. No paid
inference requests or automatic model training are performed. With no `JEV`
configuration the report explicitly marks the comparison as not configured.
Frozen local Jev model bytes and checksums are retained with the source archive.
Local model training and validation must end before TEST; missing or overlapping
boundaries stop preflight. After the final records are verified, the existing TradeJS retention mechanism
removes owned temporary trade datasets, exports and trace streams. It preserves
checksummed conditions, gates, metrics, charts, source archives and deletion
receipts. Open consumers protect their files and leave cleanup pending; running
the same command retries cleanup without repeating research. New trade-level
analyses require a frozen rerun.

Summary reports:

- `yarn signals:summary` builds a Telegram digest for the last 24 hours
- production cron sends the daily report every day at `21:00` in `Europe/Moscow` timezone
- production cron publishes immutable runtime evidence every day at `21:05` in `Europe/Moscow` timezone
- production host cron replays immutable runtime evidence every day at `21:20` in `Europe/Moscow` timezone and sends the verified runtime parity summary from the sealed replay bundle; `runtime-parity` remains a manual diagnostic command
- production cron sends the weekly report on Sundays at `22:10` in `Europe/Moscow` timezone using `--hours 168`
- production cron runs nightly research every day at `00:00` in `Europe/Moscow` timezone:

```cron
CRON_TZ=Europe/Moscow
0 0 * * * cd /Users/aleksnick/dev/tradejs/tradejs-project && /usr/bin/env bash -lc 'yarn research:auto -- --user root --connector bybit --timeframe 15 --days 45 --recent 1000'
```

- `yarn research:auto` picks the strategy with the oldest missing/stale research run, snapshots the current strategy config into backtest config `<Strategy>:research`, runs `clean-tests -> clean-dir --dir ai/export -> backtest --ai -> ai-export -> ai-train --localOnly`, stores the structured run in Redis, always sends a Telegram report, and then directly invokes `yarn agent-run`
- `yarn agent-run` requires `AI_API_ENDPOINT` to point to OpenRouter and uses `openai/gpt-5.4` with `reasoning.effort=medium`
- the agent checks out the owning source repository under the project's ignored
  `data/cache/research-agent-checkouts/`, creates a separate review branch under
  `codex/research/*`, validates with that repository's `yarn checks`, pushes the
  branch, and sends a dedicated Telegram report
- in production the nightly research job runs inside the separate `agent` container, not the main `app` container
- hosted deploy wiring for the production `agent` container now lives in the separate `TradeJS-Deploy` repository, not in this monorepo quickstart
- required runtime user settings in Redis for `root`:
  - `AI_API_ENDPOINT=https://openrouter.ai/api/v1`
  - `AI_API_KEY=<OpenRouter key>`
  - `TG_BOT_TOKEN`
  - `TG_CHAT_ID`
- summary includes per-strategy signal counts by status, plus per-strategy trade counts, active/closed status, and current/closed PnL
- runtime trade linking uses generated `orderId`; for Bybit it is passed through as `orderLinkId`

Useful manual checks:

```bash
yarn signals -- --notify --user root --deployment <deployment-id>
yarn signals:daemon -- --notify --makeOrders --user root --deployment <deployment-id>
yarn signals:summary -- --user root --connector bybit --printOnly
yarn runtime-parity -- --user root --connector bybit --days 3 --details
```

Runtime feedback artifacts:

- the runtime server publishes the latest complete `21:00 MSK -> 21:00 MSK` window into an immutable bundle under `incoming/` and atomically moves it to `ready/`
- each ready bundle contains `runtime-evidence.json`, `manifest.json`, and `.complete`; consumers verify the payload size and SHA-256 before processing
- closed trades are indexed by their exit day, so a trade opened on an earlier day still appears in the artifact for the day it closes
- the runtime payload has one current contract: deployment snapshot schema v2 and runtime lineage schema v3; every runtime row must match the embedded deployment, account, strategy revision, package boundary, and risk scale
- `strategyConfigs` and lineage-less `evaluationStatsBuckets` are not part of immutable runtime evidence; publisher, sync, replay, and scorecard reject records outside the current contract instead of adapting or attributing aggregate debug telemetry

```bash
RUNTIME_EVIDENCE_PUBLISH_DIR=/app/data/runtime-evidence \
RUNTIME_EVIDENCE_DEPLOYMENT_ID=production \
yarn runtime:evidence:publish -- --user root
```

The local checkout can use the existing SSH account while the dedicated
read-only evidence account is not configured yet:

```bash
RUNTIME_EVIDENCE_RSYNC_SOURCE='inv:/root/data/runtime-evidence/ready/production/' \
RUNTIME_EVIDENCE_DEPLOYMENT_ID=production \
yarn runtime:evidence:sync
```

The sync command never deletes remote artifacts. It downloads into
`data/runtime-evidence/inbox`, verifies completed bundles, moves them to
`data/runtime-evidence/artifacts`, and reports every artifact without a local
processing receipt. A bundle is admitted only after its current deployment and
lineage contract is validated. After replay and calibration, build the daily
scorecard and write the receipt only on successful completion:

```bash
yarn replay -- \
  --user root \
  --connector bybit \
  --cacheOnly \
  --startTime <window.startTime> \
  --endTime <window.endTime> \
  --runtimeEvidence <bundle>/runtime-evidence.json
yarn replay:evidence -- \
  --user root \
  --runtimeEvidence <bundle>/runtime-evidence.json \
  --startTime <window.startTime> \
  --endTime <window.endTime> \
  --out output/replay-runtime-evidence.json
yarn cli:node8g execution-calibration \
  --runtimeEvidence <bundle>/runtime-evidence.json \
  --replayEvidence output/replay-runtime-evidence.json \
  --out output/execution-calibration.json
yarn runtime:scorecard -- \
  --runtimeEvidence <bundle>/runtime-evidence.json \
  --replayEvidence output/replay-runtime-evidence.json \
  --calibration output/execution-calibration.json \
  --historyDir data/runtime-evidence/artifacts/production \
  --markProcessed
```

Runtime/backtest parity:

- `yarn runtime-parity` replays recent history with the exact Git-owned Project
  strategy declaration in `BACKTEST` mode and compares backtest entries against
  saved runtime trade records. Production does not merge Redis strategy configs
  or per-symbol `results` patches.
- matching is done by `strategy + symbol + direction + timestamp` with configurable tolerance in bars; entry price is reported as drift only, not used as the primary match key.
- if a strategy enables AI/ML gates, the command warns that standard `BACKTEST` replay covers core execution parity, not live gating parity.

## 8. Data Maintenance

Refresh history:

```bash
yarn update-history -- --user root --config TrendLine:base --connector bybit --timeframe 15
yarn backtest -- --user root --config TrendLine:prod --days 3 --connector bybit
```

Continuity check/repair:

```bash
yarn continuity --user root --timeframe 15 --provider bybit
```

## 9. ML / AI (Optional)

ML dataset flow:

```bash
yarn ml-export
yarn ml-train:latest
```

Select the strategy and model explicitly:

```bash
yarn ml-train:latest -- --strategy TrendLine --model xgboost
```

AI offline replay flow:

```bash
yarn backtest --ai
yarn ai-export
yarn ai-train -n 50 --minQuality 4
```

`yarn ai-train` replays saved prompts from the merged dataset, evaluates the latest trades from the end, and treats `-n 0` as "check all rows".

## 10. Sandbox Plugin Mode (Framework Check)

`examples/sandbox` contains a full deterministic app-style e2e flow with:

- local `tradejs.config.ts`
- custom strategy, indicator and connector plugins
- seeded user/config and stable backtest + signals snapshot assertions

```bash
yarn sandbox:install
yarn sandbox:infra-up
yarn sandbox:e2e
yarn sandbox:infra-down
```

`yarn sandbox:install` installs `examples/sandbox` deterministically from its
committed lockfile.

Beta validation updates the sandbox's direct `@tradejs/*` versions and lockfile,
then runs this e2e flow against the exact registry prerelease before it may
receive the npm `beta` tag. Stable packages are promoted only by the weekly
automation.

Use `yarn sandbox:refresh` only when you intentionally want to update the
published `@tradejs/*` versions used by the sandbox.

## Import Rule For Plugins

- Use `@tradejs/core/config` for plugin registration.
- Use public `@tradejs/core/*` subpaths for browser-safe helpers.
- Use public `@tradejs/node/*` subpaths for Node runtime wiring.
- Use `@tradejs/types` for shared contracts.
- Avoid non-public deep imports like `@tradejs/core/src/*` or `@tradejs/node/src/*`.

## 11. Stop Infrastructure

```bash
yarn infra-down
```

## Troubleshooting

### Release smoke check

The beta workflow first publishes an exact prerelease under the temporary
`beta-candidate` tag, then runs the browser quickstart, standalone sandbox, and
the production-like `TradeJS-Project` image against packages downloaded from
npm. The Project smoke starts isolated Redis and Timescale containers, provisions
two immutable DoubleTap releases, verifies the minimal deployment reference and
absence of the legacy mutable config key, and probes both app and market-ws
health. Only then does the candidate receive the `beta` tag.

### `ECONNREFUSED` for `5432` or `6379`

```bash
yarn infra-up
yarn doctor
```

### Type/Test checks after core changes

```bash
yarn build:ci
yarn typecheck
yarn unit
```

### Strategy API contract reference

See root strategy contract doc:

- `STRATEGY_API.md`

### Исторический состав рынка Bybit и покрытие

Запускайте команды из TradeJS-Project с версией CLI, которая содержит
`bybit:market-snapshot` и `bybit:market-coverage`. Команды используют
`PROJECT_CWD` или текущий каталог.

```bash
yarn exec tradejs bybit:market-snapshot
yarn exec tradejs bybit:market-snapshot --usage
```

Project cron запускает сбор в 00:10 UTC (03:10 по Москве). На сервере
архив лежит в `/app/data/market-universe/bybit/` на постоянном томе
`./data`. Включите этот каталог в перенос и резервное копирование данных.
Файл `YYYY-MM-DD.json.gz` содержит полное наблюдение за сутки. Время
начала и завершения сбора записано в миллисекундах Unix UTC. Повторный
запуск сохраняет первый полный снимок суток. Ошибка страницы или резкое
сокращение списка, когда исчезли от 10 контрактов и от 10% предыдущего
состава, останавливает публикацию. Проверяйте ошибки в журнале контейнера
`app`.

Архив добавляет до 128 КиБ полезных данных в сутки и до 46 МиБ за високосный
год. Сбор останавливается около 256 МиБ выделенного места или при остатке на
томе около 1 ГиБ. История сохраняется. `--usage` показывает фактическое
место на томе и оценку годового прироста по накопленным файлам. Проверка
покрытия читает Timescale и историю фандинга Bybit. Она выводит отчёт в
стандартный вывод или один явно указанный файл `--out`.

```bash
yarn exec tradejs bybit:market-coverage \
  --strategy TrendShift --deployment production --intervals 15 \
  --start 2026-12-10 --end 2026-12-17 --out output/bybit-coverage.json
```

Окно задаётся в UTC и включает начало. Конец исключён. Укажите в
`--intervals` все интервалы свечей, необходимые кандидату и baseline.
Команда добавит интервал из выбранного деплоя и учтёт ограничения деплоя и
стратегии по тикерам. По умолчанию прогрев такой же, как в бэктесте, 60 суток.
Если стратегия требует другой прогрев, задайте `--warmupDays` по самой
длинной потребности из сравниваемых вариантов. До первого снимка
состав помечен как невосстановленный. Между снимками действует последнее
успешное наблюдение, максимум 36 часов. Время наблюдения и контрольная
сумма каждого использованного файла входят в отчёт.

В `symbols[].eligible` перечислены пригодные интервалы для каждого тикера.
`symbols[].exclusions` и `referenceExclusions` содержат даты и причины
исключений. `commonTickers` содержит тикеры с хотя бы одним пригодным
интервалом, `fullWindowTickers` покрывает всё запрошенное окно. Пропуски
свечей прерывают прогрев. Фандинг сверяется с расписанием, известным из
соответствующего снимка, и с фактическими начислениями Bybit.

Передайте один файл в `backtest --marketCoverage output/bybit-coverage.json`
для кандидата и baseline и в `replay --marketCoverage output/bybit-coverage.json`
для стратегии из указанного в отчёте деплоя. Задайте одинаковые
`--startTime` и `--endTime` в миллисекундах UTC на границах свечей.
Выборка состоит из тикеров, прошедших проверку на всём выбранном окне.
Для инструмента, который прошёл прогрев позже или исчез из состава, используйте
отдельный общий срез из `symbols[].eligible`. Отчёт проверяет наличие
данных фандинга. Учёт фандинга в результате определяется настройками
исполнения каждого прогона.
