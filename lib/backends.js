'use strict';
// Talking to models: KoboldCpp, OpenAI-compatible services, and Anthropic.
const http = require('http');
const https = require('https');

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// Plain http(s) request that hands back the response stream. Used for
// generation because it has no built-in timeout (large prompts can take a while).
function request(urlStr, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(httpError(400, `Not a valid address: ${urlStr}`)); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method, headers, signal }, resolve);
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function readAll(res) {
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function errorMessageFrom(text) {
  try {
    const j = JSON.parse(text);
    const m = (j.error && (j.error.message || j.error)) || j.message || j.detail;
    if (m) return typeof m === 'string' ? m : JSON.stringify(m);
  } catch (e) { /* not JSON */ }
  return text.slice(0, 400).trim();
}

async function* sse(res) {
  const dec = new TextDecoder();
  let buf = '';
  const parse = (raw) => {
    const ev = { event: 'message', data: '' };
    const data = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'event') ev.event = value;
      else if (field === 'data') data.push(value);
    }
    ev.data = data.join('\n');
    return ev;
  };
  for await (const chunk of res) {
    buf += dec.decode(chunk, { stream: true });
    let m;
    while ((m = /\r?\n\r?\n/.exec(buf))) {
      const raw = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      if (raw.trim()) yield parse(raw);
    }
  }
  if (buf.trim()) yield parse(buf);
}

// Drops <think>...</think> blocks from a stream of text, even when a tag is
// split across chunks.
class ThinkFilter {
  constructor() { this.buf = ''; this.inside = false; this.closeTag = ''; this.justClosed = false; }
  feed(chunk) {
    this.buf += chunk;
    let out = '';
    for (;;) {
      if (this.inside) {
        const end = this.buf.indexOf(this.closeTag);
        if (end < 0) {
          this.buf = this.buf.slice(-(this.closeTag.length - 1)); // keep only what could be a split closing tag
          return out;
        }
        this.buf = this.buf.slice(end + this.closeTag.length);
        this.inside = false;
        this.justClosed = true;
        continue;
      }
      if (this.justClosed) {
        this.buf = this.buf.replace(/^\s+/, '');
        if (!this.buf) return out;
        this.justClosed = false;
      }
      const m = /<(think|thinking)>/.exec(this.buf);
      if (m) {
        out += this.buf.slice(0, m.index);
        this.buf = this.buf.slice(m.index + m[0].length);
        this.inside = true;
        this.closeTag = `</${m[1]}>`;
        continue;
      }
      // Hold back a trailing fragment that might be the start of a tag.
      const lt = this.buf.lastIndexOf('<');
      if (lt >= 0 && '<thinking>'.startsWith(this.buf.slice(lt))) {
        out += this.buf.slice(0, lt);
        this.buf = this.buf.slice(lt);
      } else {
        out += this.buf;
        this.buf = '';
      }
      return out;
    }
  }
  flush() {
    const rest = this.inside ? '' : this.buf;
    this.buf = '';
    return rest;
  }
}

function trimSlash(u) { return String(u || '').replace(/\/+$/, ''); }
function koboldBase(conn) { return trimSlash(conn.baseUrl).replace('//localhost', '//127.0.0.1'); }

async function fetchJson(url, opts = {}, timeoutMs = 4000) {
  const res = await fetch(url, Object.assign({ signal: AbortSignal.timeout(timeoutMs) }, opts));
  const text = await res.text();
  if (!res.ok) throw httpError(res.status, errorMessageFrom(text) || `Request failed (${res.status})`);
  return JSON.parse(text);
}

// --- KoboldCpp helpers -----------------------------------------------------

