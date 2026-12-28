import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, lstatSync, realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSkill, buildArchives, SKILL_DIR } from '../scripts/package-skill.mjs';
import { mkdtempSync, readFileSync as rf } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const json = (p) => JSON.parse(readFileSync(resolve(root, p), 'utf8'));

test('skill is valid and named like its folder', () => {
  const i = validateSkill();
  assert.equal(i.name, 'ai-supervisor');
  assert.ok(i.descriptionLength <= 1024);
});

test('claude plugin and marketplace manifests agree', () => {
  const plugin = json('.claude-plugin/plugin.json');
  const mp = json('.claude-plugin/marketplace.json');
  assert.equal(plugin.name, 'ai-supervisor');
  assert.equal(mp.plugins[0].name, plugin.name);
  assert.equal(mp.plugins[0].version, plugin.version);
  assert.ok(existsSync(resolve(root, 'skills', plugin.name, 'SKILL.md')));
  assert.equal(json('package.json').version, plugin.version);
});

test('agent-skills entry points are symlinks to the canonical folder', () => {
  for (const p of ['.agents/skills/ai-supervisor', '.claude/skills/ai-supervisor']) {
    assert.ok(lstatSync(resolve(root, p)).isSymbolicLink(), p);
    assert.equal(realpathSync(resolve(root, p)), realpathSync(SKILL_DIR));
  }
});

test('repository description is at most 350 characters', () => {
  const d = readFileSync(resolve(root, '.github/repo-description.txt'), 'utf8').trim();
  assert.ok(d.length > 100 && d.length <= 350, 'length ' + d.length);
});

test('both READMEs exist and cross-link', () => {
  assert.match(readFileSync(resolve(root, 'README.md'), 'utf8'), /README\.pl\.md/);
  assert.match(readFileSync(resolve(root, 'README.pl.md'), 'utf8'), /README\.md/);
});

test('android app is not part of the public repo', () => {
  assert.equal(existsSync(resolve(root, 'android')), false);
  assert.equal(existsSync(resolve(root, '.github/workflows/android.yml')), false);
});

test('upload archives have the layout ChatGPT and Perplexity expect', () => {
  const out = mkdtempSync(join(tmpdir(), 'aisup-'));
  buildArchives(out);
  const names = (f) => {
    const b = rf(join(out, f));
    const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const n = b.readUInt16LE(end + 10);
    let off = b.readUInt32LE(end + 16);
    const res = [];
    for (let i = 0; i < n; i++) {
      const len = b.readUInt16LE(off + 28);
      res.push(b.toString('utf8', off + 46, off + 46 + len));
      off += 46 + len + b.readUInt16LE(off + 30) + b.readUInt16LE(off + 32);
    }
    return res;
  };
  const gpt = names('ai-supervisor-chatgpt.zip');
  assert.ok(gpt.includes('ai-supervisor/SKILL.md'));
  assert.ok(gpt.every((x) => x.startsWith('ai-supervisor/')));
  const pplx = names('ai-supervisor-perplexity.zip');
  assert.ok(pplx.includes('SKILL.md'));
  assert.ok(pplx.length <= 100);
});

import { readVersions, releaseNotes } from '../scripts/version.mjs';

test('one version everywhere, matching the newest changelog entry', () => {
  const v = readVersions();
  assert.equal(new Set(Object.values(v)).size, 1, JSON.stringify(v));
  assert.match(releaseNotes(v.package), /^## \[\d+\.\d+\.\d+\]/);
});

test('licence is Apache 2.0 and declared consistently', () => {
  assert.match(readFileSync(resolve(root, 'LICENSE'), 'utf8'), /Apache License\s+Version 2\.0, January 2004/);
  assert.equal(json('package.json').license, 'Apache-2.0');
  assert.equal(json('.claude-plugin/plugin.json').license, 'Apache-2.0');
  assert.match(readFileSync(resolve(root, 'skills/ai-supervisor/SKILL.md'), 'utf8'), /^license: Apache-2\.0$/m);
  for (const f of ['README.md', 'README.pl.md']) assert.doesNotMatch(readFileSync(resolve(root, f), 'utf8'), /paid for commercial|płatne dla zastosowań/);
});

test('readme shows the SkillSpector scale image and links the tool', () => {
  for (const f of ['README.md', 'README.pl.md']) {
    const t = readFileSync(resolve(root, f), 'utf8');
    assert.match(t, /docs\/skillspector-score\.svg/);
    assert.match(t, /https:\/\/github\.com\/NVIDIA\/skillspector/);
  }
  assert.ok(existsSync(resolve(root, 'docs/skillspector-score.svg')));
});
