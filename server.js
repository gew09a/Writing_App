'use strict';
// Writing App: the local server behind the app window. Started by the app
// shell (electron/main.js); see "Writing App.bat".
const http = require('http');
const fs = require('fs');
const path = require('path');

const store = require('./lib/store');
const vault = require('./lib/vault');
const prompt = require('./lib/prompt');
const backends = require('./lib/backends');
const kobold = require('./lib/kobold');
const update = require('./lib/update');
const editor = require('./lib/editor');
const replyParts = require('./public/changes.js');

if (Number(process.versions.node.split('.')[0]) < 18) {
  console.error(`Writing App needs Node.js 18 or newer. This is ${process.version}. Install the current LTS from https://nodejs.org`);
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 8420;
const PUBLIC_DIR = path.join(__dirname, 'public');
const TYPES = { '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const httpError = vault.httpError;
const THEMES = ['auto', 'light', 'dark', 'claude', 'claude-dark'];
const SAMPLE_VAULT = path.join(__dirname, 'samples', 'vault');

// Sent with every response: don't keep a copy, and the page may only ever talk
// to this app (no outside scripts, fonts, images or requests).
const CLEAN_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CLEAN_HEADERS));
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 30 * 1024 * 1024) { reject(httpError(413, 'That is too much text to send at once.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return reject(httpError(400, 'The request was not valid JSON.')); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reject(httpError(400, 'The request was not in the expected form.'));
      resolve(parsed);
    });
    req.on('error', reject);
  });
}

function getProject(id) {
  const p = store.loadProjects().find((x) => x.id === id);
  if (!p) throw httpError(404, 'That project no longer exists.');
  return p;
}

