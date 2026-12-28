// Version helpers: read all version locations, bump them together, print release notes.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const P = (f) => resolve(root, f);
const SEMVER = /^\d+\.\d+\.\d+$/;

export function readVersions() {
  const skill = readFileSync(P('skills/ai-supervisor/SKILL.md'), 'utf8');
  const log = readFileSync(P('CHANGELOG.md'), 'utf8');
  return {
    package: JSON.parse(readFileSync(P('package.json'), 'utf8')).version,
    plugin: JSON.parse(readFileSync(P('.claude-plugin/plugin.json'), 'utf8')).version,
    marketplace: JSON.parse(readFileSync(P('.claude-plugin/marketplace.json'), 'utf8')).plugins[0].version,
    skill: (/^  version: "([^"]+)"$/m.exec(skill) || [])[1],
    changelog: (/^## \[(\d+\.\d+\.\d+)\]/m.exec(log) || [])[1],
  };
}

export function releaseNotes(version) {
  const log = readFileSync(P('CHANGELOG.md'), 'utf8');
  const start = log.indexOf('## [' + version + ']');
  if (start < 0) throw new Error('no changelog entry for ' + version);
  const next = log.indexOf('\n## [', start + 1);
  return log.slice(start, next < 0 ? undefined : next).trim() + '\n';
}

function bump(v) {
  if (!SEMVER.test(v)) throw new Error('version must look like 1.2.3');
  for (const f of ['package.json', '.claude-plugin/plugin.json']) {
    const j = JSON.parse(readFileSync(P(f), 'utf8')); j.version = v; writeFileSync(P(f), JSON.stringify(j, null, 2) + '\n');
  }
  const m = JSON.parse(readFileSync(P('.claude-plugin/marketplace.json'), 'utf8')); m.plugins[0].version = v;
  writeFileSync(P('.claude-plugin/marketplace.json'), JSON.stringify(m, null, 2) + '\n');
  const sp = P('skills/ai-supervisor/SKILL.md');
  writeFileSync(sp, readFileSync(sp, 'utf8').replace(/^  version: "[^"]+"$/m, '  version: "' + v + '"'));
  console.log('bumped to ' + v + '; now add a "## [' + v + '] - date" entry to CHANGELOG.md');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'bump') bump(arg);
  else if (cmd === 'notes') process.stdout.write(releaseNotes(arg));
  else if (cmd === 'check') { const v = readVersions(); console.log(v); if (new Set(Object.values(v)).size !== 1) process.exit(1); }
  else { console.error('usage: version.mjs bump X.Y.Z | notes X.Y.Z | check'); process.exit(2); }
}
