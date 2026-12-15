'use strict';
// Updating the app from its GitHub repository, and backing up the writing first.
//
// An update replaces the app's own files (server.js, lib/, public/, ...). It never
// touches data/ (settings, projects, backups), runtime/ (the app shell) or your vaults.
//
// A copy that is a git checkout is updated by git itself (a fast-forward pull),
// so git stays in step with what is on disk and changes of your own are never
// overwritten.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const vm = require('vm');
const store = require('./store');
const { execFile } = require('child_process');
const { httpError } = require('./backends');

const APP_DIR = process.env.WRITING_APP_DIR || path.join(__dirname, '..');
const API = (process.env.WRITING_APP_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
const CODELOAD = (process.env.WRITING_APP_GITHUB_CODELOAD || 'https://codeload.github.com').replace(/\/+$/, '');
const BACKUP_ROOT = path.join(store.DATA_DIR, 'backups', 'writing');
const INSTALLED = path.join(store.DATA_DIR, 'installed.json');
const KEEP_BACKUPS = 5;
// Never written to or removed by an update, whatever a download contains.
const PROTECTED = new Set(['data', 'runtime', '.git', 'node_modules', 'claude outputs']);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function pkg() { return readJson(path.join(APP_DIR, 'package.json'), {}); }

// Accepts owner/name, a github.com address, or the "github:owner/name" form.
function parseRepo(text) {
  const m = /^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:|github:)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(String(text || '').trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

function source() {
  const cfg = store.loadConfig();
  const fromSetting = parseRepo(cfg.updateRepo);
  if (fromSetting) return Object.assign(fromSetting, { from: 'setting' });
  const p = pkg();
  const fromPackage = parseRepo(typeof p.repository === 'string' ? p.repository : p.repository && p.repository.url);
  return fromPackage ? Object.assign(fromPackage, { from: 'package' }) : null;
}

function setSource(text) {
  const cfg = store.loadConfig();
  text = String(text || '').trim();
  if (text && !parseRepo(text)) throw httpError(400, 'That doesn\'t look like a GitHub repository. Use the form owner/name, or paste its github.com address.');
  cfg.updateRepo = text;
  store.saveConfig();
}

function isGitClone() { return fs.existsSync(path.join(APP_DIR, '.git')); }
// The copy that builds are published from is started with this set, so it can never be overwritten by a download.
function isWorkingCopy() { return process.env.WRITING_APP_DEV === '1'; }

async function getJson(url) {
  let res;
  try { res = await fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'writing-app-updater' }, signal: AbortSignal.timeout(20000) }); } catch (e) {
    throw httpError(502, 'GitHub couldn\'t be reached. Check the internet connection and try again.');
  }
  if (res.status === 404) throw httpError(404, 'GitHub has no public repository at that address. Check the name, and that the repository is public.');
  if (res.status === 403 || res.status === 429) throw httpError(502, 'GitHub is limiting requests from this connection for the moment. Try again in a little while.');
  if (!res.ok) throw httpError(502, `GitHub answered ${res.status}.`);
  return res.json();
}

async function latest() {
  const src = source();
  if (!src) throw httpError(400, 'Set where updates come from first: the GitHub repository this app was downloaded from.');
  const repo = await getJson(`${API}/repos/${src.owner}/${src.repo}`);
  const branch = repo.default_branch || 'main';
  const commit = await getJson(`${API}/repos/${src.owner}/${src.repo}/commits/${encodeURIComponent(branch)}`);
  const info = (commit.commit && (commit.commit.committer || commit.commit.author)) || {};
  return { src, branch, sha: commit.sha, short: String(commit.sha || '').slice(0, 7), date: info.date || '', message: String((commit.commit && commit.commit.message) || '').split('\n')[0].slice(0, 200) };
}