async function koboldInfo(conn) {
  const base = koboldBase(conn);
  try {
    const model = await fetchJson(`${base}/api/v1/model`, {}, 1500);
    let maxContext = null;
    try { maxContext = (await fetchJson(`${base}/api/extra/true_max_context_length`, {}, 1500)).value; } catch (e) { /* older builds */ }
    return { running: true, model: String(model.result || '').replace(/^koboldcpp\//, ''), maxContext };
  } catch (e) {
    return { running: false, model: null, maxContext: null };
  }
}

async function koboldCount(conn, text) {
  const j = await fetchJson(`${koboldBase(conn)}/api/extra/tokencount`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: text }),
  }, 20000);
  if (typeof j.value !== 'number' || j.value < 0) throw new Error('KoboldCpp could not count tokens.');
  return j.value;
}

async function koboldAbort(conn) {
  try {
    await fetch(`${koboldBase(conn)}/api/extra/abort`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
  } catch (e) { /* nothing to stop */ }
}

// --- Model lists -----------------------------------------------------------

async function listModels(conn) {
  if (conn.type === 'sample') return [];
  const base = trimSlash(conn.baseUrl);
  if (conn.type === 'anthropic') {
    if (!conn.apiKey) throw httpError(400, 'Add an API key first.');
    const j = await fetchJson(`${base}/models?limit=1000`, { headers: { 'x-api-key': conn.apiKey, 'anthropic-version': '2023-06-01' } }, 15000);
    return (j.data || []).map((m) => m.id);
  }
  const headers = conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {};
  const j = await fetchJson(`${base}/models`, { headers }, 15000);
  return (j.data || []).map((m) => m.id).sort((a, b) => a.localeCompare(b));
}

// --- Generation ------------------------------------------------------------

// Sends the request, retrying once or twice when a service rejects a setting
// (some hosted models refuse temperature or want a differently named length field).
async function postWithFallback(url, headers, variants, signal, name) {
  let lastErr = null;
  for (const body of variants) {
    let res;
    try {
      res = await request(url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: JSON.stringify(body), signal });
    } catch (e) {
      if (signal && signal.aborted) throw e;
      throw httpError(502, `Couldn't reach ${name} at ${new URL(url).origin}${e.code ? ` (${e.code})` : ''}.`);
    }
    if (res.statusCode >= 200 && res.statusCode < 300) return res;
    const msg = errorMessageFrom(await readAll(res));
    lastErr = httpError(res.statusCode === 401 || res.statusCode === 403 ? 401 : 502, `${name} answered ${res.statusCode}: ${msg || 'no details given'}`);
    if (res.statusCode !== 400) break;
  }
  throw lastErr;
}

function openAiVariants(conn, base) {
  const isOpenAi = /(^|\.)openai\.com$/i.test(new URL(conn.baseUrl).hostname);
  const a = isOpenAi ? 'max_completion_tokens' : 'max_tokens';
  const b = isOpenAi ? 'max_tokens' : 'max_completion_tokens';
  return [
    Object.assign({}, base, { temperature: conn.temperature, [a]: conn.maxOutput }),
    Object.assign({}, base, { [a]: conn.maxOutput }),
    Object.assign({}, base, { [b]: conn.maxOutput }),
  ];
}

async function* streamOpenAi(res) {
  let finish = null;
  for await (const ev of sse(res)) {
    if (ev.data === '[DONE]') break;
    let j;
    try { j = JSON.parse(ev.data); } catch (e) { continue; }
    if (j.error) throw httpError(502, typeof j.error === 'string' ? j.error : j.error.message || 'The service reported an error.');
    const c = j.choices && j.choices[0];
    if (!c) continue;
    const text = (c.delta && typeof c.delta.content === 'string' && c.delta.content) || (typeof c.text === 'string' && c.text) || '';
    if (c.finish_reason) finish = c.finish_reason;
    if (text) yield text;
  }
  return finish;
}

async function* streamAnthropic(res) {
  let finish = null;
  for await (const ev of sse(res)) {
    let j;
    try { j = JSON.parse(ev.data); } catch (e) { continue; }
    if (j.type === 'error') throw httpError(502, (j.error && j.error.message) || 'Anthropic reported an error.');
    if (j.type === 'content_block_delta' && j.delta && j.delta.type === 'text_delta' && j.delta.text) yield j.delta.text;
    if (j.type === 'message_delta' && j.delta && j.delta.stop_reason) finish = j.delta.stop_reason === 'max_tokens' ? 'length' : j.delta.stop_reason;
  }
  return finish;
}

