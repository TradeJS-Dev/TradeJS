import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  PROJECT_SKILL_NAMES,
} = require('../../packages/create-tradejs/src/skillBundle.ts');

const framework = path.resolve(import.meta.dirname, '../..');
const budget = 32 * 1024;

export function checkGuide(
  markdown,
  heading,
  expectedSkills = PROJECT_SKILL_NAMES,
) {
  const issues = [];
  if (Buffer.byteLength(markdown) > budget) {
    issues.push('startup instructions exceed the default 32 KiB Codex budget');
  }
  const lines = markdown.split(/\r?\n/);
  const section = lines.indexOf('## ' + heading);
  if (section < 0) return [...issues, 'missing section: ' + heading];

  const seen = new Set();
  for (const line of lines.slice(section + 1)) {
    if (/^#{1,2} /.test(line)) break;
    if (!line.startsWith('|')) continue;
    const cell = line.split('|')[1];
    for (const [, name] of cell.matchAll(/`\$([a-z0-9-]+)`/g)) {
      if (seen.has(name)) issues.push('duplicate skill: ' + name);
      seen.add(name);
    }
  }
  for (const name of expectedSkills) {
    if (!seen.has(name)) issues.push('missing skill: ' + name);
  }
  for (const name of seen) {
    if (!expectedSkills.includes(name)) issues.push('unknown skill: ' + name);
  }
  return issues;
}

if (import.meta.main) {
  const guides = [
    [path.join(framework, 'AGENTS.md'), 'TradeJS workflow skills'],
  ];
  const workspace = path.dirname(framework);
  const workspaceGuide = process.argv[2] ?? path.join(workspace, 'AGENTS.md');
  if (
    process.argv[2] ||
    (path.basename(framework) === 'investing' &&
      existsSync(path.join(workspace, 'tradejs-project')))
  ) {
    guides.push([workspaceGuide, 'Local Skills']);
  }
  for (const [file, section] of guides) {
    const issues = checkGuide(readFileSync(file, 'utf8'), section);
    if (issues.length) {
      console.error(file + '\n' + issues.join('\n'));
      process.exitCode = 1;
    } else {
      console.log(file + ' — ' + PROJECT_SKILL_NAMES.length + ' skills');
    }
  }
}
