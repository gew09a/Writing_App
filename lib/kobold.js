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

// Everything a launch started carries this in its environment, so it can be
// found again even if the program handed over to another process, moved to its
// own session, or was started by a script that has since exited.
const MARK = 'WRITING_APP_MODEL_RUN';
const STOP_WAIT_MS = Number(process.env.WRITING_APP_STOP_WAIT_MS) || 10000;

// Linux: the living processes of one launch, by process group or by the mark.
function members(pid, token) {
  const out = [];
  let names;
  try { names = fs.readdirSync('/proc'); } catch (e) { return out; }
  for (const n of names) {
    if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
    try {
      const stat = fs.readFileSync(`/proc/${n}/stat`, 'latin1');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // state ppid pgrp ...
      if (rest[0] === 'Z' || rest[0] === 'X') continue;
      if (pid && Number(rest[2]) === pid) { out.push(Number(n)); continue; }
      if (token && fs.readFileSync(`/proc/${n}/environ`, 'latin1').split('\0').includes(`${MARK}=${token}`)) out.push(Number(n));
    } catch (e) { /* gone, or not ours to read */ }
  }
  return out;
}

function anyLeft(pid, token) {
  if (process.platform === 'linux') return members(pid, token).length > 0;
  if (process.platform === 'win32') return alive(pid);
  try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM' || alive(pid); }
}

// Signal the whole launch: its process group, and anything marked that left the group.
function signalAll(pid, token, signal) {
  if (process.platform === 'win32') {
    if (pid && alive(pid)) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  if (pid) {
    try { process.kill(-pid, signal); } catch (e) { try { process.kill(pid, signal); } catch (e2) { /* already gone */ } }
  }
  if (process.platform === 'linux') for (const p of members(0, token)) { try { process.kill(p, signal); } catch (e) { /* already gone */ } }
}

// Ask it to stop, give it time, then insist.
async function stopAll(pid, token, ms) {
  signalAll(pid, token, 'SIGTERM');
  const end = Date.now() + ms;
  while (anyLeft(pid, token) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  if (anyLeft(pid, token)) {
    signalAll(pid, token, 'SIGKILL');
    const until = Date.now() + 2000;
    while (anyLeft(pid, token) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  }
}

// The same, for when the app itself is closing and cannot wait in the background.
function stopAllNow(pid, token) {
  signalAll(pid, token, 'SIGTERM');
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + 1500;
  while (anyLeft(pid, token) && Date.now() < end) Atomics.wait(pause, 0, 0, 50);
  if (anyLeft(pid, token)) signalAll(pid, token, 'SIGKILL');
}

function launchCommand(exe, args) {
  if (/\.py$/i.test(exe)) return { cmd: process.platform === 'win32' ? 'python' : 'python3', args: [exe, ...args] };
  if (/\.js$/i.test(exe)) return { cmd: process.execPath, args: [exe, ...args] };
  return { cmd: exe, args };
}

// Is this process id still the KoboldCpp we started? (Ids get reused, so check the mark, or failing that the name.)
function isOurs(pid, exe, token) {
  try {
    if (token && process.platform === 'linux') return members(0, token).includes(pid);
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
  if (!info || !info.pid) return clearPidFile();
  if (!alive(info.pid) || !isOurs(info.pid, info.exe || '', info.token)) {
    // The process we knew is gone; anything else from that launch should not outlive it.
    if (info.token && anyLeft(0, info.token)) await stopAll(0, info.token, 5000);
    return clearPidFile();
  }
  const live = await koboldInfo(conn);
  if (!live.running) { await stopAll(info.pid, info.token, 5000); return clearPidFile(); }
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
  if (proc) await stopAll(proc.pid, proc.runToken, STOP_WAIT_MS);
  if (adopted) await stopAll(adopted.pid, adopted.token, STOP_WAIT_MS);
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
  if (already.running) throw httpError(409, `A KoboldCpp the app didn't start is already running at ${conn.baseUrl}. Stop it first (the "Stop it" button beside Load does that), then load the model here so the app can manage it.`);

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

  const runToken = require('crypto').randomBytes(8).toString('hex');
  const proc = spawn(launch.cmd, launch.args, {
    cwd: path.dirname(exe), windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', [MARK]: runToken }),
  });
  proc.runToken = runToken;
  state.proc = proc;
  if (proc.pid) writePidFile({ pid: proc.pid, exe, model: modelPath, contextLength, token: runToken });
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
    // A launcher script may exit and leave the real server running. Keep hold of that.
    const heirs = process.platform === 'linux' ? members(0, runToken) : [];
    if (heirs.length && (code === 0 || wasReady)) {
      state.proc = null;
      state.adopted = { pid: heirs[0], exe, model: modelPath, contextLength, token: runToken };
      writePidFile(state.adopted);
      return;
    }
    if (heirs.length) signalAll(0, runToken, 'SIGKILL');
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

// --- A server the app did not start ------------------------------------------
// Only ever used when the user presses "Stop it" on such a server.

function parseSs(text) {
  const pids = new Set();
  for (const m of String(text).matchAll(/pid=(\d+)/g)) pids.add(Number(m[1]));
  return [...pids];
}

function parseNetstat(text, port) {
  const pids = new Set();
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || cols[0].toUpperCase() !== 'TCP' || cols[3].toUpperCase() !== 'LISTENING') continue;
    if (cols[1].endsWith(`:${port}`) && Number(cols[4]) > 0) pids.add(Number(cols[4]));
  }
  return [...pids];
}

// The processes listening on a port of this computer.
function listeners(port) {
  const run = (cmd, args) => { try { return spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, windowsHide: true }).stdout || ''; } catch (e) { return ''; } };
  if (process.platform === 'win32') return parseNetstat(run('netstat', ['-ano', '-p', 'TCP']), port);
  let pids = parseSs(run('ss', ['-H', '-ltnp', `sport = :${port}`]));
  if (!pids.length) pids = run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']).split(/\s+/).filter(Boolean).map(Number).filter((n) => n > 0);
  return pids.filter((p) => p !== process.pid);
}

function localPort(conn) {
  let u;
  try { u = new URL(conn.baseUrl); } catch (e) { throw httpError(400, 'The KoboldCpp address is not a valid URL.'); }
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname)) throw httpError(400, `That server is on another computer (${u.hostname}), so it has to be stopped there.`);
  return Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
}

