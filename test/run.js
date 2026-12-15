'use strict';
// End-to-end checks against a stand-in KoboldCpp and stand-in cloud services.
// Run with: node test/run.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawn } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'writing-app-test-'));
const vaultDir = path.join(tmp, 'vault');
const modelsDir = path.join(tmp, 'models');
const dataDir = path.join(tmp, 'data');
const record = path.join(tmp, 'last-request.json');
const PORT = 18420;
const KPORT = 15001;
const base = `http://127.0.0.1:${PORT}`;

const write = (rel, text) => { const f = path.join(vaultDir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
write('Lore/Mara Venn.md', '---\naliases: [Mara, "Captain Venn"]\n---\nMara Venn commands the salvage tug [[Heron|the Heron]]. She lost two fingers at Kessa Deep.\n');
write('Lore/Heron.md', '---\naliases:\n  - the tug\nkeys: salvage tug\n---\nThe Heron is a forty-year-old salvage tug with a cracked keel.\n');
write('Lore/World Rules.md', '---\nlore: always\n---\nNo faster-than-light travel. Radio lag matters.\n');
write('Lore/Orrin.md', 'The Orrin are tall and do not sleep.\n');
write('Lore/Unused Place.md', 'A place nobody mentions.\n');
write('Lore/Big Note.md', 'Filler sentence about the old war. '.repeat(900));
write('Lore/.obsidian-ish/skip.md', 'hidden');
write('.obsidian/workspace.md', 'hidden');
write('Style.md', 'Write in close third person, past tense. Short paragraphs.');
write('Drafts/Chapter 1.md', '---\ntitle: Chapter 1\n---\nMara put her shoulder to the door.');
fs.mkdirSync(modelsDir, { recursive: true });
for (const f of ['alpha-12b.Q5.gguf', 'sub/beta-24b.Q4.gguf', 'sub/big-00001-of-00002.gguf', 'sub/big-00002-of-00002.gguf', 'sub/alpha-mmproj.gguf', 'broken.gguf', 'notes.txt']) {
  fs.mkdirSync(path.dirname(path.join(modelsDir, f)), { recursive: true });
  fs.writeFileSync(path.join(modelsDir, f), 'x'.repeat(10));
}

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok   ${name}`); } catch (e) { failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, url, body, headers) {
  const res = await fetch(base + url, { method, headers: Object.assign(body ? { 'Content-Type': 'application/json' } : {}, headers || {}), body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* plain text */ }
  return { status: res.status, json, text };
}
async function generate(pid, body, { abortAfterFirst } = {}) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/projects/${pid}/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
  if (!res.headers.get('content-type').includes('ndjson')) return { status: res.status, error: (await res.json()).error, text: '' };
  const events = [];
  let buf = '';
  const dec = new TextDecoder();
  try {
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line) events.push(JSON.parse(line));
      }
      if (abortAfterFirst && events.some((e) => e.type === 'text')) { ac.abort(); break; }
    }
  } catch (e) { if (!abortAfterFirst) throw e; }
  return { status: 200, events, text: events.filter((e) => e.type === 'text').map((e) => e.text).join(''), meta: events.find((e) => e.type === 'meta'), error: (events.find((e) => e.type === 'error') || {}).message };
}
async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting'); await sleep(150); }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };

// Stand-in cloud services.
const cloudLog = [];
const cloud = http.createServer((req, res) => {
  let s = '';
  req.on('data', (c) => (s += c));
  req.on('end', () => {
    const body = s ? JSON.parse(s) : {};
    cloudLog.push({ url: req.url, headers: req.headers, body });
    const sse = (lines) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(lines.join('')); };
    if (req.url === '/oai/chat/completions') {
      if ('temperature' in body) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'temperature'" } })); }
      return sse([': keep-alive\n\n', 'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n', 'data: {"choices":[{"delta":{"content":"She "}}]}\r\n\r\n', 'data: {"choices":[{"delta":{"content":"went in."},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n']);
    }
    if (req.url === '/oai/models') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'zeta/model' }, { id: 'acme/writer' }] })); }
    if (req.url === '/ant/messages') {
      return sse(['event: message_start\ndata: {"type":"message_start"}\n\n', 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Cold air "}}\n\n', 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"met her."}}\n\n', 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n']);
    }
    if (req.url.startsWith('/gh/') || req.url.startsWith('/dl/')) {
      const g = global.fakeGitHub || {};
      if (g.down) { res.writeHead(503); return res.end('{}'); }
      if (req.url === '/gh/repos/someone/writing-app') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ default_branch: 'trunk' })); }
      if (req.url === '/gh/repos/someone/writing-app/commits/trunk') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ sha: g.sha, commit: { message: g.message + '\n\nlonger description', committer: { date: '2026-12-20T10:00:00Z' } } })); }
      if (req.url === `/gh/repos/someone/writing-app/contents/package.json?ref=${g.sha}` && g.version) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ encoding: 'base64', content: Buffer.from(JSON.stringify({ name: 'writing-app', version: g.version })).toString('base64') })); }
      if (req.url === `/dl/someone/writing-app/tar.gz/${g.sha}`) { res.writeHead(200, { 'Content-Type': 'application/x-gzip' }); return res.end(g.tarball); }
      res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"message":"Not Found"}');
    }
    if (req.url === '/bad/chat/completions') { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'Invalid API key' } })); }
    res.writeHead(404); res.end('{}');
  });
});

(async () => {
  await new Promise((r) => cloud.listen(0, '127.0.0.1', r));
  const cloudBase = `http://127.0.0.1:${cloud.address().port}`;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT), WRITING_APP_DATA: dataDir, MOCK_RECORD: record, MOCK_DELAY: '15', SAMPLE_DELAY: '1' }), stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((r) => server.stdout.once('data', r));
  let pid;
  const mockExe = path.join(__dirname, 'mock-kobold.js');

  try {
    console.log('Vault and lore');
    await test('front matter forms are read', () => {
      const { parseFrontmatter, cleanBody } = require('../lib/vault');
      assert.deepStrictEqual(parseFrontmatter('---\naliases: [A, "B C"]\nkeys:\n  - d\nlore: Always\n---\nbody').meta, { keys: ['A', 'B C', 'd'], lore: 'always' });
      assert.strictEqual(parseFrontmatter('---\n---\nbody').body, 'body');
      assert.strictEqual(parseFrontmatter('no front matter --- here').body, 'no front matter --- here');
      assert.strictEqual(cleanBody('See [[Heron|the tug]] and [[Mara#Past]]. ![[map.png]] %%private%%'), 'See the tug and Mara.');
    });
    await test('requests from another site are refused', async () => {
      const status = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: PORT, path: '/api/state', headers: { Host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject));
      assert.strictEqual(status, 403);
      assert.strictEqual((await api('PUT', '/api/config', { theme: 'dark' }, { Origin: 'https://evil.example' })).status, 403);
    });
    await test('a project needs a real folder', async () => {
      assert.strictEqual((await api('POST', '/api/projects', { name: 'X', vaultPath: path.join(tmp, 'nope') })).status, 400);
      const r = await api('POST', '/api/projects', { name: 'Salvage', vaultPath: `"${vaultDir}"` });
      assert.strictEqual(r.status, 200);
      pid = r.json.project.id;
    });
    await test('notes are listed with aliases; hidden folders skipped', async () => {
      const { notes } = (await api('GET', `/api/projects/${pid}/notes`)).json;
      const rels = notes.map((n) => n.rel);
      assert.ok(rels.includes('Lore/Mara Venn.md') && rels.includes('Drafts/Chapter 1.md'));
      assert.ok(!rels.some((r) => r.includes('.obsidian')));
      assert.deepStrictEqual(notes.find((n) => n.title === 'Mara Venn').keys, ['Mara', 'Captain Venn']);
      assert.strictEqual(notes.find((n) => n.title === 'World Rules').state, 'always');
      assert.strictEqual(notes.find((n) => n.title === 'Orrin').state, 'keyword');
    });
    await test('document and instructions notes are kept out of lore', async () => {
      await api('PUT', `/api/projects/${pid}`, { documentPath: 'Drafts/Chapter 1.md', instructionsPath: 'Style.md', lorePatch: { 'Lore/Big Note.md': 'off' } });
      const { notes } = (await api('GET', `/api/projects/${pid}/notes`)).json;
      assert.ok(notes.find((n) => n.rel === 'Style.md').reserved && notes.find((n) => n.rel === 'Drafts/Chapter 1.md').reserved);
    });
    await test('keyword notes come in only when mentioned; always-on notes every time', async () => {
      let r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Nothing relevant here.', full: true })).json;
      assert.deepStrictEqual(r.lore.included.map((i) => i.title), ['World Rules']);
      assert.ok(r.text.startsWith('Write in close third person'));
      r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'The captain boarded the tug while the Orrins watched.', full: true })).json;
      assert.deepStrictEqual(r.lore.included.map((i) => i.title).sort(), ['Heron', 'Orrin', 'World Rules']);
      assert.strictEqual(r.lore.included.find((i) => i.title === 'Heron').trigger, 'the tug');
      assert.ok(r.text.includes('commands') === false && r.text.includes('do not sleep'));
      r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'x', direction: 'Captain Venn arrives' })).json;
      assert.ok(r.lore.included.some((i) => i.title === 'Mara Venn'), 'direction text also triggers lore');
    });
    await test('only recent text is scanned for keywords', async () => {
      await api('PUT', `/api/projects/${pid}`, { scanWords: 50 });
      const r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara spoke. ' + 'The rain went on and on. '.repeat(40) })).json;
      assert.ok(!r.lore.included.some((i) => i.title === 'Mara Venn'));
      await api('PUT', `/api/projects/${pid}`, { scanWords: 1000 });
    });
    await test('notes that do not fit the lore budget are reported, not silently dropped', async () => {
      await api('PUT', `/api/projects/${pid}`, { lorePatch: { 'Lore/Big Note.md': 'always' } });
      const r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'x' })).json;
      assert.ok(r.lore.skipped.some((s) => s.title === 'Big Note'));
      assert.ok(r.lore.included.some((s) => s.title === 'World Rules'));
      await api('PUT', `/api/projects/${pid}`, { lorePatch: { 'Lore/Big Note.md': 'off' } });
    });

    console.log('Document');
    await test('open, save, and catch edits made outside the app', async () => {
      const doc = (await api('GET', `/api/projects/${pid}/doc?path=${encodeURIComponent('Drafts/Chapter 1.md')}`)).json;
      assert.ok(doc.content.endsWith('door.'));
      const saved = await api('PUT', `/api/projects/${pid}/doc`, { path: 'Drafts/Chapter 1.md', content: doc.content + ' It held.', baseMtimeMs: doc.mtimeMs });
      assert.strictEqual(saved.status, 200);
      assert.ok(fs.readFileSync(path.join(vaultDir, 'Drafts/Chapter 1.md'), 'utf8').endsWith('It held.'));
      assert.strictEqual(fs.readdirSync(path.join(dataDir, 'backups', pid)).length, 1, 'a backup of the original is kept');
      await sleep(20);
      fs.writeFileSync(path.join(vaultDir, 'Drafts/Chapter 1.md'), 'edited in Obsidian');
      const clash = await api('PUT', `/api/projects/${pid}/doc`, { path: 'Drafts/Chapter 1.md', content: 'mine', baseMtimeMs: saved.json.mtimeMs });
      assert.strictEqual(clash.status, 409);
      assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'Drafts/Chapter 1.md'), 'utf8'), 'edited in Obsidian');
      assert.strictEqual((await api('PUT', `/api/projects/${pid}/doc`, { path: 'Drafts/Chapter 1.md', content: 'mine', baseMtimeMs: saved.json.mtimeMs, force: true })).status, 200);
    });
    await test('new documents; no writing outside the vault; Windows line endings kept', async () => {
      const made = await api('POST', `/api/projects/${pid}/doc`, { path: 'Drafts/Chapter 2' });
      assert.strictEqual(made.json.path, 'Drafts/Chapter 2.md');
      assert.strictEqual((await api('POST', `/api/projects/${pid}/doc`, { path: 'Drafts/Chapter 2' })).status, 409);
      assert.strictEqual((await api('PUT', `/api/projects/${pid}/doc`, { path: '../escape.md', content: 'x' })).status, 400);
      assert.strictEqual((await api('PUT', `/api/projects/${pid}/doc`, { path: 'Drafts/thing.txt', content: 'x' })).status, 400);
      assert.ok(!fs.existsSync(path.join(tmp, 'escape.md')));
      write('Drafts/crlf.md', 'one\r\ntwo');
      const d = (await api('GET', `/api/projects/${pid}/doc?path=${encodeURIComponent('Drafts/crlf.md')}`)).json;
      assert.strictEqual(d.content, 'one\ntwo');
      await api('PUT', `/api/projects/${pid}/doc`, { path: 'Drafts/crlf.md', content: 'one\ntwo\nthree', baseMtimeMs: d.mtimeMs });
      assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'Drafts/crlf.md'), 'utf8'), 'one\r\ntwo\r\nthree');
      await api('PUT', `/api/projects/${pid}`, { documentPath: 'Drafts/Chapter 1.md' });
    });

    console.log('KoboldCpp');
    await test('generating with nothing loaded explains what to do', async () => {
      await api('PUT', '/api/connections/kobold', { baseUrl: `http://localhost:${KPORT}`, exePath: mockExe, modelsDir, maxOutput: 300 });
      const g = await generate(pid, { story: 'Mara waited.' });
      assert.strictEqual(g.status, 409);
      assert.ok(/Load a model/.test(g.error));
    });
    let models;
    await test('model list: sub-folders included, split files once, projector files hidden', async () => {
      models = (await api('GET', '/api/connections/kobold/models')).json.models;
      assert.deepStrictEqual(models.map((m) => m.name), ['alpha-12b.Q5.gguf', 'broken.gguf', 'sub/beta-24b.Q4.gguf', 'sub/big-00001-of-00002.gguf']);
      assert.strictEqual(models.find((m) => m.name.includes('big')).sizeBytes, 20);
    });
    let firstPid;
    await test('load a model at a chosen context length', async () => {
      const r = await api('POST', '/api/kobold/load', { model: models[0].path, contextLength: 4096 });
      assert.strictEqual(r.json.status, 'loading');
      const st = await waitFor(async () => { const s = (await api('GET', '/api/kobold')).json; return s.status === 'ready' ? s : null; });
      assert.strictEqual(st.live.model, 'alpha-12b.Q5');
      assert.strictEqual(st.live.maxContext, 4096);
      if (process.platform !== 'win32') {
        firstPid = Number(require('child_process').execSync(`pgrep -f "mock-kobold.js --model ${models[0].path}"`).toString().trim().split('\n')[0]);
        assert.ok(alive(firstPid));
      }
    });
    await test('generation streams text, hides thinking, and starts a new paragraph', async () => {
      const g = await generate(pid, { story: 'Mara put her shoulder to the door.' });
      assert.strictEqual(g.error, undefined);
      assert.ok(g.text.startsWith('\n\nThe door gave way'), JSON.stringify(g.text.slice(0, 40)));
      assert.ok(!g.text.includes('think') && !g.text.includes('plan the scene'));
      assert.strictEqual(g.events[g.events.length - 1].type, 'done');
      const sent = JSON.parse(fs.readFileSync(record, 'utf8'));
      assert.strictEqual(sent.url, '/v1/chat/completions');
      assert.strictEqual(sent.body.max_tokens, 300);
      assert.ok(sent.body.messages[0].content.includes('close third person') && sent.body.messages[0].content.includes('Mara Venn commands'));
      assert.ok(sent.body.messages[1].content.includes('Mara put her shoulder to the door.'));
      assert.ok(g.meta.lore.included.some((i) => i.title === 'Mara Venn'));
    });
    await test('mid-sentence text continues on the same line', async () => {
      const g = await generate(pid, { story: 'Mara put her shoulder to' });
      assert.ok(g.text.startsWith(' The door'), JSON.stringify(g.text.slice(0, 20)));
    });
    await test('a long story is trimmed from the start so everything fits the context', async () => {
      const story = 'FIRST LINE OF THE BOOK.\n\n' + 'The rain went on and the pumps kept turning below deck.\n\n'.repeat(4000) + 'Mara reached the last door.';
      const g = await generate(pid, { story });
      assert.strictEqual(g.error, undefined);
      const sent = JSON.parse(fs.readFileSync(record, 'utf8'));
      const all = sent.body.messages.map((m) => m.content).join('');
      const tokens = Math.ceil(all.length / 3); // the stand-in counts 3 characters per token
      assert.ok(tokens + 300 <= 4096, `prompt ${tokens} + reply 300 must fit 4096`);
      assert.ok(tokens + 300 > 4096 * 0.85, `context should be well used, got ${tokens}`);
      assert.ok(all.includes('Mara reached the last door.') && !all.includes('FIRST LINE'));
      assert.ok(all.includes('Mara Venn commands'), 'lore survives trimming');
      assert.strictEqual(g.meta.truncated, true);
    });
    await test('plain continuation mode sends the story as raw text', async () => {
      await api('PUT', '/api/connections/kobold', { promptStyle: 'raw' });
      const g = await generate(pid, { story: 'Mara put her shoulder to the door.', direction: 'It opens.' });
      const sent = JSON.parse(fs.readFileSync(record, 'utf8'));
      assert.strictEqual(sent.url, '/v1/completions');
      assert.ok(sent.body.prompt.endsWith('Mara put her shoulder to the door.') && sent.body.prompt.includes("[Author's note: It opens.]"));
      assert.ok(g.text.startsWith(' The door'));
      await api('PUT', '/api/connections/kobold', { promptStyle: 'chat' });
    });
    await test('stopping mid-reply tells KoboldCpp to stop too', async () => {
      fs.rmSync(record + '.abort', { force: true });
      const g = await generate(pid, { story: 'Mara waited.' }, { abortAfterFirst: true });
      assert.ok(g.text.length > 0);
      await waitFor(() => fs.existsSync(record + '.abort'));
    });
    await test('switching models stops the old one and applies the new context length', async () => {
      await api('POST', '/api/kobold/load', { model: models[2].path, contextLength: 8192 });
      const st = await waitFor(async () => { const s = (await api('GET', '/api/kobold')).json; return s.status === 'ready' ? s : null; });
      assert.strictEqual(st.live.model, 'beta-24b.Q4');
      assert.strictEqual(st.live.maxContext, 8192);
      if (firstPid) assert.ok(!alive(firstPid), 'previous KoboldCpp process is gone');
      assert.strictEqual((await api('GET', '/api/state')).json.config.connections[0].contextLength, 8192);
    });
    await test('a model that fails to load reports why', async () => {
      await api('POST', '/api/kobold/load', { model: models[1].path, contextLength: 4096 });
      const st = await waitFor(async () => { const s = (await api('GET', '/api/kobold')).json; return s.status === 'failed' ? s : null; });
      assert.ok(/exited while loading/.test(st.error));
      assert.ok(st.log.some((l) => /not a valid GGUF/.test(l)));
    });
    await test('stop unloads', async () => {
      await api('POST', '/api/kobold/load', { model: models[0].path, contextLength: 4096 });
      await waitFor(async () => (await api('GET', '/api/kobold')).json.status === 'ready');
      await api('POST', '/api/kobold/stop');
      const s = (await api('GET', '/api/kobold')).json;
      assert.strictEqual(s.status, 'stopped');
      assert.strictEqual(s.live.running, false);
    });

    console.log('Cloud services');
    await test('API keys are stored but never sent back to the page', async () => {
      await api('PUT', '/api/connections/openrouter', { baseUrl: `${cloudBase}/oai`, apiKey: 'sk-test-SECRET1234', model: 'acme/writer' });
      const s = await api('GET', '/api/state');
      assert.ok(!s.text.includes('SECRET'));
      const c = s.json.config.connections.find((x) => x.id === 'openrouter');
      assert.ok(c.hasKey && c.keyHint === '1234');
    });
    await test('OpenAI-style service: model list, key sent, rejected setting retried without it', async () => {
      assert.deepStrictEqual((await api('GET', '/api/connections/openrouter/models')).json.models.map((m) => m.name), ['acme/writer', 'zeta/model']);
      await api('PUT', '/api/config', { active: 'openrouter' });
      cloudLog.length = 0;
      const g = await generate(pid, { story: 'Mara put her shoulder to the door.' });
      assert.strictEqual(g.text, '\n\nShe went in.');
      const calls = cloudLog.filter((c) => c.url === '/oai/chat/completions');
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(calls[1].headers.authorization, 'Bearer sk-test-SECRET1234');
      assert.strictEqual(calls[1].body.max_tokens, 500);
      assert.ok(!('temperature' in calls[1].body) && calls[1].body.model === 'acme/writer');
    });
    await test('Anthropic-style service', async () => {
      await api('PUT', '/api/connections/anthropic', { baseUrl: `${cloudBase}/ant`, apiKey: 'ant-key', model: 'some-model' });
      await api('PUT', '/api/config', { active: 'anthropic' });
      cloudLog.length = 0;
      const g = await generate(pid, { story: 'Mara put her shoulder to the door.' });
      assert.strictEqual(g.text, '\n\nCold air met her.');
      const call = cloudLog[0];
      assert.strictEqual(call.headers['x-api-key'], 'ant-key');
      assert.ok(call.headers['anthropic-version'] && call.body.system.includes('close third person') && call.body.messages[0].role === 'user' && call.body.max_tokens === 500);
    });
    await test('a refused key is reported in plain words', async () => {
      await api('PUT', '/api/connections/openai', { baseUrl: `${cloudBase}/bad`, apiKey: 'nope', model: 'm' });
      await api('PUT', '/api/config', { active: 'openai' });
      const g = await generate(pid, { story: 'x' });
      assert.ok(/OpenAI answered 401: Invalid API key/.test(g.error), g.error);
      await api('PUT', '/api/config', { active: 'kobold' });
    });
    await test('too little context for the lore is explained', async () => {
      await api('PUT', '/api/connections/openai', { contextLength: 600, maxOutput: 500 });
      await api('PUT', '/api/config', { active: 'openai' });
      const r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara waited.' })).json;
      assert.ok(/leaves no room for the story/.test(r.error), JSON.stringify(r));
    });

    // ------------------------------------------------------------------ round two
    const raw = (pathname, method = 'GET', bodyText, b = PORT) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: b, path: pathname, method, headers: bodyText ? { 'Content-Type': 'application/json' } : {} }, (r) => { let t = ''; r.on('data', (c) => (t += c)); r.on('end', () => resolve({ status: r.statusCode, text: t })); });
      req.on('error', reject);
      if (bodyText) req.write(bodyText);
      req.end();
    });
    const procs = (pattern) => { try { return require('child_process').execFileSync('pgrep', ['-f', pattern]).toString().trim().split('\n').filter(Boolean).map(Number); } catch (e) { return []; } };
    await api('PUT', '/api/connections/openai', { contextLength: 32000 });
    await api('PUT', '/api/config', { active: 'kobold' });
    const linux = process.platform === 'linux';

    console.log('Odd input');
    await test('a malformed address or body does not take the app down', async () => {
      assert.strictEqual((await raw('/%E0%A4%A')).status, 400);
      assert.strictEqual((await raw('/..%2f..%2fserver.js')).status, 404);
      assert.strictEqual((await raw('/api/config', 'PUT', '[]')).status, 400);
      assert.strictEqual((await raw('/api/config', 'PUT', 'null')).status, 400);
      assert.strictEqual((await raw('/api/config', 'PUT', '{"theme":')).status, 400);
      assert.strictEqual((await raw(`/api/projects/${pid}/doc?path=${encodeURIComponent('a\0b.md')}`)).status, 400);
      assert.strictEqual((await raw(`/api/projects/${pid}/doc`)).status, 400);
      assert.strictEqual((await api('GET', '/api/state')).status, 200);
    });
    await test('front matter: quoted commas, Windows line endings, unrelated keys', () => {
      const { parseFrontmatter } = require('../lib/vault');
      assert.deepStrictEqual(parseFrontmatter('---\r\naliases: ["Venn, Mara", Mara, \'the captain\']\r\ntags: [a, b]\r\ncssclass: wide\r\n---\r\nbody').meta.keys, ['Venn, Mara', 'Mara', 'the captain']);
      assert.deepStrictEqual(parseFrontmatter('---\naliases:\nlore: "keyword"\n---\nx').meta, { keys: [], lore: 'keyword' });
      assert.strictEqual(parseFrontmatter('---\nlore: sometimes\n---\nx').meta.lore, null);
      assert.strictEqual(parseFrontmatter('---\nnever closed\nbody').body, '---\nnever closed\nbody');
    });
    await test('keywords: typographic apostrophes, symbols, accents, dashes, no partial words', () => {
      const { lastMatch } = require('../lib/prompt');
      assert.ok(lastMatch('She drew Mara’s Knife.', "Mara's Knife") >= 0);
      assert.ok(lastMatch('aboard the C++ (ship) again', 'C++ (ship)') >= 0);
      assert.ok(lastMatch('the well–known Élan', 'well-known') >= 0 && lastMatch('VOILÀ ÉLAN!', 'élan') >= 0);
      assert.strictEqual(lastMatch('a marathon of maras', 'Mara'), 14);
      assert.strictEqual(lastMatch('Marathon', 'Mara'), -1);
      assert.strictEqual(lastMatch('I saw it', 'I'), -1, 'one-letter names are ignored');
      assert.ok(lastMatch('the Iron\n  Gate', 'Iron Gate') >= 0, 'line breaks inside a name');
    });
    await test('awkward notes in the vault: odd names, same title twice, empty notes', async () => {
      write('Lore/C++ (ship).md', 'A ship with an unfortunate name.');
      write("Lore/Mara's Knife.md", 'A short blade.');
      write('Elsewhere/Orrin.md', 'A second note that shares a title.');
      write('Lore/Empty.md', '---\nlore: always\n---\n');
      write('Lore/<img src=x onerror=alert(1)>.md', 'A hostile file name.');
      const { notes } = (await api('GET', `/api/projects/${pid}/notes?fresh=1`)).json;
      assert.ok(notes.find((n) => n.title === 'Empty').empty);
      const r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara’s Knife lay on the deck of the C++ (ship). The Orrin said nothing.' })).json;
      const titles = r.lore.included.map((i) => i.title);
      for (const t of ['C++ (ship)', "Mara's Knife"]) assert.ok(titles.includes(t), `${t} should be in: ${titles}`);
      assert.strictEqual(r.lore.included.filter((i) => i.title === 'Orrin').length, 2);
      assert.ok(!titles.includes('Empty') && !r.lore.skipped.some((x) => x.title === 'Empty'));
    });
    await test('a vault with 1,500 notes stays quick', async () => {
      const big = path.join(tmp, 'bigvault');
      for (let i = 0; i < 1500; i++) { const f = path.join(big, `Folder ${i % 30}`, `Entity ${i}.md`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `---\naliases: [Alias${i}, "Other ${i}"]\n---\nNote ${i} body text. `.repeat(3)); }
      const bp = (await api('POST', '/api/projects', { name: 'Big', vaultPath: big })).json.project.id;
      const story = 'Entity 7 met Alias1203 by the gate. '.repeat(400);
      let t = Date.now();
      let r = (await api('POST', `/api/projects/${bp}/preview`, { story })).json;
      const first = Date.now() - t;
      t = Date.now();
      r = (await api('POST', `/api/projects/${bp}/preview`, { story })).json;
      const second = Date.now() - t;
      assert.deepStrictEqual(r.lore.included.map((i) => i.title).sort(), ['Entity 1203', 'Entity 7']);
      assert.ok(first < 4000 && second < 500, `first ${first} ms, repeat ${second} ms`);
      console.log(`       (first look ${first} ms, repeat ${second} ms)`);
      await api('DELETE', `/api/projects/${bp}`);
      await api('PUT', '/api/config', { activeProject: pid });
    });
    await test('a vault folder that disappears is reported, not fatal', async () => {
      const gone = path.join(tmp, 'gonevault');
      fs.mkdirSync(gone);
      const gp = (await api('POST', '/api/projects', { name: 'Gone', vaultPath: gone })).json.project.id;
      fs.rmSync(gone, { recursive: true });
      const n = await api('GET', `/api/projects/${gp}/notes?fresh=1`);
      assert.strictEqual(n.status, 400);
      assert.ok(/can't be found/.test(n.json.error));
      await sleep(2100);
      assert.ok(/can't be found/.test((await api('POST', `/api/projects/${gp}/preview`, { story: 'x' })).json.error));
      await api('DELETE', `/api/projects/${gp}`);
      await api('PUT', '/api/config', { activeProject: pid });
    });
    await test('file names Windows would reject are refused with a reason', async () => {
      for (const name of ['a:b', 'what?', 'CON', 'Drafts/nul.md', 'trailing.', 'x/../../y', ' ']) {
        const r = await api('POST', `/api/projects/${pid}/doc`, { path: name });
        assert.strictEqual(r.status, 400, `${name} -> ${r.status}`);
      }
      assert.ok(!fs.existsSync(path.join(tmp, 'y.md')));
    });
    await test('a document deleted outside the app is not silently recreated', async () => {
      await api('POST', `/api/projects/${pid}/doc`, { path: 'Drafts/Doomed' });
      const d = (await api('GET', `/api/projects/${pid}/doc?path=${encodeURIComponent('Drafts/Doomed.md')}`)).json;
      fs.rmSync(path.join(vaultDir, 'Drafts/Doomed.md'));
      assert.strictEqual((await api('GET', `/api/projects/${pid}/doc/stat?path=${encodeURIComponent('Drafts/Doomed.md')}`)).json.mtimeMs, null);
      const r = await api('PUT', `/api/projects/${pid}/doc`, { path: 'Drafts/Doomed.md', content: 'text', baseMtimeMs: d.mtimeMs });
      assert.ok(r.status === 409 && r.json.gone === true);
      assert.ok(!fs.existsSync(path.join(vaultDir, 'Drafts/Doomed.md')));
      assert.strictEqual((await api('PUT', `/api/projects/${pid}/doc`, { path: 'Drafts/Doomed.md', content: 'text', baseMtimeMs: d.mtimeMs, force: true })).status, 200);
      await api('PUT', `/api/projects/${pid}`, { documentPath: 'Drafts/Chapter 1.md' });
    });
    await test('color schemes: Claude accepted, unknown ignored', async () => {
      assert.strictEqual((await api('PUT', '/api/config', { theme: 'claude' })).json.config.theme, 'claude');
      assert.strictEqual((await api('PUT', '/api/config', { theme: 'claude-dark' })).json.config.theme, 'claude-dark');
      assert.strictEqual((await api('PUT', '/api/config', { theme: 'hotdog' })).json.config.theme, 'claude-dark');
    });

    console.log("Memory and author's note");
    await test('memory goes ahead of the lore; the note sits beside the newest text', async () => {
      await api('PUT', '/api/config', { active: 'kobold' });
      await api('PUT', '/api/connections/kobold', { contextLength: 4096, maxOutput: 300 });
      await api('PUT', `/api/projects/${pid}`, { memory: 'Mara is left-handed.\nThe Heron leaks.', authorsNote: 'Keep it tense.\nNo rescue.' });
      const r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara waited.\n\nThe pump ran on.', direction: 'She opens the door.', full: true })).json;
      const t = r.text;
      assert.ok(t.indexOf('# Memory') > 0 && t.indexOf('# Memory') < t.indexOf('# Reference notes'));
      assert.ok(t.includes('Mara is left-handed.\nThe Heron leaks.'));
      assert.ok(t.indexOf("Author's note, to keep in mind while writing: Keep it tense. No rescue.") > t.indexOf('The pump ran on.'));
      assert.ok(t.includes('She opens the door.'));
      assert.ok(r.breakdown.memory >= 10, JSON.stringify(r.breakdown));
      assert.strictEqual((await api('GET', '/api/state')).json.projects.find((p) => p.id === pid).authorsNote, 'Keep it tense.\nNo rescue.');
    });
    await test('global instructions lead every request, in every project, ahead of the project\'s own', async () => {
      const before = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara waited.', full: true })).json;
      assert.ok(before.text.startsWith('Write in close third person'), 'with none set, the project note comes first');
      const saved = (await api('PUT', '/api/config', { globalInstructions: '  GLOBAL-RULE: verbs carry the weight.\nNo single-line narration paragraphs.  ' })).json.config;
      assert.ok(saved.globalInstructions.includes('GLOBAL-RULE'));
      const r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara waited.', full: true })).json;
      assert.ok(r.text.startsWith('GLOBAL-RULE: verbs carry the weight.\nNo single-line narration paragraphs.\n\nWrite in close third person'), JSON.stringify(r.text.slice(0, 120)));
      assert.ok(r.text.indexOf('GLOBAL-RULE') < r.text.indexOf('# Memory') && r.text.indexOf('# Memory') < r.text.indexOf('Mara waited.'), 'it sits outside the story');
      assert.ok(r.breakdown.instructions > before.breakdown.instructions + 8, 'and is counted in the instructions figure');
      // A second project with no instructions note of its own still gets it, followed by the built-in ones.
      const p2 = (await api('POST', '/api/projects', { name: 'Second', vaultPath: vaultDir })).json.project.id;
      const r2 = (await api('POST', `/api/projects/${p2}/preview`, { story: 'x', full: true })).json;
      assert.ok(r2.text.startsWith('GLOBAL-RULE') && r2.text.includes('You are co-writing a piece of fiction'));
      await api('DELETE', `/api/projects/${p2}`);
      await api('PUT', '/api/config', { activeProject: pid });
      await api('PUT', '/api/connections/kobold', { promptStyle: 'raw' });
      assert.ok((await api('POST', `/api/projects/${pid}/preview`, { story: 'One.', full: true })).json.text.startsWith('GLOBAL-RULE'), 'plain-continuation mode too');
      await api('PUT', '/api/connections/kobold', { promptStyle: 'chat' });
      assert.ok((await api('GET', '/api/state')).json.config.globalInstructions.includes('GLOBAL-RULE'), 'it is remembered');
      await api('PUT', '/api/config', { globalInstructions: '' });
      assert.ok((await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara waited.', full: true })).json.text.startsWith('Write in close third person'), 'clearing it removes it');
    });
    await test("in plain-continuation mode the note is placed just above the last paragraph", async () => {
      await api('PUT', '/api/connections/kobold', { promptStyle: 'raw' });
      const t = (await api('POST', `/api/projects/${pid}/preview`, { story: 'One.\n\nTwo.\n\nThree.', full: true })).json.text;
      assert.ok(t.endsWith("Two.\n\n[Author's note: Keep it tense. No rescue.]\n\nThree."), JSON.stringify(t.slice(-80)));
      assert.ok(t.includes('# Memory'));
      await api('PUT', '/api/connections/kobold', { promptStyle: 'chat' });
    });
    await test("a name in the author's note pulls in its lore; a name in memory does not", async () => {
      await api('PUT', `/api/projects/${pid}`, { authorsNote: 'They head for the Unused Place.', memory: 'Kessa is far away. Heron is docked.' });
      const r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'x' })).json;
      assert.ok(r.lore.included.some((i) => i.title === 'Unused Place'));
      assert.ok(!r.lore.included.some((i) => i.title === 'Heron'));
    });
    await test('memory survives trimming of a long story and is counted', async () => {
      await api('PUT', `/api/projects/${pid}`, { memory: 'MEMORY-MARKER stays put.', authorsNote: 'NOTE-MARKER stays too.' });
      const r = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Filler sentence here. '.repeat(3000) + 'THE END', full: true })).json;
      assert.ok(r.truncated && r.text.includes('MEMORY-MARKER') && r.text.includes('NOTE-MARKER') && r.text.includes('THE END'));
      assert.ok(r.breakdown.used <= r.breakdown.context);
      await api('PUT', `/api/projects/${pid}`, { memory: '', authorsNote: '' });
      assert.strictEqual((await api('POST', `/api/projects/${pid}/preview`, { story: 'x', full: true })).json.text.includes('# Memory'), false);
    });

    console.log('KoboldCpp under stress');
    await test('two loads fired at once leave exactly one KoboldCpp running', async () => {
      const a = api('POST', '/api/kobold/load', { model: models[0].path, contextLength: 4096 });
      const b2 = api('POST', '/api/kobold/load', { model: models[2].path, contextLength: 4096 });
      await Promise.all([a, b2]);
      const st = await waitFor(async () => { const s = (await api('GET', '/api/kobold')).json; return s.status === 'ready' ? s : null; });
      assert.strictEqual(st.live.model, 'beta-24b.Q4');
      if (linux) assert.strictEqual(procs(`mock-kobold.js --model ${modelsDir}`).length, 1);
    });
    await test('starting from an empty page with only a direction', async () => {
      const g = await generate(pid, { story: '', direction: 'Open on the ice.' });
      assert.strictEqual(g.error, undefined);
      assert.ok(g.text.startsWith('The door'), JSON.stringify(g.text.slice(0, 20)));
      const sent = JSON.parse(fs.readFileSync(record, 'utf8'));
      assert.ok(/Write the opening of the story\. Follow this direction from the author: Open on the ice\./.test(sent.body.messages[1].content));
    });
    await test('the reply limit is a ceiling: a direction sets its own length, and plain Continue aims for the usual passage', async () => {
      const was = (await api('GET', '/api/state')).json.config.connections.find((c) => c.id === 'kobold');
      const sentTask = () => { const b = JSON.parse(fs.readFileSync(record, 'utf8')).body; return { task: b.messages[1].content.split('# Your task\n')[1], max: b.max_tokens }; };
      try {
        await api('PUT', '/api/connections/kobold', { maxOutput: 1500 });
        const plain = await generate(pid, { story: 'Mara waited.' });
        assert.strictEqual(plain.error, undefined);
        let s = sentTask();
        assert.strictEqual(s.max, 1500, 'the model is still allowed the full limit');
        assert.ok(/Write only the new text\. Write about 300 words\. /.test(s.task), s.task);
        assert.ok(!/1,?050/.test(s.task), 'the limit is not handed to the model as a length to reach');
        await generate(pid, { story: 'Mara waited.', direction: 'Rewrite this: she opens the hatch and goes in.' });
        s = sentTask();
        assert.ok(/Let the direction set the length: write what it asks for and stop as soon as that is written/.test(s.task), s.task);
        assert.ok(/If it leaves the length open, write about 300 words\. Never pad[^.]*; the most there is room for is about 1050 words\./.test(s.task), s.task);
        assert.ok(!/Write about \d+ words\./.test(s.task));
        assert.strictEqual((await api('PUT', '/api/connections/kobold', { passageWords: 620 })).status, 200);
        await generate(pid, { story: 'Mara waited.' });
        assert.ok(/Write about 620 words\. /.test(sentTask().task));
        await api('PUT', '/api/connections/kobold', { maxOutput: 200 });
        await generate(pid, { story: 'Mara waited.', direction: 'They go in.' });
        s = sentTask();
        assert.ok(/write about 140 words\. Never pad or carry on past what was asked to fill space\./.test(s.task), `the usual length never exceeds the limit: ${s.task}`);
      } finally {
        await api('PUT', '/api/connections/kobold', { maxOutput: was.maxOutput, passageWords: 300 });
      }
    });
    await test('a long direction with paragraphs reaches the model whole, set apart from the task', async () => {
      const para = (n) => `Draft part ${n}: ` + 'she went down the ladder and it was dark and she kept going. '.repeat(26).trim();
      const direction = `Rewrite this in the story's voice:\r\n\r\n${para(1)}\r\n\r\n${para(2)}\r\n\r\n${para(3)}`;
      const whole = direction.replace(/\r\n/g, '\n');
      assert.ok(whole.length > 4500, 'longer than the old 4,000-character cut-off');
      const pre = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara waited.', direction })).json;
      assert.ok(pre.breakdown.direction > 800, `counted in the context: ${pre.breakdown.direction}`);
      assert.ok(pre.breakdown.used >= pre.breakdown.direction + pre.breakdown.reply);
      const g = await generate(pid, { story: 'Mara waited.', direction });
      assert.strictEqual(g.error, undefined);
      const task = JSON.parse(fs.readFileSync(record, 'utf8')).body.messages[1].content;
      assert.ok(task.includes(`\n-----\n${whole}\n-----\n`), 'every paragraph, between its two lines of dashes');
      assert.ok(task.includes(`${para(3)}\n-----`), 'the last paragraph is not cut off');
      assert.ok(!task.includes('Follow this direction from the author:'), 'not squeezed into the one-line form');
      assert.ok(/Write only the new text[\s\S]*End on a complete sentence/.test(task.slice(task.indexOf(para(3)))), 'the closing rules still come last');
    });
    await test('a direction is never cut quietly: past the limit it is refused with the reason', async () => {
      const r = await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara waited.', direction: 'x'.repeat(100001) });
      assert.ok(/100,001 characters/.test(r.json.error), JSON.stringify(r.json).slice(0, 200));
      const g = await generate(pid, { story: 'Mara waited.', direction: 'x'.repeat(100001) });
      assert.ok(/100,001 characters/.test(g.error || ''), JSON.stringify(g).slice(0, 200));
      const built = await require('../lib/prompt.js').assemble({ instructions: 'i', story: 'Mara waited. '.repeat(50), direction: 'word '.repeat(4000), ctx: 4096, maxOutput: 300, style: 'chat' }).then(() => null, (e) => e);
      assert.ok(built && /your direction \([\d,]+ tokens of it\)[\s\S]*shorten the direction/.test(built.message), built && built.message);
    });
    await test('text cut in the middle of an emoji is repaired before sending', async () => {
      const g = await generate(pid, { story: '\udc00Mara waited.' });
      assert.strictEqual(g.error, undefined);
      assert.ok(!/[\udc00-\udfff]/.test(JSON.parse(fs.readFileSync(record, 'utf8')).body.messages[1].content.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '')));
    });
    await test('a reply cut off by the length limit is tidied to whole sentences', async () => {
      const { lastSentenceEnd } = require('../lib/prompt');
      const cases = [['He ran. She', 7], ['"Go," she said. "Now', 15], ['He stopped\u2014', -1], ['"Wait\u2014" He', 7], ['Really?! "Yes."  And then', 15], ['one long clause with no end', -1], ['Done.', 5], ['It faded\u2026 and', 9], ['*She left.* Then', 11]];
      for (const [text, want] of cases) assert.strictEqual(lastSentenceEnd(text), want, JSON.stringify(text));
      const g = await generate(pid, { story: 'CUT SHORT. Mara waited.' });
      assert.strictEqual(g.error, undefined);
      const done = g.events[g.events.length - 1];
      assert.strictEqual(done.reason, 'length');
      assert.ok(!/[.!?]$/.test(g.text.trim()), 'the stream itself ended mid-sentence: ' + JSON.stringify(g.text.slice(-30)));
      assert.strictEqual(g.text.slice(0, done.keep), '\n\nThe door gave way under her shoulder.');
      await api('PUT', '/api/connections/kobold', { trimIncomplete: false });
      const raw2 = await generate(pid, { story: 'CUT SHORT. Mara waited.' });
      assert.strictEqual(raw2.events[raw2.events.length - 1].keep, undefined, 'switched off, the fragment is left alone');
      await api('PUT', '/api/connections/kobold', { trimIncomplete: true });
      const whole = await generate(pid, { story: 'Mara waited.' });
      assert.strictEqual(whole.events[whole.events.length - 1].keep, undefined, 'a reply that ended by itself is never trimmed');
    });
    await test('the closing instruction asks for a clean stop without wrapping the scene up', async () => {
      const t = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara waited.', full: true })).json.text;
      assert.ok(/End on a complete sentence with the scene still in progress: don't conclude it/.test(t.slice(t.indexOf('# Your task'))));
      assert.ok(!/standing rules/.test(t));
      await api('PUT', '/api/config', { globalInstructions: 'RULES' });
      const t2 = (await api('POST', `/api/projects/${pid}/preview`, { story: 'Mara waited.', full: true })).json.text;
      assert.ok(/Keep to the author's standing rules given at the start\.$/.test(t2.trim()), 'with global instructions set, the last line points back at them');
      await api('PUT', '/api/config', { globalInstructions: '' });
    });
    await test('a model that only thinks and never writes is explained', async () => {
      const g = await generate(pid, { story: 'Mara waited. THINK FOREVER' });
      assert.ok(/returned no text/.test(g.error), g.error);
    });
    await test('KoboldCpp dying mid-reply: clear message, text so far kept, app still up', async () => {
      const g = await generate(pid, { story: 'Mara waited. CRASH NOW' });
      assert.ok(g.text.length > 0, 'the words received before the crash are kept');
      assert.ok(/dropped part-way/.test(g.error) && /reload the model/.test(g.error), g.error);
      const s = (await api('GET', '/api/kobold')).json;
      assert.strictEqual(s.status, 'failed');
      assert.ok(/stopped unexpectedly/.test(s.error));
      assert.ok(/Load a model|isn't running/.test((await generate(pid, { story: 'again' })).error));
    });

    console.log('The editor');
    const Changes = require('../public/changes.js');
    const edit = async (id, body) => {
      const res = await fetch(`${base}/api/projects/${id}/editor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.headers.get('content-type').includes('ndjson')) return { status: res.status, error: (await res.json()).error };
      const events = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      return { status: 200, events, meta: events.find((e) => e.type === 'meta'), text: events.filter((e) => e.type === 'text').map((e) => e.text).join(''), error: (events.find((e) => e.type === 'error') || {}).message };
    };
    const applyChange = (id, body) => api('POST', `/api/projects/${id}/lore/apply`, body);
    const noteText = (rel) => fs.readFileSync(path.join(vaultDir, rel), 'utf8');
    await test('proposed changes are read out of a reply, even a sloppy one', () => {
      const r = Changes.parseChanges('Two things:\n\n=== CHANGE ===\nnote: Characters\\Mara\naction: Update\nwhy: fingers\n--- content ---\n---\naliases: [M]\n---\nBody.\n=== END ===\nbetween\n== change ==\n**note:** `Places/Heron.md`\n**action**: add\n-- Content --\n```\n- fact\n```\n== end ==\n=== CHANGE ===\naction: create\n--- content ---\nno note named\n=== END ===\n=== CHANGE ===\nnote: Cut.md\naction: create\n--- content ---\nran out of');
      assert.deepStrictEqual(r.changes.map((c) => [c.note, c.action, c.incomplete]), [['Characters/Mara.md', 'update', false], ['Places/Heron.md', 'append', false], ['Cut.md', 'create', true]]);
      assert.strictEqual(r.changes[0].content, '---\naliases: [M]\n---\nBody.');
      assert.strictEqual(r.changes[1].content, '- fact');
      assert.deepStrictEqual([r.text, r.unreadable], ['Two things:\n\nbetween', 1]);
      assert.strictEqual(Changes.parseChanges('Nothing needs changing.').changes.length, 0);
      assert.strictEqual(Changes.resultOf({ action: 'update', content: 'New body.' }, '---\naliases: [A]\n---\nOld.\n'), '---\naliases: [A]\n---\nNew body.\n', 'front matter survives a rewrite that left it out');
      assert.strictEqual(Changes.resultOf({ action: 'append', content: '- more' }, 'Old.\n'), 'Old.\n\n- more\n');
      assert.strictEqual(Changes.diffLines('a\nb\nc\n', 'a\nB\nc\nd\n').map((d) => d.type[0] + d.line).join(' '), 'sa db aB sc ad');
      assert.ok(/approved it/.test(Changes.forHistory({ prose: 'x', changes: [{ action: 'update', note: 'N.md', status: 'approved' }] })));
    });
    await test('the editor has its own model and context length, separate from writing', async () => {
      const before = (await api('GET', '/api/state')).json.config.connections[0];
      await api('PUT', '/api/config', { active: 'kobold' });
      await api('POST', '/api/kobold/load', { model: models[0].path, contextLength: 8192, role: 'editor' });
      await waitFor(async () => (await api('GET', '/api/kobold')).json.status === 'ready');
      const k = (await api('GET', '/api/state')).json.config.connections[0];
      assert.deepStrictEqual([k.editorModel, k.editorContextLength], [models[0].path, 8192]);
      assert.deepStrictEqual([k.lastModel, k.contextLength], [before.lastModel, before.contextLength], 'the writing model and its context are left as they were');
    });
    let editorReply;
    await test('the editor is sent the notes as written, the story, and the conversation; nothing else', async () => {
      await api('PUT', `/api/projects/${pid}`, { memory: 'The pump matters.', lorePatch: { 'Lore/Unused Place.md': 'off' } });
      await api('PUT', '/api/config', { globalInstructions: 'HOUSE-RULE: verbs first.' });
      const g = await edit(pid, { story: '---\ntitle: x\n---\nMara boarded the tug at dawn.', messages: [{ role: 'user', content: 'ZEBRA-MARKER What do you make of the tug?' }] });
      assert.strictEqual(g.error, undefined);
      editorReply = g.text;
      const sent = JSON.parse(fs.readFileSync(record, 'utf8')).body;
      assert.deepStrictEqual(sent.messages.map((m) => m.role), ['system', 'user']);
      const sys = sent.messages[0].content;
      assert.ok(sys.startsWith("You are the author's editor and continuity keeper") && sys.includes('=== CHANGE ===') && sys.includes('HOUSE-RULE: verbs first.') && sys.includes('The pump matters.'));
      assert.ok(sys.includes('----- NOTE: Lore/Mara Venn.md -----\n---\naliases: [Mara, "Captain Venn"]\n---\nMara Venn commands the salvage tug [[Heron|the Heron]].'), 'front matter and links are shown untouched');
      assert.ok(sys.includes('Mara boarded the tug at dawn.') && !sys.includes('title: x'), "the document's own front matter is left out");
      assert.ok(sys.includes('(document: Drafts/Chapter 1.md)'));
      assert.ok(g.meta.shown.includes('Lore/Heron.md') && !g.meta.shown.includes('Lore/Unused Place.md') && !g.meta.shown.includes('Drafts/Chapter 1.md') && !g.meta.shown.includes('Style.md'));
      assert.ok(sys.includes('- Lore/Unused Place.md'), 'a switched-off note is listed by name only');
      assert.strictEqual(sent.max_tokens, 4000);
      assert.ok(g.meta.breakdown.used <= 8192);
      await api('PUT', '/api/config', { globalInstructions: '' });
    });
    await test('naming a switched-off note brings it in; earlier turns are passed along', async () => {
      const g = await edit(pid, { story: 'x', messages: [{ role: 'assistant', content: 'stray opening' }, { role: 'user', content: 'first' }, { role: 'assistant', content: 'second' }, { role: 'user', content: 'Check the Unused Place note.' }] });
      assert.ok(g.meta.shown.includes('Lore/Unused Place.md'));
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(record, 'utf8')).body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
      assert.strictEqual((await edit(pid, { story: 'x', messages: [] })).status, 400);
      assert.strictEqual((await edit(pid, { story: 'x', messages: [{ role: 'assistant', content: 'only me' }] })).status, 400);
    });
    let proposals;
    await test("the editor's reply yields the changes it proposed; the vault is untouched until one is approved", async () => {
      const heronBefore = noteText('Lore/Heron.md');
      const r = Changes.parseChanges(editorReply);
      proposals = r.changes;
      assert.ok(r.text.startsWith("The tug is described two ways. I've come up with 3 changes:") && r.text.endsWith('Tell me which you want.') && !r.text.includes('compare the notes'));
      assert.deepStrictEqual(proposals.map((c) => [c.note, c.action]), [['Lore/Heron.md', 'append'], ['Lore/Mara Venn.md', 'update'], ['Lore/New Harbor.md', 'create']]);
      assert.strictEqual(r.unreadable, 1);
      assert.strictEqual(noteText('Lore/Heron.md'), heronBefore);
      assert.ok(!fs.existsSync(path.join(vaultDir, 'Lore/New Harbor.md')));
    });
    await test('approving: add to a note, rewrite one (front matter kept), create one; each backed up first', async () => {
      const backups = () => { try { return fs.readdirSync(path.join(dataDir, 'backups', pid)); } catch (e) { return []; } };
      const heron = (await api('GET', `/api/projects/${pid}/doc?path=${encodeURIComponent('Lore/Heron.md')}`)).json;
      let r = await applyChange(pid, { path: proposals[0].note, action: 'append', content: proposals[0].content, baseMtimeMs: heron.mtimeMs });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.ok(noteText('Lore/Heron.md').endsWith('cracked keel.\n\n- The bilge pump failed at Kessa Deep.\n') && noteText('Lore/Heron.md').startsWith('---\naliases:'));
      assert.ok(backups().some((f) => f.startsWith('Heron.')), 'the note as it was is in backups');
      r = await applyChange(pid, { path: proposals[1].note, action: 'update', content: proposals[1].content });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(noteText('Lore/Mara Venn.md'), '---\naliases: [Mara, "Captain Venn"]\n---\nMara Venn captains the salvage tug [[Heron|the Heron]]. She lost two fingers at Kessa Deep.\n');
      r = await applyChange(pid, { path: proposals[2].note, action: 'create', content: proposals[2].content });
      assert.ok(r.status === 200 && r.json.created && noteText('Lore/New Harbor.md') === 'New Harbor is where the Heron refits.\n');
      const notes = (await api('GET', `/api/projects/${pid}/notes?fresh=1`)).json.notes;
      assert.ok(notes.some((n) => n.rel === 'Lore/New Harbor.md') && notes.find((n) => n.title === 'Mara Venn').keys.includes('Captain Venn'));
      assert.ok((await api('POST', `/api/projects/${pid}/preview`, { story: 'They reached New Harbor.' })).json.lore.included.some((i) => i.title === 'New Harbor'), 'the new note works as lore straight away');
    });
    const briefFile = path.join(vaultDir, 'Drafts', 'Editor brief.md');
    await test('the editor keeps a brief beside the story and reads it first next time', async () => {
      assert.ok(fs.existsSync(briefFile), 'the first run already saved one');
      assert.strictEqual(fs.readFileSync(briefFile, 'utf8'), '---\nlore: off\n---\n\n## Where things stand\nThe tug has reached Kessa Deep.\n- The pump arc is advancing; Oskar will likely need a character update next run.\n');
      const g = await edit(pid, { story: 'Mara boarded the tug.', messages: [{ role: 'user', content: 'Carry on.' }] });
      assert.deepStrictEqual(g.events.find((e) => e.type === 'brief'), { type: 'brief', saved: true, path: 'Drafts/Editor brief.md', words: 25 });
      assert.strictEqual(g.meta.brief, 'Drafts/Editor brief.md');
      const sys = JSON.parse(fs.readFileSync(record, 'utf8')).body.messages[0].content;
      const at = sys.indexOf('# Your brief from earlier sessions\n## Where things stand\nThe tug has reached Kessa Deep.');
      assert.ok(at > 0 && at < sys.indexOf('# Lore notes as they are now') && !sys.includes('lore: off\n---\n\n## Where'), 'shown ahead of the lore, without its front matter');
      assert.ok(Changes.parseChanges(g.text).brief && !Changes.parseChanges(g.text).text.includes('Where things stand'), 'and kept out of what the author reads as the answer');
    });
    await test('a full-length brief (about 1000 words) is read whole, even at a modest context', async () => {
      const long = Array.from({ length: 115 }, (_, i) => `- Point ${i + 1}: something to carry forward next run.`).join('\n') + '\nLAST-LINE-OF-BRIEF';
      assert.ok(long.split(/\s+/).length >= 1000);
      fs.writeFileSync(briefFile, `---\nlore: off\n---\n\n${long}\n`);
      await edit(pid, { story: 'x', messages: [{ role: 'user', content: 'CUT BRIEF so this one is kept' }] });
      const sys = JSON.parse(fs.readFileSync(record, 'utf8')).body.messages[0].content;
      assert.ok(sys.includes('LAST-LINE-OF-BRIEF') && sys.includes('at most about 1000 words'));
    });
    await test('your own edits to the brief are what it reads; a cut-off rewrite never replaces it', async () => {
      fs.writeFileSync(briefFile, '---\nlore: off\n---\n\nAUTHOR EDIT: watch the Orrin subplot.\n');
      const g = await edit(pid, { story: 'x', messages: [{ role: 'user', content: 'CUT BRIEF please' }] });
      assert.ok(JSON.parse(fs.readFileSync(record, 'utf8')).body.messages[0].content.includes('# Your brief from earlier sessions\nAUTHOR EDIT: watch the Orrin subplot.'));
      assert.deepStrictEqual(g.events.find((e) => e.type === 'brief'), { type: 'brief', saved: false });
      assert.ok(fs.readFileSync(briefFile, 'utf8').includes('AUTHOR EDIT'), 'the brief on disk is untouched');
    });
    await test('the brief is never lore, never offered as a note to change, and follows the document', async () => {
      assert.deepStrictEqual((await api('GET', `/api/projects/${pid}/editor/brief`)).json, { path: 'Drafts/Editor brief.md', content: 'AUTHOR EDIT: watch the Orrin subplot.', exists: true });
      const notes = (await api('GET', `/api/projects/${pid}/notes?fresh=1`)).json.notes;
      const b = notes.find((n) => n.rel === 'Drafts/Editor brief.md');
      assert.ok(b && b.reserved && b.state === 'off');
      await api('PUT', `/api/projects/${pid}`, { lorePatch: { 'Drafts/Editor brief.md': 'always' } });
      const pv = (await api('POST', `/api/projects/${pid}/preview`, { story: 'The Editor brief says AUTHOR EDIT.', full: true })).json;
      assert.ok(!pv.text.includes('AUTHOR EDIT: watch') && !pv.lore.included.some((i) => i.title === 'Editor brief'), 'the writing model is never sent it');
      const g = await edit(pid, { story: 'x', messages: [{ role: 'user', content: 'Show me the Editor brief note.' }] });
      assert.ok(!g.meta.shown.includes('Drafts/Editor brief.md'));
      const r = await applyChange(pid, { path: 'Drafts/Editor brief.md', action: 'update', content: 'hijack' });
      assert.ok(r.status === 400 && /own brief/.test(r.json.error));
      // A document at the top of the vault keeps its brief at the top too.
      write('Loose Chapter.md', 'Top-level story.');
      await api('PUT', `/api/projects/${pid}`, { documentPath: 'Loose Chapter.md' });
      assert.deepStrictEqual((await api('GET', `/api/projects/${pid}/editor/brief`)).json, { path: 'Editor brief.md', content: '', exists: false });
      const g2 = await edit(pid, { story: 'Top-level story.', messages: [{ role: 'user', content: 'Start.' }] });
      assert.ok(JSON.parse(fs.readFileSync(record, 'utf8')).body.messages[0].content.includes('(You have no brief yet. Start one at the end of this reply.)'));
      assert.strictEqual(g2.events.find((e) => e.type === 'brief').path, 'Editor brief.md');
      assert.ok(fs.existsSync(path.join(vaultDir, 'Editor brief.md')));
      await api('PUT', `/api/projects/${pid}`, { documentPath: 'Drafts/Chapter 1.md' });
    });
    await test('changes that must not go through are refused with a reason', async () => {
      const heron = noteText('Lore/Heron.md');
      const cases = [
        [{ path: 'Lore/New Harbor.md', action: 'create', content: 'again' }, 409, /already exists/],
        [{ path: 'Lore/No Such Note.md', action: 'update', content: 'x' }, 404, /no note at/],
        [{ path: 'Lore/Heron.md', action: 'update', content: 'x', baseMtimeMs: 12345 }, 409, /changed after you opened/],
        [{ path: 'Drafts/Chapter 1.md', action: 'update', content: 'rewritten story' }, 400, /only change lore notes/],
        [{ path: 'Style.md', action: 'append', content: 'x' }, 400, /only change lore notes/],
        [{ path: '../outside.md', action: 'create', content: 'x' }, 400, /outside the vault/],
        [{ path: 'Lore/thing.txt', action: 'create', content: 'x' }, 400, /Only \.md/],
        [{ path: 'Lore/Heron.md', action: 'delete', content: 'x' }, 400, /Unknown kind/],
        [{ path: 'Lore/Heron.md', action: 'update', content: '   ' }, 400, /no text/],
        [{ path: 'Lore/what?.md', action: 'create', content: 'x' }, 400, /can't contain/],
      ];
      for (const [body, status, message] of cases) {
        const r = await applyChange(pid, body);
        assert.ok(r.status === status && message.test(r.json.error), `${JSON.stringify(body)} -> ${r.status} ${r.json.error}`);
      }
      assert.strictEqual(noteText('Lore/Heron.md'), heron);
      assert.ok(!fs.existsSync(path.join(tmp, 'outside.md')) && noteText('Drafts/Chapter 1.md') !== 'rewritten story\n');
    });
    await test('the conversation is not stored anywhere', async () => {
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
      const holders = walk(dataDir).filter((f) => fs.readFileSync(f).includes('ZEBRA-MARKER'));
      assert.deepStrictEqual(holders, []);
      assert.ok(!JSON.stringify((await api('GET', '/api/state')).json).includes('ZEBRA-MARKER'));
    });
    await test('too little context for the editor is explained; no model loaded is too', async () => {
      await api('PUT', '/api/connections/kobold', { editorContextLength: 1024 });
      const g = await edit(pid, { story: 'x', messages: [{ role: 'user', content: 'hello' }] });
      assert.ok(g.status === 400 && /needs more room/.test(g.error), JSON.stringify(g));
      await api('PUT', '/api/connections/kobold', { editorContextLength: 8192 });
      await api('POST', '/api/kobold/stop');
      const g2 = await edit(pid, { story: 'x', messages: [{ role: 'user', content: 'hello' }] });
      assert.ok(g2.status === 409 && /Load the editor's model/.test(g2.error));
    });

    console.log('Sample project (no model)');
    const bundled = path.join(__dirname, '..', 'samples', 'vault', 'Drafts', 'Chapter 1.md');
    const bundledBefore = fs.readFileSync(bundled, 'utf8');
    let sp;
    await test('one click gives a working project and switches to the sample writer', async () => {
      const r = (await api('POST', '/api/projects/sample')).json;
      sp = r.project.id;
      assert.strictEqual(r.config.active, 'sample');
      assert.strictEqual(r.project.documentPath, 'Drafts/Chapter 1.md');
      assert.ok(r.project.vaultPath.startsWith(dataDir), 'works on a copy inside the data folder');
      assert.strictEqual((await api('POST', '/api/projects/sample')).json.projects.filter((p) => p.sample).length, 1, 'asking twice does not duplicate it');
    });
    await test('the sample chapter brings in exactly the notes the checklist promises', async () => {
      const { notes } = (await api('GET', `/api/projects/${sp}/notes`)).json;
      const state = Object.fromEntries(notes.map((n) => [n.title, n.state]));
      assert.strictEqual(state['Rules of the Deep'], 'always');
      assert.strictEqual(state['History of the Ice Wars'], 'off');
      assert.strictEqual(state['Mara Venn'], 'keyword');
      const doc = (await api('GET', `/api/projects/${sp}/doc?path=${encodeURIComponent('Drafts/Chapter 1.md')}`)).json;
      const r = (await api('POST', `/api/projects/${sp}/preview`, { story: doc.content, full: true })).json;
      assert.deepStrictEqual(r.lore.included.map((i) => i.title).sort(), ['Heron', 'Kessa Deep', 'Mara Venn', 'Oskar Dreyl', 'Rules of the Deep']);
      const trig = Object.fromEntries(r.lore.included.map((i) => [i.title, i.trigger]));
      assert.deepStrictEqual([trig['Mara Venn'], trig['Oskar Dreyl'], trig.Heron, trig['Kessa Deep']], ['Mara', 'Oskar', 'the tug', 'Kessa Deep']);
      assert.ok(r.text.startsWith('You are co-writing a novel'), 'the Style Guide note is the instructions');
      assert.ok(r.text.includes('salvage tug Heron.') && !r.text.includes('[['), 'wiki links are flattened');
      assert.ok(r.breakdown.memory > 0 && r.breakdown.instructions > 0 && r.breakdown.lore > 0 && r.breakdown.story > 0);
    });
    await test('the sample writer reports what it was sent, with no model involved', async () => {
      fs.rmSync(record, { force: true });
      const doc = (await api('GET', `/api/projects/${sp}/doc?path=${encodeURIComponent('Drafts/Chapter 1.md')}`)).json;
      const g = await generate(sp, { story: doc.content, direction: 'They go in.' });
      assert.strictEqual(g.error, undefined);
      assert.ok(doc.content.endsWith('move.\n'), 'the sample file ends with a single line break, like most files');
      assert.ok((doc.content + g.text).includes('began to move.\n\n[Sample text. No model is running. This request carried 5 lore notes ('), JSON.stringify(g.text.slice(0, 90)));
      for (const t of ['Rules of the Deep', 'Mara Venn', 'Oskar Dreyl', 'Heron', 'Kessa Deep', 'no global instructions', 'memory of', "author's note \"Slow, tense, physical. Stay with the hatch.\"", 'direction "They go in."']) assert.ok(g.text.includes(t), t);
      assert.ok(!fs.existsSync(record), 'nothing was sent to KoboldCpp');
      assert.strictEqual(g.events[g.events.length - 1].type, 'done');
    });
    await test('checklist steps: keyword, direction, budget, trimming', async () => {
      const doc = (await api('GET', `/api/projects/${sp}/doc?path=${encodeURIComponent('Drafts/Chapter 1.md')}`)).json.content;
      const inc = async (body) => (await api('POST', `/api/projects/${sp}/preview`, body)).json;
      assert.ok((await inc({ story: doc + ' Ilse would hear of it.' })).lore.included.some((i) => i.title === 'Ilse Rahn'));
      assert.ok(!(await inc({ story: doc })).lore.included.some((i) => i.title === 'Ilse Rahn'));
      assert.ok((await inc({ story: doc, direction: 'They talk about Tallow Observatory' })).lore.included.some((i) => i.title === 'Tallow Observatory'));
      await api('PUT', `/api/projects/${sp}`, { lorePatch: { 'World/History of the Ice Wars.md': 'always' } });
      const over = await inc({ story: doc });
      assert.ok(over.lore.skipped.some((i) => i.title === 'History of the Ice Wars') && over.lore.included.length === 5);
      await api('PUT', `/api/projects/${sp}`, { lorePatch: { 'World/History of the Ice Wars.md': 'off' } });
      await api('PUT', '/api/connections/sample', { contextLength: 2000 });
      const g = await generate(sp, { story: 'Opening line that should be dropped. ' + 'The cutting went on. '.repeat(900) + doc });
      assert.ok(g.meta.truncated && /with the earliest text left out/.test(g.text));
      assert.ok(g.meta.breakdown.used <= 2000);
      await api('PUT', '/api/connections/sample', { contextLength: 8192 });
    });
    await test('the sample editor proposes real changes that can be approved, with no model', async () => {
      const g = await edit(sp, { story: 'Mara waited at the hatch.', messages: [{ role: 'user', content: 'Bring the lore up to date.' }] });
      assert.ok(g.text.startsWith('[Sample editor. No model is running.'), JSON.stringify(g.text.slice(0, 60)));
      const r = Changes.parseChanges(g.text);
      assert.deepStrictEqual(r.changes.map((c) => c.action), ['append', 'update', 'create']);
      assert.ok(/I've come up with 3 changes:/.test(r.text) && r.unreadable === 0);
      const sv = path.join(dataDir, 'sample-vault');
      for (const c of r.changes) {
        const res = await applyChange(sp, { path: c.note, action: c.action, content: c.content });
        assert.strictEqual(res.status, 200, `${c.note}: ${JSON.stringify(res.json)}`);
      }
      assert.ok(fs.readFileSync(path.join(sv, r.changes[0].note), 'utf8').includes('(Added by the sample editor)'));
      assert.ok(fs.readFileSync(path.join(sv, r.changes[1].note), 'utf8').includes('Sample edit: this closing line'));
      assert.ok(fs.existsSync(path.join(sv, 'Sample notes', 'Proposed by the sample editor.md')));
      // Its brief builds up from one run to the next.
      const brief = () => fs.readFileSync(path.join(sv, 'Drafts', 'Editor brief.md'), 'utf8');
      assert.ok(/I had no brief yet/.test(g.text) && brief().includes('- You asked: "Bring the lore up to date."'));
      const g2 = await edit(sp, { story: 'x', messages: [{ role: 'user', content: 'Second visit.' }] });
      assert.ok(/I read my brief from last time first/.test(g2.text));
      assert.ok(brief().includes('- You asked: "Bring the lore up to date."') && brief().includes('- You asked: "Second visit."'));
    });
    await test('writing in the sample never touches the bundled originals; removing it resets', async () => {
      const rel = 'Drafts/Chapter 1.md';
      const d = (await api('GET', `/api/projects/${sp}/doc?path=${encodeURIComponent(rel)}`)).json;
      await api('PUT', `/api/projects/${sp}/doc`, { path: rel, content: d.content + ' EDITED', baseMtimeMs: d.mtimeMs });
      assert.strictEqual(fs.readFileSync(bundled, 'utf8'), bundledBefore);
      assert.ok(fs.readFileSync(path.join(dataDir, 'sample-vault', rel), 'utf8').endsWith('EDITED'));
      await api('DELETE', `/api/projects/${sp}`);
      const again = (await api('POST', '/api/projects/sample')).json.project.id;
      assert.ok(!(await api('GET', `/api/projects/${again}/doc?path=${encodeURIComponent(rel)}`)).json.content.includes('EDITED'));
      await api('DELETE', `/api/projects/${again}`);
      await api('PUT', '/api/config', { active: 'kobold', activeProject: pid });
    });

    console.log('Clean by construction');
    await test('nothing is stored in or sent by the window: no cookies, no caching, no outside addresses', async () => {
      for (const u of ['/', '/app.js', '/style.css', '/icon.svg', '/api/state']) {
        const r = await fetch(base + u);
        assert.strictEqual(r.headers.get('set-cookie'), null, u);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store', u);
        const csp = r.headers.get('content-security-policy');
        assert.ok(/default-src 'none'/.test(csp) && /connect-src 'self'/.test(csp) && /script-src 'self'/.test(csp), u);
      }
      const pub = path.join(__dirname, '..', 'public');
      const page = ['app.js', 'index.html', 'style.css'].map((f) => fs.readFileSync(path.join(pub, f), 'utf8')).join('\n');
      assert.ok(!/localStorage|sessionStorage|indexedDB|document\.cookie|serviceWorker|sendBeacon/.test(page), 'the page uses no browser storage');
      assert.deepStrictEqual((page.match(/https?:\/\/[^\s"'`)]+/g) || []).filter((u) => !u.includes('127.0.0.1') && !u.includes('w3.org')), [], 'the page loads nothing from outside');
      assert.strictEqual((await api('GET', '/api/state')).json.shell, 'none');
      assert.ok(/<body spellcheck="false"/.test(page), 'spell check is off unless the shell turns it on');
    });
    await test('the only outside addresses in the code: hosted-model services you choose, and GitHub when you press update', () => {
      const dirs = [path.join(__dirname, '..'), path.join(__dirname, '..', 'lib'), path.join(__dirname, '..', 'electron')];
      const found = new Set();
      for (const d of dirs) for (const f of fs.readdirSync(d)) if (f.endsWith('.js')) for (const u of fs.readFileSync(path.join(d, f), 'utf8').match(/https:\/\/[a-z0-9.-]+/g) || []) found.add(u);
      assert.deepStrictEqual([...found].sort(), ['https://api.anthropic.com', 'https://api.github.com', 'https://api.openai.com', 'https://codeload.github.com', 'https://nodejs.org', 'https://openrouter.ai']);
    });

    console.log('Updating from GitHub, with a backup of the writing first');
    {
      const zlib = require('zlib');
      const appSrc = path.join(__dirname, '..');
      const skip = new Set(['data', 'runtime', 'node_modules', '.git', 'Claude outputs']);
      const readTree = (dir, baseRel, out) => { for (const ent of fs.readdirSync(dir, { withFileTypes: true })) { if (!baseRel && skip.has(ent.name)) continue; const rel = baseRel ? `${baseRel}/${ent.name}` : ent.name; if (ent.isDirectory()) readTree(path.join(dir, ent.name), rel, out); else out[rel] = fs.readFileSync(path.join(dir, ent.name)); } return out; };
      const tarball = (top, files) => {
        const blocks = [];
        const header = (name, size, type) => { const h = Buffer.alloc(512); h.write(name, 0); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116); h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263); let sum = 0; for (const b of h) sum += b; h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148); return h; };
        const pad = (b) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
        const pax = Buffer.from('52 comment=0123456789abcdef0123456789abcdef01234567\n');
        blocks.push(header('pax_global_header', pax.length, 'g'), pad(pax));
        for (const [rel, data] of Object.entries(files)) blocks.push(header(`${top}/${rel}`, data.length, '0'), pad(Buffer.from(data)));
        blocks.push(Buffer.alloc(1024));
        return zlib.gzipSync(Buffer.concat(blocks));
      };
      // An installed copy of the app, somewhere else on disk, with its own data and a vault being written in.
      const copy = path.join(tmp, 'installed-app');
      const current = readTree(appSrc, '', {});
      for (const [rel, data] of Object.entries(current)) { const f = path.join(copy, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); }
      // This installed copy starts with no update source, whatever the real package.json names.
      fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify(Object.assign(JSON.parse(current['package.json']), { repository: '' }), null, 2));
      fs.mkdirSync(path.join(copy, 'runtime')); fs.writeFileSync(path.join(copy, 'runtime', 'electron.exe'), 'the app shell');
      fs.writeFileSync(path.join(copy, 'my own notes.txt'), 'a file the user put next to the app');
      const udata = path.join(copy, 'data');
      let proc = spawn(process.execPath, [path.join(copy, 'server.js')], { env: Object.assign({}, process.env, { PORT: '18435', WRITING_APP_DATA: udata, WRITING_APP_GITHUB_API: `${cloudBase}/gh`, WRITING_APP_GITHUB_CODELOAD: `${cloudBase}/dl` }), stdio: ['ignore', 'pipe', 'pipe'] });
      const call = async (method, url, body) => { const r = await fetch(`http://127.0.0.1:18435${url}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() }; };
      await waitFor(async () => { try { return (await fetch('http://127.0.0.1:18435/api/state')).ok; } catch (e) { return false; } });
      const uvault = path.join(tmp, 'uvault');
      for (const [rel, text] of Object.entries({ 'Drafts/Chapter 9.md': 'The chapter I was writing.', 'Lore/Mara.md': 'Lore note.', 'Lore/deep/Nested.md': 'Nested lore.', '.obsidian/app.json': '{}', 'picture.png': 'not a note' })) { const f = path.join(uvault, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
      const up = (await call('POST', '/api/projects', { name: 'My: Novel?', vaultPath: uvault })).json.project.id;
      await call('PUT', `/api/projects/${up}`, { memory: 'Remember the lighthouse.', authorsNote: 'Keep it quiet.' });
      await call('PUT', '/api/connections/openrouter', { apiKey: 'sk-SECRET-KEY-9999' });

      const next = Object.assign({}, current);
      next['package.json'] = Buffer.from(JSON.stringify(Object.assign(JSON.parse(current['package.json']), { version: '9.9.9' })));
      next['lib/added-in-new-build.js'] = Buffer.from("module.exports = 'new';\n");
      next['NEW FILE.md'] = Buffer.from('new top-level file');
      delete next['samples/CHECKLIST.md'];
      next['data/config.json'] = Buffer.from('{"hijacked":true}');
      next['runtime/electron.exe'] = Buffer.from('replaced shell');
      const good = tarball('someone-writing-app-abc1234', next);
      const thisVersion = JSON.parse(current['package.json']).version;
      assert.ok(/^\d+\.\d+\.\d+$/.test(thisVersion) && thisVersion !== '1.0.0', 'every published build carries its own version number');

      await test('the published build names a GitHub repository to update from', () => {
        const named = JSON.parse(current['package.json']).repository;
        assert.ok(require('../lib/update').parseRepo(named), `package.json "repository" should be a GitHub repository, got ${JSON.stringify(named)}`);
      });
      await test('with no update source set, it says what to do', async () => {
        const st = (await call('GET', '/api/update')).json;
        assert.ok(st.source === '' && st.version === thisVersion && !st.gitClone);
        const r = await call('POST', '/api/update/check');
        assert.ok(r.status === 400 && /Set where updates come from/.test(r.json.error));
        assert.strictEqual((await call('PUT', '/api/update/source', { repo: 'not a repo' })).status, 400);
        assert.strictEqual((await call('PUT', '/api/update/source', { repo: 'https://github.com/someone/writing-app' })).json.source, 'someone/writing-app');
      });
      await test('checking finds the newest build on the default branch', async () => {
        global.fakeGitHub = { sha: 'abc1234def5678abc1234def5678abc1234def56', message: 'Add chat roleplay', tarball: good, version: '9.9.9' };
        const r = (await call('POST', '/api/update/check')).json;
        assert.deepStrictEqual([r.remote.short, r.remote.message, r.upToDate, r.known], ['abc1234', 'Add chat roleplay', false, false]);
        assert.deepStrictEqual([r.remote.version, r.localVersion], ['9.9.9', thisVersion], 'it can say which version is on offer and which this copy is');
        global.fakeGitHub.version = '';
        assert.strictEqual((await call('POST', '/api/update/check')).json.remote.version, '', 'a missing version number is not an error');
        global.fakeGitHub.version = '9.9.9';
      });
      await test('GitHub unreachable or repository missing: clear message, nothing changed', async () => {
        global.fakeGitHub.down = true;
        assert.ok(/GitHub answered 503/.test((await call('POST', '/api/update/install')).json.error));
        global.fakeGitHub.down = false;
        await call('PUT', '/api/update/source', { repo: 'someone/elsewhere' });
        assert.ok(/no public repository/.test((await call('POST', '/api/update/check')).json.error));
        await call('PUT', '/api/update/source', { repo: 'someone/writing-app' });
      });
      await test('a build that would not start is refused and the current one stays', async () => {
        const broken = Object.assign({}, next, { 'server.js': Buffer.from('const x = ;\n') });
        global.fakeGitHub.tarball = tarball('someone-writing-app-abc1234', broken);
        const r = await call('POST', '/api/update/install');
        assert.ok(r.status === 502 && /has an error in server\.js/.test(r.json.error) && /Nothing was changed/.test(r.json.error), JSON.stringify(r.json));
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8')).version, thisVersion);
        const notApp = tarball('x', { 'README.md': Buffer.from('some other project') });
        global.fakeGitHub.tarball = notApp;
        assert.ok(/isn't a Writing App build/.test((await call('POST', '/api/update/install')).json.error));
        global.fakeGitHub.tarball = tarball('x', Object.assign({}, next, { '../escape.txt': Buffer.from('x') }));
        assert.ok(/unsafe file path/.test((await call('POST', '/api/update/install')).json.error));
        assert.ok(!fs.existsSync(path.join(tmp, 'escape.txt')) && !fs.existsSync(path.join(copy, '..', 'escape.txt')));
        global.fakeGitHub.tarball = Buffer.from('this is not a gzip file');
        assert.ok(/damaged or incomplete/.test((await call('POST', '/api/update/install')).json.error));
        global.fakeGitHub.tarball = good;
      });
      let result;
      await test('update: new files in, removed files out, everything personal left alone', async () => {
        const r = await call('POST', '/api/update/install');
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        result = r.json;
        assert.deepStrictEqual([result.version, result.short, result.restart], ['9.9.9', 'abc1234', 'manual']);
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8')).version, '9.9.9');
        assert.ok(fs.existsSync(path.join(copy, 'lib', 'added-in-new-build.js')) && fs.existsSync(path.join(copy, 'NEW FILE.md')));
        assert.ok(!fs.existsSync(path.join(copy, 'samples', 'CHECKLIST.md')), 'a file dropped from the build is removed');
        assert.ok(fs.existsSync(path.join(copy, 'samples', 'vault', 'Style Guide.md')));
        assert.strictEqual(fs.readFileSync(path.join(copy, 'runtime', 'electron.exe'), 'utf8'), 'the app shell', 'the app shell is not replaced by a download');
        assert.strictEqual(fs.readFileSync(path.join(copy, 'my own notes.txt'), 'utf8'), 'a file the user put next to the app');
        const cfg = JSON.parse(fs.readFileSync(path.join(udata, 'config.json'), 'utf8'));
        assert.ok(!cfg.hijacked && cfg.connections.find((c) => c.id === 'openrouter').apiKey === 'sk-SECRET-KEY-9999', 'settings and keys untouched');
        assert.strictEqual(fs.readFileSync(path.join(uvault, 'Drafts/Chapter 9.md'), 'utf8'), 'The chapter I was writing.');
        assert.ok(!fs.readdirSync(copy).some((f) => f.endsWith('.updating')));
      });
      await test('the writing was backed up first: notes, memory, author\'s note; not the app, not the keys', async () => {
        const b = result.backup.dir;
        assert.ok(b.startsWith(path.join(udata, 'backups', 'writing')) && /before update$/.test(b));
        const proj = path.join(b, 'My_ Novel_');
        assert.strictEqual(fs.readFileSync(path.join(proj, 'vault', 'Drafts', 'Chapter 9.md'), 'utf8'), 'The chapter I was writing.');
        assert.ok(fs.existsSync(path.join(proj, 'vault', 'Lore', 'deep', 'Nested.md')));
        assert.ok(!fs.existsSync(path.join(proj, 'vault', '.obsidian')) && !fs.existsSync(path.join(proj, 'vault', 'picture.png')));
        const mem = fs.readFileSync(path.join(proj, "Memory and author's note.md"), 'utf8');
        assert.ok(mem.includes('Remember the lighthouse.') && mem.includes('Keep it quiet.'));
        const all = readTree(b, 'x', {});
        assert.ok(!Object.values(all).some((d) => d.toString().includes('SECRET-KEY')), 'no API keys in the backup');
        assert.ok(!Object.keys(all).some((k) => /server\.js|electron/.test(k)), 'the app is not in the backup');
        assert.strictEqual(result.backup.notes, 3);
        assert.ok(fs.readFileSync(path.join(b, 'ABOUT THIS BACKUP.txt'), 'utf8').includes('3 notes from'));
      });
      await test('afterwards: up to date, announced once, and only five backups are kept', async () => {
        const c = (await call('POST', '/api/update/check')).json;
        assert.ok(c.upToDate && c.known);
        assert.strictEqual((await call('GET', '/api/update')).json.justUpdated, null, 'not announced by the run that installed it');
        proc.kill('SIGTERM');
        await new Promise((r) => proc.on('exit', r));
        proc = spawn(process.execPath, [path.join(copy, 'server.js')], { env: Object.assign({}, process.env, { PORT: '18435', WRITING_APP_DATA: udata, WRITING_APP_GITHUB_API: `${cloudBase}/gh`, WRITING_APP_GITHUB_CODELOAD: `${cloudBase}/dl` }), stdio: ['ignore', 'pipe', 'pipe'] });
        await waitFor(async () => { try { return (await fetch('http://127.0.0.1:18435/api/state')).ok; } catch (e) { return false; } });
        const st = (await call('GET', '/api/update')).json;
        assert.ok(st.justUpdated && st.justUpdated.short === 'abc1234' && st.installed.short === 'abc1234' && st.version === '9.9.9', 'the restarted app runs the new build and says so');
        assert.strictEqual((await call('GET', '/api/update')).json.justUpdated, null, 'only once');
        for (let i = 0; i < 6; i++) { await call('POST', '/api/backup'); await sleep(1050); }
        const names = (await call('GET', '/api/update')).json.backups;
        assert.strictEqual(names.length, 5);
        assert.ok(names.every((n) => /manual$/.test(n)), 'oldest ones (including the pre-update one) were rotated out');
      });
      await test('the working copy that builds are published from is never overwritten either', async () => {
        const dev = spawn(process.execPath, [path.join(copy, 'server.js')], { env: Object.assign({}, process.env, { PORT: '18436', WRITING_APP_DATA: path.join(tmp, 'data-dev'), WRITING_APP_DEV: '1', WRITING_APP_GITHUB_API: `${cloudBase}/gh`, WRITING_APP_GITHUB_CODELOAD: `${cloudBase}/dl` }), stdio: 'ignore' });
        await waitFor(async () => { try { return (await fetch('http://127.0.0.1:18436/api/state')).ok; } catch (e) { return false; } });
        const before = fs.readFileSync(path.join(copy, 'package.json'), 'utf8');
        await fetch('http://127.0.0.1:18436/api/update/source', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo: 'someone/writing-app' }) });
        global.fakeGitHub.sha = 'eee0000def5678abc1234def5678abc1234def56';
        const r = await fetch('http://127.0.0.1:18436/api/update/install', { method: 'POST' });
        assert.strictEqual(r.status, 409);
        assert.ok(/working copy/.test((await r.json()).error));
        assert.ok((await (await fetch('http://127.0.0.1:18436/api/update')).json()).workingCopy);
        assert.strictEqual(fs.readFileSync(path.join(copy, 'package.json'), 'utf8'), before);
        assert.ok(!fs.existsSync(path.join(copy, 'data-dev')) && fs.existsSync(path.join(tmp, 'data-dev', 'config.json')), 'its settings live outside the app folder');
        dev.kill('SIGTERM');
      });
      await test('a folder that only looks like a git checkout is left alone, with the reason', async () => {
        fs.mkdirSync(path.join(copy, '.git'));
        global.fakeGitHub.sha = 'fff0000def5678abc1234def5678abc1234def56';
        const before = fs.readFileSync(path.join(copy, 'package.json'), 'utf8');
        const r = await call('POST', '/api/update/install');
        assert.ok(r.status === 409 && /git pull/.test(r.json.error), JSON.stringify(r.json));
        assert.ok((await call('GET', '/api/update')).json.gitClone);
        assert.strictEqual(fs.readFileSync(path.join(copy, 'package.json'), 'utf8'), before);
      });
      proc.kill('SIGTERM');

      // A real git checkout, following a remote that lives in a folder (no network needed).
      const { spawnSync, execFileSync } = require('child_process');
      if (spawnSync('git', ['--version']).status !== 0) {
        console.log('  --   git is not installed here, so the git checkout update tests were not run');
      } else {
        const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
        const origin = path.join(tmp, 'git-origin.git');
        const src = path.join(tmp, 'git-src');
        const clone = path.join(tmp, 'git-clone');
        fs.mkdirSync(origin); fs.mkdirSync(src);
        g(origin, 'init', '--quiet', '--bare', '-b', 'main');
        for (const [rel, data] of Object.entries(current)) { const f = path.join(src, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); }
        g(src, 'init', '--quiet', '-b', 'main');
        g(src, 'add', '-A'); g(src, 'commit', '--quiet', '-m', 'build one');
        g(src, 'remote', 'add', 'origin', origin); g(src, 'push', '--quiet', '-u', 'origin', 'main');
        g(tmp, 'clone', '--quiet', origin, clone);
        const publish = (message, change) => { change(); g(src, 'add', '-A'); g(src, 'commit', '--quiet', '-m', message); g(src, 'push', '--quiet', 'origin', 'main'); return g(src, 'rev-parse', 'HEAD'); };
        fs.writeFileSync(path.join(clone, 'my own notes.txt'), 'a file the user put next to the app');
        const gdata = path.join(clone, 'data');
        const gproc = spawn(process.execPath, [path.join(clone, 'server.js')], { env: Object.assign({}, process.env, { PORT: '18439', WRITING_APP_DATA: gdata, WRITING_APP_GITHUB_API: `${cloudBase}/gh`, WRITING_APP_GITHUB_CODELOAD: `${cloudBase}/dl` }), stdio: ['ignore', 'pipe', 'pipe'] });
        const gcall = async (method, url, body) => { const r = await fetch(`http://127.0.0.1:18439${url}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() }; };
        await waitFor(async () => { try { return (await fetch('http://127.0.0.1:18439/api/state')).ok; } catch (e) { return false; } });
        await gcall('POST', '/api/projects', { name: 'Checkout story', vaultPath: uvault });
        const head = () => g(clone, 'rev-parse', 'HEAD');
        const first = head();

        await test('git checkout: Check for updates asks git, and says when it is current', async () => {
          const st = (await gcall('GET', '/api/update')).json;
          assert.ok(st.gitClone && !st.workingCopy);
          const c = (await gcall('POST', '/api/update/check')).json;
          assert.ok(c.upToDate && c.remote.sha === first && c.git.branch === 'main' && c.git.from === origin.replace(/\.git$/, ''), JSON.stringify(c));
          const again = await gcall('POST', '/api/update/install');
          assert.ok(again.status === 409 && /already has the newest/.test(again.json.error));
        });
        let second;
        await test('git checkout: a newer build is reported with its version and message', async () => {
          second = publish('build two', () => {
            fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify(Object.assign(JSON.parse(current['package.json']), { version: '9.9.9' }), null, 2));
            fs.writeFileSync(path.join(src, 'lib', 'added-by-pull.js'), "module.exports = 'new';\n");
            fs.appendFileSync(path.join(src, 'README.md'), '\nA line added in build two.\n');
            fs.rmSync(path.join(src, 'samples', 'CHECKLIST.md'));
          });
          const c = (await gcall('POST', '/api/update/check')).json;
          assert.ok(!c.upToDate && c.remote.sha === second && c.remote.version === '9.9.9' && c.remote.message === 'build two' && c.localVersion === thisVersion, JSON.stringify(c));
        });
        await test('git checkout: your own changes in the way stop the update, and nothing is overwritten', async () => {
          fs.appendFileSync(path.join(clone, 'README.md'), '\nMY OWN EDIT\n');
          const r = await gcall('POST', '/api/update/install');
          assert.ok(r.status === 409 && /README\.md/.test(r.json.error) && /Nothing was changed/.test(r.json.error), JSON.stringify(r.json));
          assert.strictEqual(head(), first);
          assert.ok(/overwrite: README\.md\. /.test(r.json.error), 'the file is named exactly');
          assert.strictEqual((await gcall('GET', '/api/update')).json.backups.length, 0, 'stopped before the backup, so failed tries leave no pile of backups');
          assert.ok(fs.readFileSync(path.join(clone, 'README.md'), 'utf8').endsWith('MY OWN EDIT\n'));
          g(clone, 'checkout', '--', 'README.md');
        });
        await test('git checkout: a build that would not start is refused before anything changes', async () => {
          const good = fs.readFileSync(path.join(src, 'lib', 'prompt.js'));
          publish('build three (broken)', () => fs.appendFileSync(path.join(src, 'lib', 'prompt.js'), '\nfunction ( {\n'));
          const r = await gcall('POST', '/api/update/install');
          assert.ok(r.status === 502 && /lib\/prompt\.js/.test(r.json.error) && /would not start/.test(r.json.error), JSON.stringify(r.json));
          assert.strictEqual(head(), first);
          publish('build four', () => fs.writeFileSync(path.join(src, 'lib', 'prompt.js'), good));
        });
        await test('git checkout: the button backs up the writing, then moves the checkout forward', async () => {
          const r = await gcall('POST', '/api/update/install');
          assert.strictEqual(r.status, 200, JSON.stringify(r.json));
          assert.ok(r.json.by === 'git' && r.json.version === '9.9.9' && r.json.message === 'build four' && r.json.backup.notes === 3, JSON.stringify(r.json));
          assert.strictEqual(head(), g(src, 'rev-parse', 'HEAD'));
          assert.strictEqual(g(clone, 'status', '--porcelain', '--untracked-files=no'), '', 'git agrees with what is on disk');
          assert.strictEqual(JSON.parse(fs.readFileSync(path.join(clone, 'package.json'), 'utf8')).version, '9.9.9');
          assert.ok(fs.existsSync(path.join(clone, 'lib', 'added-by-pull.js')) && !fs.existsSync(path.join(clone, 'samples', 'CHECKLIST.md')));
          assert.strictEqual(fs.readFileSync(path.join(clone, 'my own notes.txt'), 'utf8'), 'a file the user put next to the app');
          assert.ok(fs.existsSync(path.join(gdata, 'projects.json')), 'settings and projects are still there');
          assert.ok(fs.existsSync(path.join(r.json.backup.dir, 'Checkout story', 'vault', 'Drafts', 'Chapter 9.md')));
          const st = (await gcall('GET', '/api/update')).json;
          assert.ok(st.version === '9.9.9' && (await gcall('POST', '/api/update/check')).json.upToDate);
        });
        await test('git checkout: commits of your own are never rewritten', async () => {
          fs.writeFileSync(path.join(clone, 'local-work.txt'), 'mine');
          g(clone, 'add', 'local-work.txt'); g(clone, 'commit', '--quiet', '-m', 'my own commit');
          const mine = head();
          publish('build five', () => fs.appendFileSync(path.join(src, 'README.md'), '\nBuild five.\n'));
          const c = (await gcall('POST', '/api/update/check')).json;
          assert.ok(!c.upToDate && c.git.ahead === 1);
          const r = await gcall('POST', '/api/update/install');
          assert.ok(r.status === 409 && /a commit of its own/.test(r.json.error), JSON.stringify(r.json));
          assert.strictEqual(head(), mine);
        });
        gproc.kill('SIGTERM');
      }
    }

    console.log('Unclean exits');
    const startApp = (port, data, args, env) => {
      const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), ...args], { env: Object.assign({}, process.env, { PORT: String(port), WRITING_APP_DATA: data, MOCK_LOAD_MS: '200' }, env), stdio: ['ignore', 'pipe', 'pipe'] });
      const exited = new Promise((r) => proc.on('exit', (code) => r(code)));
      const up = waitFor(async () => { try { return (await fetch(`http://127.0.0.1:${port}/api/state`)).ok; } catch (e) { return false; } });
      return { proc, exited, up, base: `http://127.0.0.1:${port}` };
    };
    const at = (b) => async (method, url, body) => { const r = await fetch(b + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return r.json(); };
    await test('a second copy on the same port stops with a clear message instead of hanging', async () => {
      const second = startApp(PORT, path.join(tmp, 'data-d'), [], {});
      let err = '';
      second.proc.stderr.on('data', (c) => (err += c));
      assert.strictEqual(await Promise.race([second.exited, sleep(4000).then(() => 'hung')]), 1);
      assert.ok(/already in use/.test(err));
      assert.strictEqual((await api('GET', '/api/state')).status, 200);
    });
    await test('inside the app shell: starts quietly, reports itself, and a port clash is handed to the shell', async () => {
      const run = (port) => new Promise((resolve) => {
        const code = "process.env.WRITING_APP_EMBEDDED='1';const s=require(process.argv[1]);s.ready.then(async(r)=>{const j=await (await fetch(r.url+'/api/state')).json();console.log('READY '+j.shell);s.shutdown();process.exit(0)},(e)=>{console.log('REJECTED '+e.code);process.exit(0)})";
        const pr = spawn(process.execPath, ['-e', code, path.join(__dirname, '..', 'server.js')], { env: Object.assign({}, process.env, { PORT: String(port), WRITING_APP_DATA: path.join(tmp, 'data-g') }) });
        let out = '';
        pr.stdout.on('data', (c) => (out += c));
        pr.on('exit', () => resolve(out));
      });
      assert.ok(/READY electron/.test(await run(18434)));
      assert.ok(/REJECTED EADDRINUSE/.test(await run(PORT)));
      assert.ok(fs.existsSync(path.join(tmp, 'data-g', 'app.log')), 'keeps a log file, since the shell has no console');
    });
    if (process.platform !== 'win32') {
      // The Linux launcher and setup script, run against a stand-in for the app shell.
      const { spawnSync } = require('child_process');
      const stage = (mode) => {
        const dir = fs.mkdtempSync(path.join(tmp, 'launcher-'));
        for (const f of ['writing-app.sh', 'setup.sh']) { fs.copyFileSync(path.join(__dirname, '..', f), path.join(dir, f)); fs.chmodSync(path.join(dir, f), 0o755); }
        fs.mkdirSync(path.join(dir, 'runtime'));
        fs.mkdirSync(path.join(dir, 'bin'));
        const stub = ['#!/bin/sh', 'echo "$*" >> calls.txt', 'for a in "$@"; do [ "$a" = "--no-sandbox" ] && exit 0; done',
          mode === 'sandbox' ? 'echo "[1:FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:172] The SUID sandbox helper binary was found, but is not configured correctly. Rather than run without sandboxing I\'m aborting now." >&2; exit 133'
            : mode === 'other' ? 'echo "something else broke" >&2; exit 7' : 'exit 0', ''].join('\n');
        fs.writeFileSync(path.join(dir, 'runtime', 'electron'), stub, { mode: 0o755 });
        fs.writeFileSync(path.join(dir, 'runtime', 'chrome-sandbox'), 'x', { mode: 0o755 });
        fs.writeFileSync(path.join(dir, 'bin', 'sudo'), `#!/bin/sh\necho "$*" >> "${dir}/sudo.txt"\n`, { mode: 0o755 });
        const run = (file, args) => spawnSync('sh', [path.join(dir, file), ...args], { encoding: 'utf8', env: Object.assign({}, process.env, { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}` }) });
        const calls = () => (fs.existsSync(path.join(dir, 'calls.txt')) ? fs.readFileSync(path.join(dir, 'calls.txt'), 'utf8').trim().split('\n') : []);
        return { dir, run, calls };
      };
      await test('Linux launcher: a refused sandbox is explained and the app opens without it', async () => {
        const s = stage('sandbox');
        const r = s.run('writing-app.sh', []);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(s.calls(), ['.', '. --no-sandbox']);
        assert.ok(/opening without it/.test(r.stdout) && /setup\.sh sandbox/.test(r.stdout), r.stdout);
        assert.ok(!/FATAL/.test(r.stderr), 'the raw crash text is replaced by the explanation');
      });
      await test('Linux launcher: any other failure is shown as it is and not retried', async () => {
        const s = stage('other');
        const r = s.run('writing-app.sh', []);
        assert.strictEqual(r.status, 7);
        assert.deepStrictEqual(s.calls(), ['.']);
        assert.ok(/something else broke/.test(r.stderr) && !/sandbox/.test(r.stdout));
      });
      await test('Linux launcher: a normal start says nothing, and --no-sandbox goes straight through', async () => {
        const s = stage('fine');
        const r = s.run('writing-app.sh', []);
        assert.strictEqual(r.status, 0);
        assert.strictEqual(r.stdout + r.stderr, '');
        const t = stage('sandbox');
        const r2 = t.run('writing-app.sh', ['--no-sandbox']);
        assert.strictEqual(r2.status, 0);
        assert.deepStrictEqual(t.calls(), ['. --no-sandbox']);
        assert.strictEqual(r2.stdout, '');
      });
      await test('Linux setup: "sandbox" runs exactly the two permission commands on the helper', async () => {
        const s = stage('fine');
        const r = s.run('setup.sh', ['sandbox']);
        assert.strictEqual(r.status, 0, r.stdout + r.stderr);
        assert.deepStrictEqual(fs.readFileSync(path.join(s.dir, 'sudo.txt'), 'utf8').trim().split('\n'), ['chown root:root runtime/chrome-sandbox', 'chmod 4755 runtime/chrome-sandbox']);
        fs.rmSync(path.join(s.dir, 'runtime'), { recursive: true });
        const none = s.run('setup.sh', ['sandbox']);
        assert.strictEqual(none.status, 1);
        assert.ok(/not installed yet/.test(none.stdout));
      });
    }
    await test('the App tab is told when the window was started without its sandbox', async () => {
      assert.strictEqual((await api('GET', '/api/update')).json.noSandbox, false);
      const b = startApp(18436, path.join(tmp, 'data-ns'), [], { WRITING_APP_NO_SANDBOX: '1' });
      await b.up;
      assert.strictEqual((await at(b.base)('GET', '/api/update')).noSandbox, true);
      b.proc.kill('SIGTERM');
      await b.exited;
    });
    if (linux) {
      // Launchers that are not KoboldCpp itself: a script that starts the real
      // server as its own child, in ways that used to leave it running.
      const node = process.execPath;
      const script = (name, body) => { const f = path.join(tmp, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f; };
      const wrappers = {
        'ignores a polite stop': script('wrap-stubborn.sh', `MOCK_IGNORE_TERM=1 "${node}" "${mockExe}" "$@" &\nwait`),
        'moved itself to another session': script('wrap-session.sh', `setsid "${node}" "${mockExe}" "$@"`),
        'was left behind by a launcher that exits': script('wrap-daemon.sh', `setsid "${node}" "${mockExe}" "$@" >/dev/null 2>&1 &\nexit 0`),
      };
      const serving = () => fetch('http://127.0.0.1:15004/api/v1/model').then((r) => r.ok, () => false);
      const left = () => procs('mock-kobold.js --model .* --port 15004');
      const loadWith = async (call, exe) => {
        await call('PUT', '/api/connections/kobold', { baseUrl: 'http://127.0.0.1:15004', exePath: exe, modelsDir });
        await call('POST', '/api/kobold/load', { model: models[0].path, contextLength: 4096 });
        const st = await waitFor(async () => { const s = await call('GET', '/api/kobold'); return s.status === 'ready' || s.status === 'failed' ? s : null; });
        assert.strictEqual(st.status, 'ready', JSON.stringify(st));
        assert.ok(await serving());
      };
      for (const [what, exe] of Object.entries(wrappers)) {
        await test(`Unload stops the model server even when it ${what}`, async () => {
          const b = startApp(18437, path.join(tmp, 'data-w'), [], { WRITING_APP_STOP_WAIT_MS: '1200' });
          await b.up;
          const call = at(b.base);
          try {
            await loadWith(call, exe);
            await call('POST', '/api/kobold/stop');
            assert.strictEqual(await serving(), false, 'nothing answers at the address any more');
            await waitFor(() => left().length === 0, 2000);
            assert.deepStrictEqual(left(), []);
            assert.strictEqual((await call('GET', '/api/kobold')).status, 'stopped');
          } finally { b.proc.kill('SIGTERM'); await b.exited; for (const p of left()) { try { process.kill(p, 'SIGKILL'); } catch (e) { /* gone */ } } }
        });
        await test(`closing the app stops the model server even when it ${what}`, async () => {
          const b = startApp(18437, path.join(tmp, 'data-w'), [], {});
          await b.up;
          try {
            await loadWith(at(b.base), exe);
            b.proc.kill('SIGTERM');
            await b.exited;
            await waitFor(() => left().length === 0, 4000);
            assert.deepStrictEqual(left(), []);
            assert.strictEqual(await serving(), false);
          } finally { for (const p of left()) { try { process.kill(p, 'SIGKILL'); } catch (e) { /* gone */ } } }
        });
      }
    }
    if (linux) {
      await test('Unload answers with what is really there afterwards, and the graphics memory', async () => {
        const bin = path.join(tmp, 'gpu-bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, 'nvidia-smi'), '#!/bin/sh\necho "NVIDIA GeForce RTX 3090, 612, 24576"\n', { mode: 0o755 });
        const b = startApp(18437, path.join(tmp, 'data-w'), [], { PATH: `${bin}:${process.env.PATH}` });
        await b.up;
        const call = at(b.base);
        try {
          await call('PUT', '/api/connections/kobold', { baseUrl: 'http://127.0.0.1:15004', exePath: mockExe, modelsDir });
          await call('POST', '/api/kobold/load', { model: models[0].path, contextLength: 4096 });
          await waitFor(async () => (await call('GET', '/api/kobold')).status === 'ready');
          const r = await call('POST', '/api/kobold/stop');
          assert.strictEqual(r.status, 'stopped');
          assert.strictEqual(r.live.running, false);
          assert.deepStrictEqual(r.gpu, [{ name: 'NVIDIA GeForce RTX 3090', usedMb: 612, totalMb: 24576 }]);
        } finally { b.proc.kill('SIGTERM'); await b.exited; }
      });
      await test('a server the app did not start: left alone by Unload, stopped only when asked', async () => {
        const outsider = spawn(process.execPath, [mockExe, '--model', models[0].path, '--port', '15005'], { detached: true, stdio: 'ignore', env: Object.assign({}, process.env, { MOCK_LOAD_MS: '50' }) });
        outsider.unref();
        const b = startApp(18437, path.join(tmp, 'data-w'), [], { WRITING_APP_STOP_WAIT_MS: '1500' });
        await b.up;
        const call = at(b.base);
        const up = () => fetch('http://127.0.0.1:15005/api/v1/model').then((r) => r.ok, () => false);
        try {
          await waitFor(up);
          await call('PUT', '/api/connections/kobold', { baseUrl: 'http://127.0.0.1:15005', exePath: mockExe, modelsDir });
          const seen = await call('GET', '/api/kobold');
          assert.ok(seen.live.running && !seen.managed);
          const refused = await call('POST', '/api/kobold/load', { model: models[0].path, contextLength: 4096 });
          assert.ok(/Stop it/.test(refused.error), JSON.stringify(refused));
          const plain = await call('POST', '/api/kobold/stop');
          assert.strictEqual(plain.live.running, true, 'a plain Unload reports it is still there and does not touch it');
          assert.ok(await up());
          const asked = await call('POST', '/api/kobold/stop', { outside: true });
          assert.strictEqual(asked.live.running, false);
          assert.strictEqual(await up(), false);
          await waitFor(() => procs('mock-kobold.js --model .* --port 15005').length === 0, 2000);
        } finally { b.proc.kill('SIGTERM'); await b.exited; try { process.kill(outsider.pid, 'SIGKILL'); } catch (e) { /* gone */ } }
      });
    }
    await test('finding the program on a port: reads the Linux and Windows listings correctly', async () => {
      const k = require('../lib/kobold.js');
      assert.deepStrictEqual(k.parseSs('LISTEN 0 128 127.0.0.1:5001 0.0.0.0:* users:(("koboldcpp-linux",pid=4321,fd=7),("koboldcpp-linux",pid=4322,fd=7))\n'), [4321, 4322]);
      assert.deepStrictEqual(k.parseSs(''), []);
      const netstat = ['', 'Active Connections', '', '  Proto  Local Address          Foreign Address        State           PID',
        '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1234',
        '  TCP    127.0.0.1:5001         0.0.0.0:0              LISTENING       4321',
        '  TCP    127.0.0.1:50010        0.0.0.0:0              LISTENING       999',
        '  TCP    127.0.0.1:5001         127.0.0.1:60000        ESTABLISHED     777',
        '  TCP    [::1]:5001             [::]:0                 LISTENING       4321', ''].join('\r\n');
      assert.deepStrictEqual(k.parseNetstat(netstat, 5001), [4321]);
      assert.deepStrictEqual(k.parseNetstat(netstat, 500), []);
    });
    await test('after a hard kill, the next start takes back the KoboldCpp left running', async () => {
      const data = path.join(tmp, 'data-e');
      let a = startApp(18432, data, [], {});
      await a.up;
      let call = at(a.base);
      await call('PUT', '/api/connections/kobold', { baseUrl: 'http://127.0.0.1:15003', exePath: mockExe, modelsDir });
      await call('POST', '/api/kobold/load', { model: models[0].path, contextLength: 4096 });
      await waitFor(async () => (await call('GET', '/api/kobold')).status === 'ready');
      a.proc.kill('SIGKILL');
      await a.exited;
      const stillUp = await fetch('http://127.0.0.1:15003/api/v1/model').then((r) => r.ok, () => false);
      assert.ok(stillUp, 'the orphaned KoboldCpp is still running, as it would be on Windows');
      a = startApp(18432, data, [], {});
      await a.up;
      call = at(a.base);
      const st = await call('GET', '/api/kobold');
      assert.ok(st.managed && st.status === 'ready' && st.live.running, JSON.stringify(st));
      await call('POST', '/api/kobold/load', { model: models[2].path, contextLength: 8192 });
      const st2 = await waitFor(async () => { const s = await call('GET', '/api/kobold'); return s.status === 'ready' ? s : null; });
      assert.strictEqual(st2.live.model, 'beta-24b.Q4');
      if (linux) assert.strictEqual(procs('mock-kobold.js --model .* --port 15003').length, 1, 'the orphan was replaced, not doubled');
      await call('POST', '/api/kobold/stop');
      assert.strictEqual((await call('GET', '/api/kobold')).live.running, false);
      a.proc.kill('SIGTERM');
      await a.exited;
    });
  } finally {
    server.kill('SIGTERM');
    cloud.close();
    await sleep(300);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();