async function check() {
  if (isGitClone()) {
    const g = await gitLatest();
    return {
      remote: { sha: g.sha, short: g.short, date: g.date, message: g.message, version: g.version },
      localVersion: String(pkg().version || ''), known: true, upToDate: g.behind === 0,
      git: { branch: g.branch, from: g.from, ahead: g.ahead },
    };
  }
  const remote = await latest();
  const installed = readJson(INSTALLED, null);
  const known = !!(installed && installed.sha);
  // The version number that build carries, so "you have 1.1.0, 1.2.0 is available" can be said plainly.
  let version = '';
  try {
    const file = await getJson(`${API}/repos/${remote.src.owner}/${remote.src.repo}/contents/package.json?ref=${remote.sha}`);
    version = String(JSON.parse(Buffer.from(file.content || '', 'base64').toString('utf8')).version || '');
  } catch (e) { /* the build id and date are enough to go on */ }
  return { remote: { sha: remote.sha, short: remote.short, date: remote.date, message: remote.message, version }, localVersion: String(pkg().version || ''), known, upToDate: known && installed.sha === remote.sha };
}

// --- A git checkout updates through git ----------------------------------------

function git(args, ms) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: APP_DIR, timeout: ms || 20000, windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer',
      // Never stop to ask for a password: a remote that needs one fails with its reason instead.
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -oBatchMode=yes', LC_ALL: 'C', LANG: 'C' }),
    }, (err, stdout, stderr) => resolve({
      ok: !err, missing: !!(err && err.code === 'ENOENT'), timedOut: !!(err && err.killed),
      out: stdout, text: Buffer.from(stdout || '').toString('utf8').trim(), err: Buffer.from(stderr || '').toString('utf8').trim(),
    }));
  });
}

// Shown to the user, so any sign-in details kept in the address are left out.
function cleanUrl(url) { return String(url || '').replace(/\/\/[^/@]+@/, '//').replace(/\.git$/, ''); }
function gitSays(text) { return String(text || '').split('\n').map((l) => l.replace(/^(fatal|error|hint):\s*/, '').trim()).filter(Boolean).slice(0, 3).join(' '); }

const BY_HAND = 'Run "git pull" in the app folder yourself.';

async function gitLatest() {
  const version = await git(['--version']);
  if (version.missing) throw httpError(409, `This copy is a git checkout, but the "git" program was not found, so the app cannot update it. ${BY_HAND}`);
  const branch = await git(['symbolic-ref', '--short', '-q', 'HEAD']);
  if (!branch.ok || !branch.text) {
    const why = await git(['rev-parse', '--git-dir']);
    if (!why.ok) throw httpError(409, `Git could not read this checkout (${gitSays(why.err) || 'no reason given'}). ${BY_HAND}`);
    throw httpError(409, 'This checkout is not on a branch, so there is nothing for it to follow. Switch to the branch you update from (for example "git checkout main"), then try again.');
  }
  const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (!upstream.ok || !upstream.text) throw httpError(409, `The branch "${branch.text}" is not set to follow a branch on a remote, so there is nowhere to pull from. ${BY_HAND}`);
  const remote = (await git(['config', `branch.${branch.text}.remote`])).text || 'origin';
  const from = cleanUrl((await git(['remote', 'get-url', remote])).text) || remote;
  const fetched = await git(['fetch', '--quiet', remote], 90000);
  if (!fetched.ok) throw httpError(502, fetched.timedOut ? `Fetching from ${from} took too long. Check the internet connection and try again.` : `Git could not fetch from ${from}: ${gitSays(fetched.err) || 'no reason given'}. Check the internet connection and try again.`);
  const info = (await git(['log', '-1', '--format=%H%n%cI%n%s', upstream.text])).text.split('\n');
  const count = async (range) => Number((await git(['rev-list', '--count', range])).text) || 0;
  let theirs = '';
  try { theirs = String(JSON.parse((await git(['show', `${upstream.text}:package.json`])).text).version || ''); } catch (e) { /* the build id is enough to go on */ }
  return {
    branch: branch.text, upstream: upstream.text, from,
    sha: info[0] || '', short: (info[0] || '').slice(0, 7), date: info[1] || '', message: (info[2] || '').slice(0, 200), version: theirs,
    behind: await count(`HEAD..${upstream.text}`), ahead: await count(`${upstream.text}..HEAD`),
  };
}