async function stopOutsideInner(conn) {
  const port = localPort(conn);
  const pids = listeners(port);
  if (!pids.length) throw httpError(409, `The app could not find which program is serving at ${conn.baseUrl}. It may belong to another user or run in a container, so stop it where it was started.`);
  const signal = (sig) => {
    for (const pid of pids) {
      if (!alive(pid)) continue;
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      else { try { process.kill(pid, sig); } catch (e) { if (e.code === 'EPERM') throw httpError(409, `The program serving at ${conn.baseUrl} belongs to another user, so the app is not allowed to stop it.`); } }
    }
  };
  const gone = () => pids.every((pid) => (process.platform === 'linux' ? zombie(pid) : !alive(pid)));
  signal('SIGTERM');
  let end = Date.now() + STOP_WAIT_MS;
  while (!gone() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  if (!gone()) {
    signal('SIGKILL');
    end = Date.now() + 2000;
    while (!gone() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  }
  return pids;
}

function zombie(pid) {
  try { const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1'); return /^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2)); } catch (e) { return true; }
}

// How much graphics memory is in use, where the NVIDIA tool is installed. Shown
// after an unload so it can be seen that the memory came back.
function gpuMemory() {
  try {
    const out = spawnSync('nvidia-smi', ['--query-gpu=name,memory.used,memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 4000, windowsHide: true }).stdout || '';
    const gpus = out.split(/\r?\n/).map((line) => line.split(',').map((c) => c.trim())).filter((c) => c.length === 3 && Number(c[2]) > 0)
      .map((c) => ({ name: c[0], usedMb: Number(c[1]) || 0, totalMb: Number(c[2]) }));
    return gpus.length ? gpus : null;
  } catch (e) { return null; }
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
const stopOutside = serial(stopOutsideInner);

function status() {
  if (state.adopted && !alive(state.adopted.pid) && !(state.adopted.token && anyLeft(0, state.adopted.token))) {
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

// Called as the app closes (possibly more than once). Nothing it started is left running.
function shutdown() {
  const proc = state.proc;
  const adopted = state.adopted;
  if (!proc && !adopted) return;
  state.token++;
  state.proc = null;
  state.adopted = null;
  state.status = 'stopped';
  if (proc) stopAllNow(proc.pid, proc.runToken);
  if (adopted) stopAllNow(adopted.pid, adopted.token);
  clearPidFile();
}

module.exports = { scanModels, load, stop, stopOutside, status, shutdown, adopt, cleanPath, splitArgs, gpuMemory, parseSs, parseNetstat };
