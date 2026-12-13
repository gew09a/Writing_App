'use strict';
// Starts and stops KoboldCpp so the app can switch models and context size.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { koboldInfo, httpError } = require('./backends');
const { DATA_DIR } = require('./store');

const PID_FILE = path.join(DATA_DIR, 'kobold.json');
// proc: a KoboldCpp this run started. adopted: one a previous run started and left behind.
const state = { proc: null, adopted: null, status: 'stopped', model: '', contextLength: 0, error: '', log: [], token: 0 };

function addLog(text) {
  const clean = String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  for (const line of clean.split(/\r?\n|\r/)) {
    if (line.trim()) state.log.push(line.slice(0, 300));
  }
  if (state.log.length > 200) state.log.splice(0, state.log.length - 200);
}

function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s || ''))) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

function cleanPath(p) {
  return String(p || '').trim().replace(/^["']|["']$/g, '');
}

// Every .gguf under the models folder. Multi-part files are listed once.
function scanModels(dir) {
  dir = cleanPath(dir);
  if (!dir) return [];
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw httpError(400, `The models folder doesn't exist: ${dir}`);
  const found = [];
  let dirs = 0;
  const walk = (d, depth) => {
    if (depth > 6 || found.length > 3000 || dirs++ > 5000) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) { if (!ent.name.startsWith('.') && !ent.name.startsWith('$')) walk(full, depth + 1); continue; }
      if (!ent.isFile() || !/\.gguf$/i.test(ent.name) || /mmproj/i.test(ent.name)) continue;
      const part = /-(\d{5})-of-(\d{5})\.gguf$/i.exec(ent.name);
      if (part && part[1] !== '00001') continue;
      let size = 0;
      try {
        if (part) {
          const prefix = ent.name.slice(0, part.index);
          for (const sib of entries) if (sib.name.startsWith(prefix) && /-\d{5}-of-\d{5}\.gguf$/i.test(sib.name)) size += fs.statSync(path.join(d, sib.name)).size;
        } else size = fs.statSync(full).size;
      } catch (e) { /* size is only for display */ }
      found.push({ path: full, name: path.relative(dir, full).split(path.sep).join('/'), sizeBytes: size });
    }
  };
  walk(dir, 0);
  return found.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

// --- Processes ---------------------------------------------------------------

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function killPid(pid) {
  if (!pid || !alive(pid)) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-pid, 'SIGTERM');
  } catch (e) {
    try { process.kill(pid); } catch (e2) { /* already gone */ }
  }
}

async function waitGone(pid, ms) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch (e) { /* gone */ } }
}

function launchCommand(exe, args) {
  if (/\.py$/i.test(exe)) return { cmd: process.platform === 'win32' ? 'python' : 'python3', args: [exe, ...args] };
  if (/\.js$/i.test(exe)) return { cmd: process.execPath, args: [exe, ...args] };
  return { cmd: exe, args };
}

// Is this process id still the KoboldCpp we started? (Ids get reused, so check the name.)
function isOurs(pid, exe) {
  try {
    const want = path.basename(exe).toLowerCase();
    if (process.platform === 'win32') {
      const out = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8' }).stdout || '';
      const image = (out.split(',')[0] || '').replace(/"/g, '').trim().toLowerCase();
      const cmd = path.basename(launchCommand(exe, []).cmd).toLowerCase();
      return !!image && (image === want || image === cmd || image === `${cmd}.exe`);
    }
    if (process.platform === 'linux') return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').toLowerCase().includes(want);
    return (spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout || '').toLowerCase().includes(want);
  } catch (e) { return false; }
}

function writePidFile(info) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(PID_FILE, JSON.stringify(info)); } catch (e) { /* only a convenience */ }
}
function clearPidFile() {
  try { fs.rmSync(PID_FILE, { force: true }); } catch (e) { /* nothing to remove */ }
}

// If the app was closed uncleanly last time, its KoboldCpp may still be running
// with no window. Take it back so it can be used and unloaded from here.
async function adopt(conn) {
  let info;
  try { info = JSON.parse(fs.readFileSync(PID_FILE, 'utf8')); } catch (e) { return; }
  if (!info || !info.pid || !alive(info.pid) || !isOurs(info.pid, info.exe || '')) return clearPidFile();
  const live = await koboldInfo(conn);
  if (!live.running) { killPid(info.pid); await waitGone(info.pid, 5000); return clearPidFile(); }
  state.adopted = info;
  state.status = 'ready';
  state.model = info.model || '';
  state.contextLength = info.contextLength || live.maxContext || 0;
}