async function installByGit() {
  const g = await gitLatest();
  if (!g.behind) throw httpError(409, 'This copy already has the newest build.');
  if (g.ahead) throw httpError(409, `This checkout has ${g.ahead === 1 ? 'a commit' : `${g.ahead} commits`} of its own that ${g.from} does not have, so it cannot simply be moved forward. Sort that out with git (for example "git pull --rebase"), then try again. Nothing was changed.`);

  // 1. Read the incoming build out of git and check it, before anything on disk changes.
  const tar = await git(['archive', '--format=tar', g.sha], 60000);
  let files;
  try { if (!tar.ok) throw new Error('unreadable'); files = untar(tar.out); } catch (e) { throw httpError(502, 'Git could not hand over the new build to be checked. Nothing was changed.'); }
  const newPkg = validate(files.filter((f) => !PROTECTED.has(f.path.split('/')[0].toLowerCase())));
  const incoming = (await git(['diff', '--name-only', `HEAD..${g.sha}`])).text.split('\n').filter(Boolean);
  const changed = incoming.length;
  // Work of your own that the update would run into is named now, before even the backup is made.
  const dirty = Buffer.from((await git(['status', '--porcelain', '--untracked-files=all'])).out || '').toString('utf8').split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, ''));
  const clash = dirty.filter((f) => incoming.includes(f)).slice(0, 6);
  if (clash.length) throw httpError(409, `These files have changes of your own that the update would overwrite: ${clash.join(', ')}. Put them back as they were (git checkout -- ${clash[0]}) or commit them, then update again. Nothing was changed.`);

  // 2. The writing is copied aside first, exactly as for any other update.
  const backup = backupWriting('before update');

  // 3. Move the checkout forward. Git refuses, and changes nothing, if that would overwrite work of your own.
  const merged = await git(['merge', '--ff-only', '--quiet', g.sha], 60000);
  if (!merged.ok) {
    const mine = /local changes|untracked working tree files/.test(merged.err) ? merged.err.split('\n').filter((l) => /^\s+\S/.test(l)).map((l) => l.trim()).slice(0, 6) : [];
    if (mine.length) throw httpError(409, `These files have changes of your own that the update would overwrite: ${mine.join(', ')}. Put them back as they were (git checkout -- ${mine[0]}) or commit them, then update again. Nothing was changed.`);
    throw httpError(409, `Git would not update this checkout: ${gitSays(merged.err) || 'no reason given'}. Nothing was changed.`);
  }
  fs.writeFileSync(INSTALLED, JSON.stringify({ sha: g.sha, short: g.short, date: g.date, message: g.message, version: newPkg.version || '', installedAt: new Date().toISOString(), backup: backup.dir, announce: process.pid, by: 'git' }, null, 2));
  return { version: newPkg.version || '', short: g.short, message: g.message, files: changed, removed: 0, backup, by: 'git' };
}

// --- Backing up the writing ---------------------------------------------------

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
}

function copyNotes(from, to, count, depth) {
  if (depth > 12 || count.dirs++ > 20000) return;
  let entries;
  try { entries = fs.readdirSync(from, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    const src = path.join(from, ent.name);
    if (ent.isDirectory()) copyNotes(src, path.join(to, ent.name), count, depth + 1);
    else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
      fs.mkdirSync(to, { recursive: true });
      fs.copyFileSync(src, path.join(to, ent.name));
      count.files++;
    }
  }
}

function safeName(s) { return String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 80) || 'project'; }

// Copies every project's notes (documents and lore) plus the memory, author's
// notes and lore settings into a dated folder. The app itself is not copied.
function backupWriting(reason) {
  const projects = store.loadProjects();
  const dir = path.join(BACKUP_ROOT, `${stamp()}${reason ? ` ${safeName(reason)}` : ''}`);
  fs.mkdirSync(dir, { recursive: true });
  const summary = [];
  const used = new Set();
  let total = 0;
  for (const p of projects) {
    let name = safeName(p.name);
    while (used.has(name.toLowerCase())) name += ' (2)';
    used.add(name.toLowerCase());
    const count = { files: 0, dirs: 0 };
    const dest = path.join(dir, name);
    if (fs.existsSync(p.vaultPath)) copyNotes(p.vaultPath, path.join(dest, 'vault'), count, 0);
    fs.mkdirSync(dest, { recursive: true });
    // Memory and author's note are writing too; keep them readable on their own.
    fs.writeFileSync(path.join(dest, 'Memory and author\'s note.md'), `# ${p.name}\n\n## Memory\n\n${p.memory || ''}\n\n## Author's note\n\n${p.authorsNote || ''}\n`);
    summary.push({ project: p.name, vault: p.vaultPath, notes: count.files, found: fs.existsSync(p.vaultPath) });
    total += count.files;
  }
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(projects, null, 2));
  fs.writeFileSync(path.join(dir, 'ABOUT THIS BACKUP.txt'), [
    `Made ${new Date().toString()}${reason ? ` (${reason})` : ''}.`,
    '',
    'Each project folder holds a copy of every .md note from its vault (your documents and lore),',
    'plus its memory and author\'s note. projects.json holds the lore settings.',
    'To restore a note, copy it back into the vault. API keys and the app itself are not in here.',
    '',
    ...summary.map((s) => `${s.project}: ${s.found ? `${s.notes} notes from ${s.vault}` : `vault not found at ${s.vault}`}`),
  ].join('\n'));
  prune();
  return { dir, notes: total, projects: summary };
}

