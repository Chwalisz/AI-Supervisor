// Validates the skill and builds upload archives into dist/.
//   dist/ai-supervisor-chatgpt.zip     one top-level folder (ai-supervisor/) holding SKILL.md
//   dist/ai-supervisor-perplexity.zip  SKILL.md at the archive root
// Symlinks are never followed: the canonical skill folder is read directly.
import { readdirSync, lstatSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, crc32 } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SKILL_DIR = join(root, 'skills', 'ai-supervisor');
const MAX_FILES = 100;
const MAX_BYTES = 10 * 1024 * 1024;

export function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) throw new Error('SKILL.md has no frontmatter');
  const out = {};
  for (const line of m[1].split('\n')) {
    const k = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (k) out[k[1]] = k[2];
  }
  return out;
}

export function listFiles(dir, base = '') {
  const files = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = lstatSync(full);
    const rel = base ? base + '/' + name : name;
    if (st.isSymbolicLink()) throw new Error('symlink inside skill: ' + rel);
    if (st.isDirectory()) files.push(...listFiles(full, rel));
    else if (st.isFile()) files.push(rel);
  }
  return files;
}

export function validateSkill(dir = SKILL_DIR) {
  const files = listFiles(dir);
  if (!files.includes('SKILL.md')) throw new Error('SKILL.md missing');
  if (files.filter((f) => f.toLowerCase().endsWith('skill.md')).length !== 1) throw new Error('exactly one SKILL.md expected');
  const text = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const fm = parseFrontmatter(text);
  const folder = dir.split('/').pop();
  if (fm.name !== folder) throw new Error('name "' + fm.name + '" must equal folder "' + folder + '"');
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(fm.name) || fm.name.length > 64) throw new Error('invalid skill name');
  if (!fm.description || fm.description.length > 1024) throw new Error('description missing or longer than 1024');
  if (text.split('\n').length >= 500) throw new Error('SKILL.md must stay under 500 lines');
  let total = 0;
  for (const f of files) total += lstatSync(join(dir, f)).size;
  if (files.length > MAX_FILES || total > MAX_BYTES) throw new Error('too many files or too large');
  return { files, total, name: fm.name, descriptionLength: fm.description.length };
}

function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  const date = 0x5a21; // fixed 2025-01-01 for reproducible archives
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0, 10); head.writeUInt16LE(date, 12); head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(comp.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(nameBuf.length, 26);
    parts.push(head, nameBuf, comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x031e, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt16LE(0, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20);
    c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nameBuf.length, 28); c.writeUInt32LE((0o100644 << 16) >>> 0, 38); c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += head.length + nameBuf.length + comp.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

export function buildArchives(outDir = join(root, 'dist')) {
  const info = validateSkill();
  mkdirSync(outDir, { recursive: true });
  const read = (f) => readFileSync(join(SKILL_DIR, f));
  const chatgpt = zip(info.files.map((f) => [info.name + '/' + f, read(f)]));
  const perplexity = zip(info.files.map((f) => [f, read(f)]));
  writeFileSync(join(outDir, 'ai-supervisor-chatgpt.zip'), chatgpt);
  writeFileSync(join(outDir, 'ai-supervisor-perplexity.zip'), perplexity);
  return info;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const info = buildArchives();
  console.log('ok: ' + info.files.length + ' files, ' + info.total + ' bytes, description ' + info.descriptionLength + ' chars');
  console.log('wrote dist/ai-supervisor-chatgpt.zip and dist/ai-supervisor-perplexity.zip');
}
