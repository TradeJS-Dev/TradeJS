import assert from 'node:assert/strict';
import test from 'node:test';
import { checkGuide } from './check-guides.mjs';

const table = '## Local Skills\n| Skill | Use when |\n| --- | --- |\n';
const skills = ['strategy-forward-status', 'strategy-forward-start'];

test('two skills may share a table row', () => {
  const row =
    '| `$strategy-forward-status` / `$strategy-forward-start` | Forward tests |';
  assert.deepEqual(checkGuide(table + row, 'Local Skills', skills), []);
});

test('prose and neighboring tables do not hide missing, duplicate or stale routes', () => {
  const rows = [
    '| `$strategy-forward-status` | See `$strategy-forward-start` for rollouts |',
    '| `$strategy-forward-status` | Duplicated by mistake |',
    '| `$retired` | Retired |',
    '## Other',
    '| `$strategy-forward-start` | Another table |',
  ];
  assert.deepEqual(
    checkGuide(table + rows.join('\n'), 'Local Skills', skills),
    [
      'duplicate skill: strategy-forward-status',
      'missing skill: strategy-forward-start',
      'unknown skill: retired',
    ],
  );
});

test('startup budget counts UTF-8 bytes', () => {
  assert.deepEqual(checkGuide(table + 'я'.repeat(16_384), 'Local Skills', []), [
    'startup instructions exceed the default 32 KiB Codex budget',
  ]);
});