function listBackups() {
  let names = [];
  try { names = fs.readdirSync(BACKUP_ROOT).filter((n) => fs.statSync(path.join(BACKUP_ROOT, n)).isDirectory()).sort(); } catch (e) { /* none yet */ }
  return names;
}

function prune() {
  const names = listBackups();
  for (const old of names.slice(0, Math.max(0, names.length - KEEP_BACKUPS))) {
    try { fs.rmSync(path.join(BACKUP_ROOT, old), { recursive: true, force: true }); } catch (e) { /* try again next time */ }
  }
}

// --- Reading the download ------------------------------------------------------

// Minimal reader for the .tar.gz GitHub serves. Returns [{ path, data }] for files.
function untar(buffer) {
  const files = [];
  let offset = 0;
  let longName = null;
  const text = (b) => { const end = b.indexOf(0); return b.slice(0, end < 0 ? b.length : end).toString('utf8'); };
  while (offset + 512 <= buffer.length) {
    const head = buffer.subarray(offset, offset + 512);
    offset += 512;
    if (head.every((x) => x === 0)) break;
    const size = parseInt(text(head.subarray(124, 136)).trim() || '0', 8) || 0;
    const type = String.fromCharCode(head[156] || 48);
    let name = text(head.subarray(0, 100));
    const prefix = text(head.subarray(345, 500));
    if (prefix && text(head.subarray(257, 262)) === 'ustar') name = `${prefix}/${name}`;
    const body = buffer.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = text(body); continue; }                 // GNU long name for the next entry
    if (type === 'x') { const m = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8')); if (m) longName = m[1]; continue; }
    if (type === 'g') continue;                                            // repository-wide header
    if (longName) { name = longName; longName = null; }
    if (type === '0' || type === '\0' || type === '7') files.push({ path: name, data: Buffer.from(body) });
  }
  return files;
}

function validate(files) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const need of ['package.json', 'server.js', 'electron/main.js', 'public/index.html', 'public/app.js']) {
    if (!byPath.has(need)) throw httpError(502, `The download isn't a Writing App build (it has no ${need}). Nothing was changed.`);
  }
  let p;
  try { p = JSON.parse(byPath.get('package.json').data.toString('utf8')); } catch (e) { throw httpError(502, 'The download\'s package.json can\'t be read. Nothing was changed.'); }
  if (p.name !== 'writing-app') throw httpError(502, 'The download isn\'t a Writing App build. Nothing was changed.');
  // A build with a typo that would stop the app starting is refused here, while the old one still works.
  for (const f of files) {
    if (!/\.js$/.test(f.path) || f.path.startsWith('test/')) continue;
    try { new vm.Script(f.data.toString('utf8'), { filename: f.path }); } catch (e) {
      throw httpError(502, `The new build has an error in ${f.path} and would not start (${e.message}). Nothing was changed; the current version stays.`);
    }
  }
  return p;
}

function listFiles(dir, base, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const ent of entries) {
    const rel = base ? `${base}/${ent.name}` : ent.name;
    if (ent.isDirectory()) listFiles(path.join(dir, ent.name), rel, out);
    else out.push(rel);
  }
  return out;
}

