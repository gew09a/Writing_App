'use strict';
// Reading an Obsidian vault: finding notes, reading front matter, and
// reading/writing the document being worked on.
const fs = require('fs');
const path = require('path');

const MAX_NOTES = 5000;
const MAX_DIRS = 20000;
const scans = new Map(); // vault root -> { at, notes }
const cache = new Map(); // absolute path -> { mtimeMs, size, meta, body }
const eolByFile = new Map(); // absolute path -> '\r\n' when the file used Windows line endings
const backedUp = new Set(); // files already backed up since the app started

function unquote(s) {
  s = s.trim();
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) return s.slice(1, -1);
  return s;
}

function parseValue(v) {
  if (v.startsWith('[') && v.endsWith(']')) {
    // Split on commas, but not the ones inside quotes ("Venn, Mara").
    const items = v.slice(1, -1).match(/"[^"]*"|'[^']*'|[^,]+/g) || [];
    return items.map(unquote).filter((x) => x !== '');
  }
  return unquote(v);
}

function parseFrontmatter(text) {
  const meta = { keys: [], lore: null };
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const m = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta, body: text };
  const data = {};
  let cur = null;
  for (const line of (m[1] || '').split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      cur = kv[1].toLowerCase();
      const v = kv[2].trim();
      data[cur] = v === '' ? [] : parseValue(v);
      continue;
    }
    const li = /^\s*-\s+(.*)$/.exec(line);
    if (li && cur) {
      if (!Array.isArray(data[cur])) data[cur] = [data[cur]];
      data[cur].push(unquote(li[1]));
    }
  }
  const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]).map((x) => String(x).trim()).filter(Boolean);
  meta.keys = [...list(data.aliases), ...list(data.alias), ...list(data.keys), ...list(data.keywords), ...list(data.triggers)];
  const lore = typeof data.lore === 'string' ? data.lore.toLowerCase() : null;
  if (['always', 'keyword', 'off'].includes(lore)) meta.lore = lore;
  return { meta, body: text.slice(m[0].length) };
}