// The stand-in writer: no model involved. It says what the request carried so
// the lore, memory and trimming can be checked by eye.
async function* sampleStream({ conn, report, signal, reply }) {
  let text = reply || (`[Sample text. No model is running. ${report}]\n\n`
    + 'This paragraph stands in for the continuation a model would write. It arrives a word at a time so you can watch the editor fill, press Stop part-way, then try Undo and Retry.\n\n'
    + 'A second paragraph follows, so paragraph breaks and saving to the vault file can be checked as well.');
  const limit = reply ? Infinity : Math.max(120, Math.floor(conn.maxOutput * 3.6));
  const cut = text.length > limit;
  if (cut) text = text.slice(0, text.lastIndexOf(' ', limit));
  const delay = Number(process.env.SAMPLE_DELAY || 18);
  for (const piece of text.match(/\S+\s*|\s+/g) || []) {
    if (signal && signal.aborted) return 'stop';
    await new Promise((r) => setTimeout(r, delay));
    yield piece;
  }
  return cut ? 'length' : 'stop';
}

// Yields pieces of text; returns the reason generation stopped.
async function* generate({ conn, built, signal, report }) {
  let res;
  let stream;
  if (conn.type === 'sample') {
    stream = sampleStream({ conn, report, signal, reply: built.sampleReply });
  } else if (conn.type === 'kobold') {
    const base = koboldBase(conn);
    const samplers = { max_tokens: conn.maxOutput, temperature: conn.temperature, top_p: 1, top_k: 0, min_p: conn.minP, rep_pen: conn.repPen, stream: true };
    if (built.style === 'raw') {
      res = await postWithFallback(`${base}/v1/completions`, {}, [Object.assign({ prompt: built.prompt }, samplers)], signal, 'KoboldCpp');
    } else {
      res = await postWithFallback(`${base}/v1/chat/completions`, {}, [Object.assign({ messages: built.messages }, samplers)], signal, 'KoboldCpp');
    }
    stream = streamOpenAi(res);
  } else if (conn.type === 'anthropic') {
    if (!conn.apiKey) throw httpError(400, `Add an API key for ${conn.name} in the Model tab.`);
    if (!conn.model) throw httpError(400, `Pick a model for ${conn.name} in the Model tab.`);
    const base = { model: conn.model, max_tokens: conn.maxOutput, system: built.system, messages: built.messages.filter((m) => m.role !== 'system'), stream: true };
    res = await postWithFallback(`${trimSlash(conn.baseUrl)}/messages`, { 'x-api-key': conn.apiKey, 'anthropic-version': '2023-06-01' },
      [Object.assign({}, base, { temperature: Math.min(1, conn.temperature) }), base], signal, conn.name);
    stream = streamAnthropic(res);
  } else {
    if (!conn.model) throw httpError(400, `Pick a model for ${conn.name} in the Model tab.`);
    const headers = { 'X-Title': 'Writing App' };
    if (conn.apiKey) headers.Authorization = `Bearer ${conn.apiKey}`;
    res = await postWithFallback(`${trimSlash(conn.baseUrl)}/chat/completions`, headers,
      openAiVariants(conn, { model: conn.model, messages: built.messages, stream: true }), signal, conn.name);
    stream = streamOpenAi(res);
  }

  const filter = new ThinkFilter();
  let finish = null;
  for (;;) {
    let step;
    try { step = await stream.next(); } catch (e) {
      if ((signal && signal.aborted) || e.status) throw e;
      throw httpError(502, `The connection to ${conn.name} dropped part-way through the reply.`);
    }
    if (step.done) { finish = step.value; break; }
    const visible = filter.feed(step.value);
    if (visible) yield visible;
  }
  const rest = filter.flush();
  if (rest) yield rest;
  return finish;
}

module.exports = { generate, listModels, koboldInfo, koboldCount, koboldAbort, koboldBase, ThinkFilter, sse, httpError };