async function install() {
  if (isWorkingCopy()) throw httpError(409, 'This is the working copy that new builds are published from, so it is never replaced by a download. Use the update button on installed copies.');
  if (isGitClone()) return installByGit();
  const remote = await latest();

  // 1. Download and read the build. Nothing on disk changes during this step.
  let res;
  try { res = await fetch(`${CODELOAD}/${remote.src.owner}/${remote.src.repo}/tar.gz/${remote.sha}`, { headers: { 'User-Agent': 'writing-app-updater' }, signal: AbortSignal.timeout(120000) }); } catch (e) {
    throw httpError(502, 'The new build couldn\'t be downloaded. Check the internet connection and try again. Nothing was changed.');
  }
  if (!res.ok) throw httpError(502, `GitHub answered ${res.status} when asked for the new build. Nothing was changed.`);
  let files;
  try { files = untar(zlib.gunzipSync(Buffer.from(await res.arrayBuffer()))); } catch (e) {
    throw httpError(502, 'The download was damaged or incomplete. Nothing was changed.');
  }
  // GitHub wraps everything in one top folder; drop it, and refuse anything that tries to climb out.
  files = files.map((f) => ({ path: f.path.split('/').slice(1).join('/'), data: f.data })).filter((f) => f.path);
  for (const f of files) {
    const parts = f.path.split('/');
    if (path.isAbsolute(f.path) || /^[A-Za-z]:/.test(f.path) || parts.includes('..') || parts.includes('') || f.path.includes('\\')) throw httpError(502, 'The download contains an unsafe file path. Nothing was changed.');
  }
  files = files.filter((f) => !PROTECTED.has(f.path.split('/')[0].toLowerCase()));
  const newPkg = validate(files);

  // 2. The writing is copied aside before any app file is replaced.
  const backup = backupWriting('before update');

  // 3. Put the new files in place.
  const incoming = new Set(files.map((f) => f.path));
  for (const f of files) {
    const dest = path.join(APP_DIR, ...f.path.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.updating`;
    fs.writeFileSync(tmp, f.data);
    fs.renameSync(tmp, dest);
    if (/\.sh$/.test(f.path)) { try { fs.chmodSync(dest, 0o755); } catch (e) { /* not needed on Windows */ } }
  }
  // Files the new build no longer has are removed, but only inside the app's own folders.
  let removed = 0;
  const appFolders = new Set(files.filter((f) => f.path.includes('/')).map((f) => f.path.split('/')[0]));
  for (const folder of appFolders) {
    if (PROTECTED.has(folder.toLowerCase())) continue;
    for (const rel of listFiles(path.join(APP_DIR, folder), folder, [])) {
      if (!incoming.has(rel)) { try { fs.rmSync(path.join(APP_DIR, ...rel.split('/')), { force: true }); removed++; } catch (e) { /* harmless leftover */ } }
    }
  }
  fs.writeFileSync(INSTALLED, JSON.stringify({ sha: remote.sha, short: remote.short, date: remote.date, message: remote.message, version: newPkg.version || '', installedAt: new Date().toISOString(), backup: backup.dir, announce: process.pid }, null, 2));
  return { version: newPkg.version || '', short: remote.short, message: remote.message, files: files.length, removed, backup };
}

function status() {
  const p = pkg();
  const src = source();
  const installed = readJson(INSTALLED, null);
  let justUpdated = null;
  // Announced once, by the app as restarted on the new build (not by the run that installed it).
  if (installed && installed.announce && installed.announce !== process.pid) {
    justUpdated = { short: installed.short, message: installed.message, backup: installed.backup };
    installed.announce = false;
    try { fs.writeFileSync(INSTALLED, JSON.stringify(installed, null, 2)); } catch (e) { /* it will just be announced again */ }
  }
  const wanted = p.appShell || '';
  const have = process.versions.electron || '';
  return {
    version: p.version || '',
    shell: have,
    shellWanted: wanted,
    shellMismatch: !!(have && wanted && have !== wanted),
    noSandbox: process.env.WRITING_APP_NO_SANDBOX === '1',
    source: src ? `${src.owner}/${src.repo}` : '',
    sourceFrom: src ? src.from : '',
    gitClone: isGitClone(),
    workingCopy: isWorkingCopy(),
    installed: installed ? { short: installed.short, date: installed.date, message: installed.message } : null,
    backups: listBackups().reverse(),
    backupRoot: BACKUP_ROOT,
    justUpdated,
  };
}

module.exports = { parseRepo, setSource, check, install, backupWriting, status, untar, BACKUP_ROOT, APP_DIR };
