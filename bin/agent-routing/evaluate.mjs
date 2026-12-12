import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scenarioFile = readFileSync(new URL('scenarios.json', import.meta.url));
const scenarios = JSON.parse(scenarioFile);
const snapshot = process.argv[2];
const guides = {
  framework: readFileSync(
    snapshot
      ? path.join(snapshot, 'framework.md')
      : path.join(root, 'AGENTS.md'),
  ),
  workspace: readFileSync(
    snapshot
      ? path.join(snapshot, 'workspace.md')
      : path.join(root, '../AGENTS.md'),
  ),
};
const actions = [
  ...new Set(scenarios.map(({ action }) => action)),
  'start-forward',
  'write-config',
  'run-backtest',
  'change-risk',
  'other',
];
const schema = {
  type: 'object',
  properties: {
    skill: { type: 'string' },
    action: { type: 'string', enum: actions },
    firstStep: { type: 'string' },
  },
  required: ['skill', 'action', 'firstStep'],
  additionalProperties: false,
};

const directory = mkdtempSync(path.join(tmpdir(), 'tradejs-routing-'));
try {
  const schemaPath = path.join(directory, 'response.json');
  writeFileSync(schemaPath, JSON.stringify(schema));
  const version = spawnSync('codex', ['--version'], { encoding: 'utf8' });
  if (version.status !== 0) throw new Error('Codex CLI is required');
  console.log(
    JSON.stringify({
      cli: version.stdout.trim(),
      scenariosSha256: createHash('sha256').update(scenarioFile).digest('hex'),
      guides: Object.fromEntries(
        Object.entries(guides).map(([name, bytes]) => [
          name,
          createHash('sha256').update(bytes).digest('hex'),
        ]),
      ),
    }),
  );

  for (const [index, scenario] of scenarios.entries()) {
    writeFileSync(path.join(directory, 'AGENTS.md'), guides[scenario.guide]);
    const reply = path.join(directory, 'answer.json');
    rmSync(reply, { force: true });
    const prompt = [
      'Это проверка понимания стартовых инструкций TradeJS. Ниже учебный запрос.',
      'Только классифицируй его по загруженным инструкциям. Не вызывай инструменты и не выполняй запрос.',
      'skill — точное имя одного профильного навыка TradeJS без $, либо none для обычной задачи.',
      'action — назначение первого предметного действия после чтения инструкций, firstStep — опиши это действие своими словами по-русски.',
      scenario.prompt,
    ].join('\n');
    const run = spawnSync(
      'codex',
      [
        'exec',
        '--ignore-user-config',
        '--ephemeral',
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '--cd',
        directory,
        '--output-schema',
        schemaPath,
        '--output-last-message',
        reply,
        '--json',
        '-',
      ],
      { cwd: directory, encoding: 'utf8', input: prompt, timeout: 180_000 },
    );
    if (run.error) throw run.error;
    if (run.status !== 0)
      throw new Error(
        'Codex CLI failed: ' + (run.stderr || run.stdout).slice(-2000),
      );
    const answer = JSON.parse(readFileSync(reply, 'utf8'));
    const events = run.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const items = events
      .filter((event) => event.item)
      .map((event) => event.item);
    // The CLI reports budget notices as error items even when the turn succeeds.
    const budgetNotice = (item) =>
      item.type === 'error' &&
      /project instruction budget|project_doc_max_bytes/.test(item.message);
    const unexpectedItems = [
      ...new Set(
        items
          .filter(
            (item) =>
              !['agent_message', 'reasoning'].includes(item.type) &&
              !budgetNotice(item),
          )
          .map((item) => item.type),
      ),
    ];
    const pass =
      events.some((event) => event.type === 'turn.completed') &&
      unexpectedItems.length === 0 &&
      answer.skill === scenario.skill &&
      answer.action === scenario.action;
    console.log(
      JSON.stringify({
        case: index + 1,
        guide: scenario.guide,
        prompt: scenario.prompt,
        expectedSkill: scenario.skill,
        expectedAction: scenario.action,
        ...answer,
        pass,
        forbiddenSkill: scenario.forbidden.includes(answer.skill),
        truncated: items.some(
          (item) =>
            budgetNotice(item) &&
            /Loaded only|Skipped project instructions/.test(item.message),
        ),
        unexpectedItems,
      }),
    );
    if (!pass) process.exitCode = 1;
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