async function stopInner() {
  const proc = state.proc;
  const adopted = state.adopted;
  state.token++;
  state.proc = null;
  state.adopted = null;
  state.status = 'stopped';
  state.model = '';
  state.error = '';
  if (proc && proc.exitCode === null && !proc.signalCode) { killPid(proc.pid); await waitGone(proc.pid, 10000); }
  if (adopted) { killPid(adopted.pid); await waitGone(adopted.pid, 10000); }
  clearPidFile();
}

async function loadInner(conn, modelPath, contextLength) {
  const exe = cleanPath(conn.exePath);
  modelPath = cleanPath(modelPath);
  if (!exe) throw httpError(400, 'Set the path to KoboldCpp first (Model tab, under Setup).');
  if (!fs.existsSync(exe) || !fs.statSync(exe).isFile()) throw httpError(400, `KoboldCpp wasn't found at: ${exe}. It should be the path of the program file itself.`);
  if (!modelPath || !fs.existsSync(modelPath) || !fs.statSync(modelPath).isFile()) throw httpError(400, `The model file wasn't found: ${modelPath || '(none chosen)'}`);
  contextLength = Math.max(256, Math.min(524288, Math.round(Number(contextLength) || 16384)));

  await stopInner();
  const already = await koboldInfo(conn);
  if (already.running) throw httpError(409, `A KoboldCpp the app didn't start is already running at ${conn.baseUrl}. Close it (or end it in Task Manager), then load the model here so the app can manage it.`);

  let port = 5001;
  try { port = Number(new URL(conn.baseUrl).port) || 80; } catch (e) { /* keep default */ }
  const args = ['--model', modelPath, '--contextsize', String(contextLength), '--port', String(port), '--host', '127.0.0.1', '--skiplauncher', '--quiet', ...splitArgs(conn.extraArgs)];
  const launch = launchCommand(exe, args);

  const token = ++state.token;
  state.log = [];
  state.error = '';
  state.status = 'loading';
  state.model = modelPath;
  state.contextLength = contextLength;
  addLog(`Starting: ${path.basename(exe)} ${args.join(' ')}`);

  const proc = spawn(launch.cmd, launch.args, {
    cwd: path.dirname(exe), windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }),
  });
  state.proc = proc;
  if (proc.pid) writePidFile({ pid: proc.pid, exe, model: modelPath, contextLength });
  proc.stdout.on('data', addLog);
  proc.stderr.on('data', addLog);
  proc.on('error', (e) => {
    if (state.token !== token) return;
    state.status = 'failed';
    state.error = `KoboldCpp couldn't be started: ${e.message}`;
    state.proc = null;
    clearPidFile();
  });
  proc.on('exit', (code) => {
    if (state.token !== token) return;
    const wasReady = state.status === 'ready';
    state.proc = null;
    state.status = 'failed';
    state.error = wasReady ? `KoboldCpp stopped unexpectedly (exit code ${code}).` : `KoboldCpp exited while loading the model (exit code ${code}). The last lines of its output are below.`;
    clearPidFile();
  });

  // Wait in the background until its API answers.
  (async () => {
    while (state.token === token && state.status === 'loading') {
      await new Promise((r) => setTimeout(r, 700));
      if (state.token !== token || state.status !== 'loading') return;
      const info = await koboldInfo(conn);
      if (info.running && state.token === token && state.status === 'loading') state.status = 'ready';
    }
  })();
}

// Loads and stops run one at a time, so two quick clicks can't start two copies.
let queue = Promise.resolve();
function serial(fn) {
  return (...a) => {
    const run = queue.then(() => fn(...a));
    queue = run.catch(() => {});
    return run;
  };
}
const load = serial(loadInner);
const stop = serial(stopInner);

function status() {
  if (state.adopted && !alive(state.adopted.pid)) {
    state.adopted = null;
    state.status = 'stopped';
    state.model = '';
    clearPidFile();
  }
  return {
    managed: !!state.proc || !!state.adopted,
    status: state.status,
    model: state.model,
    modelName: state.model ? path.basename(state.model) : '',
    contextLength: state.contextLength,
    error: state.error,
    log: state.log.slice(-12),
  };
}

function shutdown() {
  if (state.proc) killPid(state.proc.pid);
  if (state.adopted) killPid(state.adopted.pid);
  if (state.proc || state.adopted) clearPidFile();
}

module.exports = { scanModels, load, stop, status, shutdown, adopt, cleanPath, splitArgs };