function num(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

// --- Lore + prompt ---------------------------------------------------------

function notesFor(project, fresh) {
  const all = vault.scan(project.vaultPath, { fresh });
  const exclude = new Set([project.documentPath, project.instructionsPath].filter(Boolean));
  return all.map((n) => Object.assign({}, n, {
    state: exclude.has(n.rel) || editor.isBrief(n.rel) ? 'off' : (project.lore[n.rel] || n.fmLore || project.loreDefault || 'keyword'),
    reserved: exclude.has(n.rel) || editor.isBrief(n.rel), // the document, the instructions note, and the editor's brief are never lore
  }));
}

let koboldCache = { at: 0, info: null };
async function koboldInfoCached(conn) {
  if (Date.now() - koboldCache.at > 2500) koboldCache = { at: Date.now(), info: await backends.koboldInfo(conn) };
  return koboldCache.info;
}

const DIRECTION_LIMIT = 100000;

async function build(project, { story, direction }, { exact }) {
  const cfg = store.loadConfig();
  const conn = store.getConnection(cfg.active) || cfg.connections[0];
  let ctx = Math.round(num(conn.contextLength, 512, 2000000, 16384));
  const maxOutput = Math.round(num(conn.maxOutput, 16, 32000, 400));
  const passageWords = Math.round(num(conn.passageWords, 30, 20000, 300));
  let info = null;
  if (conn.type === 'kobold') {
    info = await koboldInfoCached(conn);
    if (info.running && info.maxContext) ctx = Math.min(ctx, info.maxContext);
  }
  const notes = notesFor(project);
  let instructions = '';
  if (project.instructionsPath) {
    const n = notes.find((x) => x.rel === project.instructionsPath);
    if (n) instructions = n.body;
  }
  story = String(story || '').replace(/\r\n/g, '\n').replace(/^[\udc00-\udfff]/, '');
  // Nothing the author typed is cut off quietly: the direction goes whole and is
  // counted against the context like everything else.
  direction = String(direction || '').replace(/\r\n/g, '\n').trim();
  if (direction.length > DIRECTION_LIMIT) throw httpError(400, `The direction is ${direction.length.toLocaleString('en-US')} characters long. The most it can be is ${DIRECTION_LIMIT.toLocaleString('en-US')}; text that long belongs in the document itself.`);
  const memory = String(project.memory || '');
  const authorsNote = String(project.authorsNote || '');
  const scanChars = Math.round(num(project.scanWords, 50, 100000, 1000) * 6);
  // Keywords are looked for in the recent story and in what the author is steering with.
  const scanText = `${story.slice(-scanChars)}\n${direction}\n${authorsNote}`;
  const budget = Math.floor(ctx * num(project.loreBudgetPct, 0, 80, 25) / 100);
  const lore = prompt.selectLore({ notes, scanText, budget });

  let count;
  if (exact && conn.type === 'kobold' && info && info.running) {
    count = async (s) => { try { return await backends.koboldCount(conn, s); } catch (e) { return prompt.estimateTokens(s); } };
  }
  const style = conn.type === 'kobold' && conn.promptStyle === 'raw' ? 'raw' : 'chat';
  const built = await prompt.assemble({ globalInstructions: cfg.globalInstructions, instructions, memory, authorsNote, loreText: lore.text, story, direction, ctx, maxOutput, passageWords, style, count });
  return { conn, built, lore, story, info, direction, authorsNote };
}

// --- Routes ----------------------------------------------------------------

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

route('GET', /^\/api\/state$/, async () => {
  const cfg = store.loadConfig();
  const k = store.getConnection('kobold');
  return { config: store.publicConfig(), projects: store.loadProjects(), shell: process.env.WRITING_APP_EMBEDDED === '1' ? 'electron' : 'none', kobold: Object.assign(kobold.status(), { live: await backends.koboldInfo(k) }) };
});

route('PUT', /^\/api\/config$/, async (m, body) => {
  const cfg = store.loadConfig();
  if (typeof body.active === 'string' && store.getConnection(body.active)) cfg.active = body.active;
  if ('activeProject' in body) cfg.activeProject = body.activeProject;
  if (THEMES.includes(body.theme)) cfg.theme = body.theme;
  if ('fontSize' in body) cfg.fontSize = num(body.fontSize, 12, 32, 19);
  if (typeof body.globalInstructions === 'string') cfg.globalInstructions = body.globalInstructions.slice(0, 60000);
  store.saveConfig();
  return { config: store.publicConfig() };
});

route('PUT', /^\/api\/connections\/([\w-]+)$/, async (m, body) => {
  const conn = store.getConnection(m[1]);
  if (!conn) throw httpError(404, 'Unknown connection.');
  for (const k of ['baseUrl', 'model', 'exePath', 'modelsDir', 'extraArgs', 'lastModel', 'editorModel']) {
    if (typeof body[k] === 'string' && k in conn) conn[k] = ['exePath', 'modelsDir', 'lastModel', 'editorModel'].includes(k) ? kobold.cleanPath(body[k]) : body[k].trim();
  }
  if ('contextLength' in body) conn.contextLength = Math.round(num(body.contextLength, 512, 2000000, conn.contextLength));
  if ('maxOutput' in body) conn.maxOutput = Math.round(num(body.maxOutput, 16, 32000, conn.maxOutput));
  if ('passageWords' in body) conn.passageWords = Math.round(num(body.passageWords, 30, 20000, conn.passageWords || 300));
  if ('editorMaxOutput' in body) conn.editorMaxOutput = Math.round(num(body.editorMaxOutput, 200, 64000, conn.editorMaxOutput || 4000));
  if ('editorContextLength' in body && 'editorContextLength' in conn) conn.editorContextLength = Math.round(num(body.editorContextLength, 512, 2000000, conn.editorContextLength));
  if ('temperature' in body) conn.temperature = num(body.temperature, 0, 5, conn.temperature);
  if ('minP' in body && 'minP' in conn) conn.minP = num(body.minP, 0, 1, conn.minP);
  if ('repPen' in body && 'repPen' in conn) conn.repPen = num(body.repPen, 1, 2, conn.repPen);
  if (['chat', 'raw'].includes(body.promptStyle) && 'promptStyle' in conn) conn.promptStyle = body.promptStyle;
  if (typeof body.trimIncomplete === 'boolean') conn.trimIncomplete = body.trimIncomplete;
  if ('apiKey' in conn) {
    if (typeof body.apiKey === 'string' && body.apiKey.trim()) conn.apiKey = body.apiKey.trim();
    if (body.clearKey === true) conn.apiKey = '';
  }
  store.saveConfig();
  koboldCache.at = 0;
  return { config: store.publicConfig() };
});

route('GET', /^\/api\/connections\/([\w-]+)\/models$/, async (m) => {
  const conn = store.getConnection(m[1]);
  if (!conn) throw httpError(404, 'Unknown connection.');
  if (conn.type === 'kobold') return { models: kobold.scanModels(conn.modelsDir) };
  try { return { models: (await backends.listModels(conn)).map((id) => ({ name: id })) }; } catch (e) {
    throw httpError(e.status === 400 ? 400 : 502, `Couldn't get the model list from ${conn.name}: ${e.message}`);
  }
});

route('GET', /^\/api\/kobold$/, async () => {
  const k = store.getConnection('kobold');
  koboldCache.at = 0;
  return Object.assign(kobold.status(), { live: await backends.koboldInfo(k) });
});

route('POST', /^\/api\/kobold\/load$/, async (m, body) => {
  const k = store.getConnection('kobold');
  const ctx = Math.round(num(body.contextLength, 256, 524288, body.role === 'editor' ? k.editorContextLength : k.contextLength));
  await kobold.load(k, body.model, ctx);
  // Writing and editing each remember their own model and context length.
  if (body.role === 'editor') { k.editorModel = kobold.cleanPath(body.model); k.editorContextLength = ctx; }
  else { k.lastModel = kobold.cleanPath(body.model); k.contextLength = ctx; }
  store.saveConfig();
  koboldCache.at = 0;
  return kobold.status();
});

// Unload, then look: the answer says what is really there afterwards, not what was hoped.
route('POST', /^\/api\/kobold\/stop$/, async (m, body) => {
  const k = store.getConnection('kobold');
  await kobold.stop();
  let live = await backends.koboldInfo(k);
  // A server the app did not start is only stopped when that is what was asked for.
  if (live.running && body && body.outside === true) {
    await kobold.stopOutside(k);
    live = await backends.koboldInfo(k);
  }
  koboldCache.at = 0;
  return Object.assign(kobold.status(), { live, gpu: kobold.gpuMemory() });
});

route('POST', /^\/api\/projects$/, async (m, body) => {
  const name = String(body.name || '').trim();
  const vaultPath = kobold.cleanPath(body.vaultPath);
  if (!name) throw httpError(400, 'Give the project a name.');
  if (!vaultPath || !path.isAbsolute(vaultPath)) throw httpError(400, 'Paste the full path of the vault folder, for example C:\\Users\\you\\Documents\\My Vault.');
  if (!fs.existsSync(vaultPath) || !fs.statSync(vaultPath).isDirectory()) throw httpError(400, `That folder doesn't exist: ${vaultPath}`);
  const p = store.newProject(name, vaultPath);
  store.loadProjects().push(p);
  store.saveProjects();
  store.loadConfig().activeProject = p.id;
  store.saveConfig();
  return { project: p, projects: store.loadProjects() };
});

// A ready-made project for trying the app with no model: a private copy of the
// bundled sample vault, so the originals stay as shipped.
route('POST', /^\/api\/projects\/sample$/, async () => {
  const list = store.loadProjects();
  const cfg = store.loadConfig();
  let p = list.find((x) => x.sample);
  if (!p) {
    if (!fs.existsSync(SAMPLE_VAULT)) throw httpError(500, "The app's samples folder is missing.");
    const dest = path.join(store.DATA_DIR, 'sample-vault');
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(SAMPLE_VAULT, dest, { recursive: true });
    p = Object.assign(store.newProject('Sample: Kessa Deep', dest), {
      sample: true, documentPath: 'Drafts/Chapter 1.md', instructionsPath: 'Style Guide.md',
      memory: 'Mara and Oskar are alone on this dive. Nobody on the surface knows they have reached the lower ring.',
      authorsNote: 'Slow, tense, physical. Stay with the hatch.',
    });
    list.push(p);
    store.saveProjects();
    cfg.active = 'sample';
  }
  cfg.activeProject = p.id;
  store.saveConfig();
  return { project: p, projects: list, config: store.publicConfig() };
});

route('PUT', /^\/api\/projects\/(\w+)$/, async (m, body) => {
  const p = getProject(m[1]);
  if (typeof body.name === 'string' && body.name.trim()) p.name = body.name.trim();
  if (typeof body.vaultPath === 'string') {
    const v = kobold.cleanPath(body.vaultPath);
    if (!v || !fs.existsSync(v) || !fs.statSync(v).isDirectory()) throw httpError(400, `That folder doesn't exist: ${v}`);
    if (path.resolve(v) !== path.resolve(p.vaultPath)) { p.vaultPath = v; p.documentPath = ''; p.instructionsPath = ''; p.lore = {}; }
  }
  if (typeof body.documentPath === 'string') p.documentPath = body.documentPath;
  if (typeof body.instructionsPath === 'string') p.instructionsPath = body.instructionsPath;
  if (typeof body.memory === 'string') p.memory = body.memory.slice(0, 40000);
  if (typeof body.authorsNote === 'string') p.authorsNote = body.authorsNote.slice(0, 4000);
  if (['always', 'keyword', 'off'].includes(body.loreDefault)) p.loreDefault = body.loreDefault;
  if ('loreBudgetPct' in body) p.loreBudgetPct = Math.round(num(body.loreBudgetPct, 0, 80, p.loreBudgetPct));
  if ('scanWords' in body) p.scanWords = Math.round(num(body.scanWords, 50, 100000, p.scanWords));
  if (body.lorePatch && typeof body.lorePatch === 'object') {
    for (const [rel, state] of Object.entries(body.lorePatch)) if (['always', 'keyword', 'off'].includes(state)) p.lore[rel] = state;
  }
  store.saveProjects();
  return { project: p };
});

route('DELETE', /^\/api\/projects\/(\w+)$/, async (m) => {
  getProject(m[1]);
  const list = store.loadProjects();
  list.splice(list.findIndex((x) => x.id === m[1]), 1);
  store.saveProjects();
  const cfg = store.loadConfig();
  if (cfg.activeProject === m[1]) { cfg.activeProject = list[0] ? list[0].id : null; store.saveConfig(); }
  return { projects: list, activeProject: cfg.activeProject };
});

route('GET', /^\/api\/projects\/(\w+)\/notes$/, async (m, body, url) => {
  const p = getProject(m[1]);
  return {
    notes: notesFor(p, url.searchParams.get('fresh') === '1').map((n) => ({ rel: n.rel, title: n.title, keys: n.keys.slice(1), state: n.state, reserved: n.reserved, tokens: prompt.estimateTokens(n.body), empty: !n.body })),
  };
});

route('GET', /^\/api\/projects\/(\w+)\/doc$/, async (m, body, url) => vault.readDoc(getProject(m[1]).vaultPath, url.searchParams.get('path')));
route('GET', /^\/api\/projects\/(\w+)\/doc\/stat$/, async (m, body, url) => vault.statDoc(getProject(m[1]).vaultPath, url.searchParams.get('path')));

route('PUT', /^\/api\/projects\/(\w+)\/doc$/, async (m, body) => {
  const p = getProject(m[1]);
  if (typeof body.content !== 'string') throw httpError(400, 'Nothing to save.');
  return vault.writeDoc(p.vaultPath, body.path, body.content, { baseMtimeMs: body.baseMtimeMs, force: body.force === true, backupDir: path.join(store.DATA_DIR, 'backups', p.id) });
});

route('POST', /^\/api\/projects\/(\w+)\/doc$/, async (m, body) => {
  const p = getProject(m[1]);
  const made = vault.createDoc(p.vaultPath, body.path);
  p.documentPath = made.path;
  store.saveProjects();
  return made;
});

route('POST', /^\/api\/projects\/(\w+)\/preview$/, async (m, body) => {
  const p = getProject(m[1]);
  try {
    const { built, lore, conn } = await build(p, body, { exact: false });
    const out = { breakdown: built.breakdown, truncated: built.truncated, lore: { included: lore.included, skipped: lore.skipped }, style: built.style, connection: conn.name };
    if (body.full) out.text = built.style === 'raw' ? built.prompt : `${built.system}\n\n----- message to the model -----\n\n${built.user}`;
    return out;
  } catch (e) {
    if (e.status === 400) return { error: e.message };
    throw e;
  }
});

// --- The editor ---------------------------------------------------------------

// One turn of the conversation with the editor. Nothing about the conversation
// is stored: the page sends the whole of it each time and keeps it only in memory.
async function handleEditor(req, res, m, body) {
  const p = getProject(m[1]);
  const ac = new AbortController();
  let finished = false;
  res.on('close', () => { if (!finished) ac.abort(); });
  const write = (obj) => { if (!res.writableEnded) res.write(JSON.stringify(obj) + '\n'); };
  let conn = null;
  try {
    const cfg = store.loadConfig();
    conn = store.getConnection(cfg.active) || cfg.connections[0];
    let ctx = Math.round(num(conn.type === 'kobold' ? conn.editorContextLength : conn.contextLength, 512, 2000000, 16384));
    if (conn.type === 'kobold') {
      const info = await koboldInfoCached(conn);
      if (!info.running) throw httpError(409, kobold.status().status === 'loading' ? 'The model is still loading. Try again once it says Ready.' : `KoboldCpp isn't running at ${conn.baseUrl}. Load the editor's model first.`);
      if (info.maxContext) ctx = Math.min(ctx, info.maxContext);
    }
    const maxOutput = Math.min(Math.round(num(conn.editorMaxOutput, 200, 64000, 4000)), Math.floor(ctx / 2));
    const brief = editor.readBrief(p);
    const built = editor.build({ globalInstructions: cfg.globalInstructions, project: p, notes: notesFor(p, true), story: body.story, messages: body.messages, ctx, maxOutput, sample: conn.type === 'sample', brief: brief.text });
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/x-ndjson; charset=utf-8' }, CLEAN_HEADERS));
    write({ type: 'meta', breakdown: built.breakdown, shown: built.shown, listed: built.listed.length, truncated: built.truncated, brief: brief.text ? brief.rel : null });
    const gen = backends.generate({ conn: Object.assign({}, conn, { maxOutput, temperature: Math.min(conn.temperature, 0.6) }), built, signal: ac.signal });
    let total = 0;
    let whole = '';
    let finish = null;
    for (;;) {
      const step = await gen.next();
      if (step.done) { finish = step.value; break; }
      total += step.value.length;
      whole += step.value;
      write({ type: 'text', text: step.value });
    }
    // The editor's notes to itself are the one thing it writes without asking:
    // saved beside the story, and only when the reply got to the end of them.
    if (!ac.signal.aborted) {
      const parsed = replyParts.parseChanges(whole);
      if (parsed.brief) {
        let saved = null;
        if (parsed.briefComplete) { try { saved = editor.saveBrief(p, parsed.brief, path.join(store.DATA_DIR, 'backups', p.id)); } catch (e) { console.error('The editor brief could not be saved:', e.message); } }
        write(Object.assign({ type: 'brief', saved: !!saved }, saved || {}));
      }
    }
    if (!total && !ac.signal.aborted) {
      throw httpError(502, finish === 'length'
        ? "The model used its whole reply length thinking and wrote no answer. Raise the editor's reply length (Model tab) and ask again."
        : 'The model returned no text.');
    }
    write({ type: 'done', reason: finish || 'stop' });
  } catch (e) {
    if (ac.signal.aborted) {
      if (conn && conn.type === 'kobold') backends.koboldAbort(conn);
    } else if (!res.headersSent) {
      finished = true;
      return send(res, e.status || 500, { error: e.message });
    } else {
      write({ type: 'error', message: e.message });
    }
  }
  finished = true;
  res.end();
}

route('GET', /^\/api\/projects\/(\w+)\/editor\/brief$/, async (m) => {
  const b = editor.readBrief(getProject(m[1]));
  return { path: b.rel, content: b.text, exists: b.exists };
});

// Carries out one change the author approved. This is the only way a lore note is ever written.
route('POST', /^\/api\/projects\/(\w+)\/lore\/apply$/, async (m, body) => {
  const p = getProject(m[1]);
  return editor.apply({ project: p, relPath: body.path, action: body.action, content: body.content, baseMtimeMs: body.baseMtimeMs, backupDir: path.join(store.DATA_DIR, 'backups', p.id) });
});

// --- Updating and backups -----------------------------------------------------

// Things only the app shell can do; it fills these in when it loads this file.
const hooks = { restart: null, openPath: null };

route('GET', /^\/api\/update$/, async () => update.status());
route('PUT', /^\/api\/update\/source$/, async (m, body) => { update.setSource(body.repo); return update.status(); });
route('POST', /^\/api\/update\/check$/, async () => update.check());
route('POST', /^\/api\/update\/install$/, async () => {
  const result = await update.install();
  const auto = typeof hooks.restart === 'function';
  if (auto) setTimeout(() => hooks.restart(), 1200); // long enough for the page to show what happened
  return Object.assign(result, { restart: auto ? 'auto' : 'manual' });
});
route('POST', /^\/api\/backup$/, async () => update.backupWriting('manual'));
route('POST', /^\/api\/backup\/open$/, async () => {
  if (typeof hooks.openPath !== 'function') throw httpError(501, `Open this folder yourself: ${update.BACKUP_ROOT}`);
  fs.mkdirSync(update.BACKUP_ROOT, { recursive: true });
  await hooks.openPath(update.BACKUP_ROOT);
  return { ok: true };
});

// Streams the model's text back as one JSON object per line.
async function handleGenerate(req, res, m, body) {
  const p = getProject(m[1]);
  const ac = new AbortController();
  let finished = false;
  res.on('close', () => { if (!finished) ac.abort(); });
  const write = (obj) => { if (!res.writableEnded) res.write(JSON.stringify(obj) + '\n'); };
  let conn = null;
  try {
    const b = await build(p, body, { exact: true });
    conn = b.conn;
    if (conn.type === 'kobold' && !(b.info && b.info.running)) {
      const st = kobold.status().status;
      throw httpError(409, st === 'loading' ? 'The model is still loading. Try again once it says Ready.' : `KoboldCpp isn't running at ${conn.baseUrl}. Load a model in the Model tab.`);
    }
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/x-ndjson; charset=utf-8' }, CLEAN_HEADERS));
    write({ type: 'meta', breakdown: b.built.breakdown, truncated: b.built.truncated, lore: { included: b.lore.included, skipped: b.lore.skipped } });

    const inc = b.lore.included;
    const bd = b.built.breakdown;
    const report = [
      `This request carried ${inc.length} lore ${inc.length === 1 ? 'note' : 'notes'}${inc.length ? ` (${inc.map((i) => i.title).join(', ')})` : ''}`,
      `${bd.story} tokens of story${b.built.truncated ? ' with the earliest text left out' : ''}`,
      (store.loadConfig().globalInstructions || '').trim() ? `global instructions of ${prompt.estimateTokens(store.loadConfig().globalInstructions.trim())} tokens` : 'no global instructions',
      p.memory && p.memory.trim() ? `memory of ${prompt.estimateTokens(p.memory.trim())} tokens` : 'no memory',
      b.authorsNote.trim() ? `author's note "${b.authorsNote.trim()}"` : "no author's note",
      b.direction ? `direction "${b.direction}"` : 'no direction',
    ].join('; ') + '.';
    const gen = backends.generate({ conn, built: b.built, signal: ac.signal, report });
    const chat = b.built.style === 'chat';
    let started = false;
    let pending = '';
    let total = 0;
    let emitted = '';
    let finish = null;
    for (;;) {
      const step = await gen.next();
      if (step.done) { finish = step.value; break; }
      let text = step.value;
      if (!started) {
        // Decide what goes between the existing text and the first new word.
        pending += text;
        if (chat) pending = pending.replace(/^\s+/, '');
        else if (/[ \t]$/.test(b.story)) pending = pending.replace(/^[ \t]+/, '');
        if (!pending) continue;
        text = (chat ? prompt.joinerFor(b.story, pending[0]) : '') + pending;
        started = true;
      }
      total += text.length;
      emitted += text;
      write({ type: 'text', text });
    }
    if (!total && !ac.signal.aborted) {
      throw httpError(502, finish === 'length'
        ? 'The model used its whole reply length without writing any story text (thinking models can do this). Raise the reply length and try again.'
        : 'The model returned no text.');
    }
    // When the reply length runs out part-way through a sentence, say how much of
    // the text is whole sentences so the page can drop the dangling fragment.
    const done = { type: 'done', reason: finish || 'stop' };
    if (finish === 'length' && conn.trimIncomplete !== false) {
      const lead = emitted.length - emitted.trimStart().length;
      const end = prompt.lastSentenceEnd(emitted);
      if (end > lead && end < emitted.length) done.keep = end;
    }
    write(done);
  } catch (e) {
    if (ac.signal.aborted) {
      if (conn && conn.type === 'kobold') backends.koboldAbort(conn);
    } else if (!res.headersSent) {
      finished = true;
      return send(res, e.status || 500, { error: e.message });
    } else {
      let message = e.message;
      if (conn && conn.type === 'kobold') {
        // Give a crashed KoboldCpp a moment to be noticed, so the message can say so.
        await new Promise((r) => setTimeout(r, 500));
        koboldCache.at = 0;
        if (kobold.status().status === 'failed' || !(await backends.koboldInfo(conn)).running) message += ' KoboldCpp has stopped; reload the model in the Model tab.';
      }
      write({ type: 'error', message });
    }
  }
  finished = true;
  res.end();
}

// --- Server ----------------------------------------------------------------

function isLocal(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return false;
  const origin = req.headers.origin;
  if (origin) {
    try { if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)) return false; } catch (e) { return false; }
  }
  return true;
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, Object.assign({ 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }, CLEAN_HEADERS));
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://127.0.0.1');
    if (!isLocal(req)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('This app only answers requests from this computer.'); }
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      return serveStatic(req, res, decodeURIComponent(url.pathname));
    }
  } catch (e) {
    // A malformed address must never take the app down.
    if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('Bad request');
  }
  try {
    const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
    const gm = /^\/api\/projects\/(\w+)\/generate$/.exec(url.pathname);
    if (gm && req.method === 'POST') return await handleGenerate(req, res, gm, body);
    const em = /^\/api\/projects\/(\w+)\/editor$/.exec(url.pathname);
    if (em && req.method === 'POST') return await handleEditor(req, res, em, body);
    for (const r of routes) {
      const m = r.method === req.method && r.pattern.exec(url.pathname);
      if (m) return send(res, 200, await r.handler(m, body, url));
    }
    send(res, 404, { error: 'Not found.' });
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, Object.assign({ error: e.message || 'Something went wrong.' }, e.mtimeMs ? { conflict: true, mtimeMs: e.mtimeMs } : {}, e.gone ? { gone: true } : {}, e.changed ? { changed: true } : {}));
    else res.end();
  }
});