// Turn Obsidian-only syntax into plain text so the model isn't fed link markup.
function cleanBody(body) {
  return body
    .replace(/%%[\s\S]*?%%/g, '')
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2')
    .replace(/\[\[([^\]#|]*)(?:#[^\]]*)?\]\]/g, '$1')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function toRel(vaultPath, abs) {
  return path.relative(vaultPath, abs).split(path.sep).join('/');
}

function resolveInVault(vaultPath, rel) {
  if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0')) throw httpError(400, 'No file was named.');
  const root = path.resolve(vaultPath);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw httpError(400, 'That file is outside the vault folder.');
  if (path.extname(abs).toLowerCase() !== '.md') throw httpError(400, 'Only .md files can be opened.');
  return abs;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function walk(dir, out, depth, seen) {
  // The folder cap stops a mistaken path (a whole drive, say) from being crawled for minutes.
  if (depth > 12 || out.length >= MAX_NOTES || seen.dirs++ > MAX_DIRS) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out, depth + 1, seen);
    else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) out.push(full);
    if (out.length >= MAX_NOTES) return;
  }
}

function loadNote(abs) {
  let st;
  try { st = fs.statSync(abs); } catch (e) { return null; }
  const hit = cache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  let text = '';
  try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { return null; }
  const { meta, body } = parseFrontmatter(text);
  const entry = { mtimeMs: st.mtimeMs, size: st.size, meta, body: cleanBody(body) };
  cache.set(abs, entry);
  return entry;
}

// Every note in the vault, with what's needed to use it as lore.
function scan(vaultPath, { fresh } = {}) {
  const root = path.resolve(vaultPath);
  // Typing triggers a lot of lookups; reuse a listing that is a second or two old.
  const cached = scans.get(root);
  if (!fresh && cached && Date.now() - cached.at < 2000) return cached.notes;
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw httpError(400, `The vault folder can't be found: ${vaultPath}. If it is on an external or network drive, check that it is connected.`);
  const files = [];
  walk(root, files, 0, { dirs: 0 });
  const notes = [];
  for (const abs of files) {
    const n = loadNote(abs);
    if (!n) continue;
    const rel = toRel(root, abs);
    const title = path.basename(abs).replace(/\.md$/i, '');
    notes.push({ rel, title, keys: [title, ...n.meta.keys], fmLore: n.meta.lore, body: n.body, mtimeMs: n.mtimeMs });
  }
  scans.set(root, { at: Date.now(), notes });
  return notes;
}

function readDoc(vaultPath, rel) {
  const abs = resolveInVault(vaultPath, rel);
  if (!fs.existsSync(abs)) throw httpError(404, `That file no longer exists: ${rel}`);
  let content = fs.readFileSync(abs, 'utf8');
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  if (content.includes('\r\n')) { eolByFile.set(abs, '\r\n'); content = content.replace(/\r\n/g, '\n'); } else eolByFile.delete(abs);
  return { content, mtimeMs: fs.statSync(abs).mtimeMs };
}

function statDoc(vaultPath, rel) {
  const abs = resolveInVault(vaultPath, rel);
  try { return { mtimeMs: fs.statSync(abs).mtimeMs }; } catch (e) { return { mtimeMs: null }; }
}

function backup(abs, backupDir) {
  if (backedUp.has(abs) || !fs.existsSync(abs)) return;
  backedUp.add(abs);
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    const base = path.basename(abs, '.md').replace(/[^\p{L}\p{N} ._-]/gu, '_');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(abs, path.join(backupDir, `${base}.${stamp}.md`));
    const mine = fs.readdirSync(backupDir).filter((f) => f.startsWith(base + '.')).sort();
    for (const old of mine.slice(0, Math.max(0, mine.length - 20))) fs.rmSync(path.join(backupDir, old), { force: true });
  } catch (e) { /* a failed backup must not block saving */ }
}

function writeDoc(vaultPath, rel, content, { baseMtimeMs, force, backupDir } = {}) {
  const abs = resolveInVault(vaultPath, rel);
  if (fs.existsSync(abs)) {
    const now = fs.statSync(abs).mtimeMs;
    if (!force && typeof baseMtimeMs === 'number' && Math.abs(now - baseMtimeMs) > 2) {
      const e = httpError(409, 'The file was changed outside the app.');
      e.mtimeMs = now;
      throw e;
    }
    if (backupDir) backup(abs, backupDir);
  } else {
    if (!force && typeof baseMtimeMs === 'number') {
      const e = httpError(409, 'The file has been moved, renamed or deleted outside the app.');
      e.gone = true;
      throw e;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
  }
  scans.clear();
  const eol = eolByFile.get(abs);
  fs.writeFileSync(abs, eol ? content.replace(/\n/g, eol) : content, 'utf8');
  return { mtimeMs: fs.statSync(abs).mtimeMs };
}

function createDoc(vaultPath, rel) {
  rel = String(rel || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel) throw httpError(400, 'Give the new document a name.');
  if (/[<>:"|?*\x00-\x1f]/.test(rel)) throw httpError(400, 'A file name can\'t contain any of these: < > : " | ? *');
  if (rel.split('/').some((part) => !part.trim() || /[. ]$/.test(part.replace(/\.md$/i, '')) || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(part.replace(/\.md$/i, '')))) {
    throw httpError(400, 'That name won\'t work as a file name on Windows. Try a different one.');
  }
  if (!/\.md$/i.test(rel)) rel += '.md';
  const abs = resolveInVault(vaultPath, rel);
  if (fs.existsSync(abs)) throw httpError(409, `A file with that name already exists: ${rel}`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, '', 'utf8');
  scans.clear();
  return { path: toRel(path.resolve(vaultPath), abs), mtimeMs: fs.statSync(abs).mtimeMs };
}

module.exports = { parseFrontmatter, cleanBody, scan, readDoc, statDoc, writeDoc, createDoc, resolveInVault, httpError };