// The app runs inside its own shell (electron/main.js), which loads this file
// and shows the window. Run directly with `node server.js` it only serves, for
// the automated tests.
const EMBEDDED = process.env.WRITING_APP_EMBEDDED === '1';

if (EMBEDDED) {
  // The shell has no console, so keep what would have been printed.
  try {
    fs.mkdirSync(store.DATA_DIR, { recursive: true });
    const logFile = path.join(store.DATA_DIR, 'app.log');
    try { if (fs.statSync(logFile).size > 512 * 1024) fs.rmSync(logFile); } catch (e) { /* no log yet */ }
    for (const level of ['log', 'error']) {
      const original = console[level].bind(console);
      console[level] = (...a) => {
        original(...a);
        try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${a.map((x) => (x && x.stack) || String(x)).join(' ')}\n`); } catch (e) { /* logging is best effort */ }
      };
    }
  } catch (e) { /* carry on without a log file */ }
}

const URL_HERE = `http://127.0.0.1:${PORT}`;
let resolveReady;
let rejectReady;
const ready = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
ready.catch(() => {});

server.on('error', (e) => {
  if (EMBEDDED) return rejectReady(e); // the shell tells the user
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. The app is probably already running.` : e);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', async () => {
  console.log(`Writing App is serving at ${URL_HERE}`);
  try { fs.rmSync(path.join(store.DATA_DIR, 'window'), { recursive: true, force: true }); } catch (e) { /* browser profile left by an early version */ }
  try { await kobold.adopt(store.getConnection('kobold')); } catch (e) { /* start clean */ }
  resolveReady({ url: URL_HERE });
});

let closing = false;
function shutdown() {
  kobold.shutdown();
}
function quit() {
  if (closing) return;
  closing = true;
  shutdown();
  process.exit(0);
}
if (!EMBEDDED) {
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
  process.on('SIGHUP', quit);
}
process.on('exit', () => kobold.shutdown());
process.on('uncaughtException', (e) => { console.error('Unexpected error (the app keeps running):', e); });
process.on('unhandledRejection', (e) => { console.error('Unexpected error (the app keeps running):', e); });

module.exports = { ready, shutdown, port: PORT, hooks };
