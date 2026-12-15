'use strict';
/* Writing App: browser side. No framework; everything is plain DOM. */

const $ = (id) => document.getElementById(id);
const fmt = (n) => Math.round(n).toLocaleString('en-US');

const S = {
  config: null,
  projects: [],
  project: null,
  notes: [],
  kobold: null,
  koboldModels: null,
  cloudModels: {},
  doc: { path: '', mtimeMs: null, dirty: false, saving: false, conflict: false },
  preview: null,
  generating: null,
  lastGen: null,
  tab: 'lore',
  mode: 'write',        // 'write' or 'editor'
  chat: [],             // the conversation with the editor; never saved anywhere
  chatBusy: null,
  koboldChoice: { writer: '', editor: '' },
  loreFilter: '',
};

const editor = $('editor');

// ---------------------------------------------------------------- helpers

async function api(method, url, body) {
  const res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let json = {};
  try { json = await res.json(); } catch (e) { /* empty body */ }
  if (!res.ok) {
    const err = new Error(json.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = json;
    throw err;
  }
  return json;
}

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'value') node.value = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

function activeConn() { return S.config.connections.find((c) => c.id === S.config.active) || S.config.connections[0]; }
function conn(id) { return S.config.connections.find((c) => c.id === id); }

function showBanner(message, actions, kind) {
  const b = $('banner');
  b.className = `banner${kind ? ` ${kind}` : ''}`;
  b.replaceChildren(el('span', { text: message }), ...(actions || []), el('button', { class: 'link', text: 'Dismiss', onclick: hideBanner }));
  b.hidden = false;
}
function hideBanner() { $('banner').hidden = true; }

function debounce(fn, ms) {
  let t = null;
  const wrapped = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  wrapped.now = (...a) => { clearTimeout(t); return fn(...a); };
  return wrapped;
}

// ---------------------------------------------------------------- boot

async function boot() {
  const state = await api('GET', '/api/state');
  S.config = state.config;
  S.projects = state.projects;
  S.kobold = state.kobold;
  // Spell checking is switched on only inside the app shell, where it is done by
  // the operating system on this computer. A web browser may send typed text to its maker for it.
  document.body.spellcheck = state.shell === 'electron';
  applyTheme();
  document.documentElement.style.setProperty('--editor-size', `${S.config.fontSize}px`);
  S.project = S.projects.find((p) => p.id === S.config.activeProject) || S.projects[0] || null;
  renderHeader();
  renderConnSelect();
  renderChip();
  selectTab(S.tab);
  api('GET', '/api/update').then((u) => {
    S.update = u;
    if (u.justUpdated) showBanner(`Updated to build ${u.justUpdated.short}${u.justUpdated.message ? `: "${u.justUpdated.message}"` : ''}. Your writing as it was before the update is saved in ${u.justUpdated.backup}`, [], 'info');
  }).catch(() => {});
  if (!S.project) { showEmpty(); $('projectDialog').showModal(); return; }
  await loadProject();
}

function applyTheme() {
  if (S.config.theme === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', S.config.theme);
  $('themeSelect').value = S.config.theme;
}

// ---------------------------------------------------------------- header

function renderHeader() {
  const sel = $('projectSelect');
  sel.replaceChildren(
    ...S.projects.map((p) => el('option', { value: p.id, text: p.name, selected: S.project && p.id === S.project.id })),
    el('option', { value: '__new', text: 'New project…' }),
  );
  if (!S.projects.length) sel.prepend(el('option', { value: '', text: 'No project yet', selected: true }));
  $('docButton').textContent = S.doc.path || 'No document open';
  $('docButton').disabled = !S.project || !!S.generating;
  sel.disabled = !!S.generating;
}

$('projectSelect').addEventListener('change', async (e) => {
  if (e.target.value === '__new') { renderHeader(); $('projectDialog').showModal(); return; }
  await saveNow();
  S.project = S.projects.find((p) => p.id === e.target.value) || null;
  await api('PUT', '/api/config', { activeProject: S.project ? S.project.id : null });
  await loadProject();
});

$('themeSelect').addEventListener('change', async (e) => {
  S.config.theme = e.target.value;
  applyTheme();
  await api('PUT', '/api/config', { theme: S.config.theme });
});

for (const [id, step] of [['fontDown', -1], ['fontUp', 1]]) {
  $(id).addEventListener('click', async () => {
    S.config.fontSize = Math.max(13, Math.min(30, S.config.fontSize + step));
    document.documentElement.style.setProperty('--editor-size', `${S.config.fontSize}px`);
    await api('PUT', '/api/config', { fontSize: S.config.fontSize });
  });
}

$('panelBtn').addEventListener('click', () => $('app').classList.toggle('no-panel'));

// ---------------------------------------------------------------- project + document

async function loadProject() {
  S.chat = []; // the editor's conversation belongs to the project it was about
  S.doc = { path: '', mtimeMs: null, dirty: false, saving: false, conflict: false };
  S.lastGen = null;
  S.preview = null;
  hideBanner();
  renderHeader();
  try {
    await refreshNotes();
  } catch (e) {
    S.notes = [];
    showBanner(e.message);
  }
  if (S.project.documentPath) await openDoc(S.project.documentPath, true);
  else showEmpty();
  renderTab();
  renderMeter();
  renderChat();
}

async function refreshNotes(fresh) {
  S.notes = (await api('GET', `/api/projects/${S.project.id}/notes${fresh ? '?fresh=1' : ''}`)).notes;
}

function showEmpty() {
  editor.hidden = true;
  const box = $('empty');
  box.hidden = false;
  if (!S.project) {
    box.replaceChildren(
      el('h1', { text: 'Point it at a vault' }),
      el('p', { text: 'Create a project for an Obsidian vault. Its notes become your lore, and you write straight into one of them.' }),
      el('div', { class: 'actions' },
        el('button', { class: 'primary', text: 'New project', onclick: () => $('projectDialog').showModal() }),
        el('button', { text: 'Open the sample project', onclick: openSample })),
    );
  } else {
    box.replaceChildren(
      el('h1', { text: 'Pick the note you want to write in' }),
      el('p', { text: `Open an existing note from ${S.project.name}, or start a new one. Whatever is written here is saved into that file.` }),
      el('button', { class: 'primary', text: 'Open a document', onclick: openDocDialog }),
    );
  }
  updateButtons();
}

async function openDoc(path, quiet) {
  try {
    const d = await api('GET', `/api/projects/${S.project.id}/doc?path=${encodeURIComponent(path)}`);
    S.doc = { path, mtimeMs: d.mtimeMs, dirty: false, saving: false, conflict: false };
    S.lastGen = null;
    editor.value = d.content;
    editor.hidden = false;
    $('empty').hidden = true;
    if (S.project.documentPath !== path) {
      S.project.documentPath = path;
      await api('PUT', `/api/projects/${S.project.id}`, { documentPath: path });
      await refreshNotes();
    }
    setPastEnd();
    showEnd();
    editor.setSelectionRange(editor.value.length, editor.value.length);
    showEnd();
    setSaveState('');
    renderHeader();
    updateWordCount();
    updateButtons();
    renderTab();
    schedulePreview.now();
  } catch (e) {
    if (!quiet) throw e;
    showEmpty();
    showBanner(`Couldn't open ${path}: ${e.message}`);
  }
}

function setSaveState(text) { $('saveState').textContent = text; }

function updateWordCount() {
  const words = (editor.value.match(/\S+/g) || []).length;
  $('wordCount').textContent = S.doc.path ? `${fmt(words)} words` : '';
}

async function saveNow(force) {
  if (!S.doc.path || !S.project || S.doc.saving || (!S.doc.dirty && !force)) return;
  if ((S.doc.conflict || S.doc.gone) && !force) return;
  S.doc.saving = true;
  const sending = editor.value;
  try {
    const r = await api('PUT', `/api/projects/${S.project.id}/doc`, { path: S.doc.path, content: sending, baseMtimeMs: S.doc.mtimeMs, force: !!force });
    S.doc.mtimeMs = r.mtimeMs;
    S.doc.conflict = false;
    S.doc.gone = false;
    if (/^Couldn't save/.test($('banner').textContent)) hideBanner();
    S.doc.dirty = editor.value !== sending;
    setSaveState(S.doc.dirty ? 'Saving…' : 'Saved');
    if (S.doc.dirty) scheduleSave();
  } catch (e) {
    if (e.status === 409 && e.data.gone) showGone();
    else if (e.status === 409) showConflict();
    else {
      // Usually the app's own server has been closed. Keep the text and keep trying.
      setSaveState('Not saved');
      showBanner(`Couldn't save: ${e.status ? e.message : "the app isn't answering. Your text is still here; it will be saved when the app is running again."}`);
      setTimeout(() => saveNow(), 5000);
    }
  } finally {
    S.doc.saving = false;
  }
}
const scheduleSave = debounce(() => saveNow(), 1200);

function showConflict() {
  S.doc.conflict = true;
  setSaveState('Not saved');
  showBanner('This file was changed outside the app (in Obsidian, or by sync) while you had unsaved edits here.', [
    el('button', { class: 'link', text: 'Load the file from disk', onclick: async () => { hideBanner(); await openDoc(S.doc.path); } }),
    el('button', { class: 'link', text: 'Keep what is here', onclick: async () => { hideBanner(); await saveNow(true); } }),
  ]);
}

function showGone() {
  S.doc.gone = true;
  setSaveState('Not saved');
  showBanner(`${S.doc.path} has been moved, renamed or deleted outside the app, so saving is paused.`, [
    el('button', { class: 'link', text: 'Save it here again', onclick: async () => { hideBanner(); await saveNow(true); } }),
    el('button', { class: 'link', text: 'Open another document', onclick: async () => { hideBanner(); try { await refreshNotes(true); } catch (e) { /* show what we have */ } openDocDialog(); } }),
  ]);
}

editor.addEventListener('input', () => {
  placeMark();
  S.doc.dirty = true;
  setSaveState('Saving…');
  scheduleSave();
  updateWordCount();
  schedulePreview();
});

// Pick up edits made in Obsidian while the app is open.
setInterval(async () => {
  if (!S.project || !S.doc.path || S.generating || S.doc.saving || S.doc.conflict || S.doc.gone || document.hidden) return;
  try {
    const st = await api('GET', `/api/projects/${S.project.id}/doc/stat?path=${encodeURIComponent(S.doc.path)}`);
    if (st.mtimeMs === null) return showGone();
    if (S.doc.saving || Math.abs(st.mtimeMs - S.doc.mtimeMs) <= 2) return;
    if (S.doc.dirty) return showConflict();
    const keep = editor.scrollTop;
    const d = await api('GET', `/api/projects/${S.project.id}/doc?path=${encodeURIComponent(S.doc.path)}`);
    if (S.doc.dirty || S.generating) return;
    editor.value = d.content;
    editor.scrollTop = keep;
    S.doc.mtimeMs = d.mtimeMs;
    S.lastGen = null;
    setSaveState('Reloaded from disk');
    updateWordCount();
    updateButtons();
    schedulePreview();
  } catch (e) { /* try again on the next tick */ }
}, 4000);

window.addEventListener('beforeunload', (e) => {
  if (S.doc.dirty) { saveNow(); e.preventDefault(); e.returnValue = ''; }
});

// ---------------------------------------------------------------- document dialog

function openDocDialog() {
  $('docFilter').value = '';
  $('newDocName').value = '';
  $('docError').hidden = true;
  renderDocList();
  $('docDialog').showModal();
  $('docFilter').focus();
}
$('docButton').addEventListener('click', async () => { if (S.project) { try { await refreshNotes(true); } catch (e) { /* list what we have */ } openDocDialog(); } });
$('docFilter').addEventListener('input', renderDocList);

function renderDocList() {
  const q = $('docFilter').value.trim().toLowerCase();
  const list = S.notes.filter((n) => !q || n.rel.toLowerCase().includes(q)).slice(0, 400);
  $('docList').replaceChildren(
    ...(list.length ? list.map((n) => el('button', {
      type: 'button',
      onclick: async () => { await saveNow(); $('docDialog').close(); await openDoc(n.rel, true); },
    }, n.rel.replace(/\.md$/i, ''), el('small', { text: n.rel === S.doc.path ? 'open now' : `${fmt(n.tokens)} tokens` })))
      : [el('p', { text: S.notes.length ? 'No notes match.' : 'This vault has no .md notes yet. Create a document below.' })]),
  );
}

$('newDocBtn').addEventListener('click', createDoc);
$('newDocName').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); createDoc(); } });
async function createDoc() {
  const name = $('newDocName').value.trim();
  if (!name) return;
  try {
    await saveNow();
    const made = await api('POST', `/api/projects/${S.project.id}/doc`, { path: name });
    S.project.documentPath = made.path;
    await refreshNotes();
    $('docDialog').close();
    await openDoc(made.path, true);
    editor.focus();
  } catch (e) {
    $('docError').textContent = e.message;
    $('docError').hidden = false;
  }
}

// ---------------------------------------------------------------- project dialog

$('projectCreate').addEventListener('click', async () => {
  const err = $('projectError');
  err.hidden = true;
  try {
    const r = await api('POST', '/api/projects', { name: $('newProjectName').value, vaultPath: $('newProjectPath').value });
    S.projects = r.projects;
    S.project = S.projects.find((p) => p.id === r.project.id);
    S.config.activeProject = S.project.id;
    $('projectDialog').close();
    $('newProjectName').value = '';
    $('newProjectPath').value = '';
    await loadProject();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
});

async function openSample() {
  try {
    await saveNow();
    const r = await api('POST', '/api/projects/sample');
    S.projects = r.projects;
    S.config = r.config;
    S.project = S.projects.find((p) => p.id === r.project.id);
    if ($('projectDialog').open) $('projectDialog').close();
    renderConnSelect();
    renderChip();
    await loadProject();
  } catch (e) {
    showBanner(e.message);
  }
}
$('sampleBtn').addEventListener('click', openSample);

// ---------------------------------------------------------------- context meter

const schedulePreview = debounce(async () => {
  if (!S.project || !S.doc.path || S.generating) return;
  try {
    S.preview = await api('POST', `/api/projects/${S.project.id}/preview`, { story: storyTail(), direction: $('direction').value });
  } catch (e) {
    S.preview = { error: e.message };
  }
  renderMeter();
  if (S.tab === 'lore') renderLore();
}, 600);

function storyTail() {
  const limit = Math.max(20000, (activeConn().contextLength || 16384) * 6);
  return editor.value.length > limit ? editor.value.slice(-limit) : editor.value;
}

function renderMeter() {
  const bar = $('meterBar');
  const legend = $('meterLegend');
  const p = S.preview;
  if (!p || (!p.breakdown && !p.error)) { bar.replaceChildren(); legend.replaceChildren(); bar.classList.remove('over'); return; }
  if (p.error) {
    bar.replaceChildren();
    bar.classList.add('over');
    legend.replaceChildren(el('span', { class: 'warn', text: p.error }));
    return;
  }
  const b = p.breakdown;
  const over = b.used > b.context;
  bar.classList.toggle('over', over);
  const pct = (n) => `${Math.max(0, (n / b.context) * 100)}%`;
  bar.replaceChildren(
    el('i', { class: 'seg-instr', style: `flex: 0 0 ${pct(b.instructions)}` }),
    el('i', { class: 'seg-memo', style: `flex: 0 0 ${pct(b.memory || 0)}` }),
    el('i', { class: 'seg-lore', style: `flex: 0 0 ${pct(b.lore)}` }),
    el('i', { class: 'seg-dir', style: `flex: 0 0 ${pct(b.direction || 0)}` }),
    el('i', { class: 'seg-story', style: `flex: 0 0 ${pct(b.story)}` }),
    el('i', { style: 'flex: 1 1 0' }),
    el('i', { class: 'seg-reply', style: `flex: 0 0 ${pct(b.reply)}` }),
  );
  const n = p.lore.included.length;
  const items = [
    el('span', { class: 'key instr' }, 'Instructions ', el('b', { text: fmt(b.instructions) })),
    b.memory ? el('span', { class: 'key memo' }, 'Memory ', el('b', { text: fmt(b.memory) })) : null,
    el('span', { class: 'key lore' }, 'Lore ', el('b', { text: fmt(b.lore) }), ` (${n} ${n === 1 ? 'note' : 'notes'})`),
    b.direction ? el('span', { class: 'key dir' }, 'Direction ', el('b', { text: fmt(b.direction) })) : null,
    el('span', { class: 'key story' }, 'Story ', el('b', { text: fmt(b.story) }), p.truncated ? ' (earlier text left out)' : ''),
    el('span', { class: 'key reply' }, 'Reply ', el('b', { text: fmt(b.reply) })),
  ];
  if (p.lore.skipped.length) {
    items.push(el('button', { class: 'link warn', text: `${p.lore.skipped.length} lore ${p.lore.skipped.length === 1 ? "note doesn't" : "notes don't"} fit`, onclick: () => selectTab('lore') }));
  }
  items.push(el('span', { class: 'total', text: `${fmt(Math.min(b.used, 9e9))} of ${fmt(b.context)} tokens` }));
  legend.replaceChildren(...items.filter(Boolean));
}

// ---------------------------------------------------------------- generation

function updateButtons() {
  const has = !!S.doc.path && !!S.project;
  const go = $('goBtn');
  go.disabled = !has || (!S.generating && !!swapNeeded());
  go.textContent = S.generating ? 'Stop' : 'Continue';
  go.classList.toggle('stop', !!S.generating);
  $('docButton').disabled = !S.project || !!S.generating;
  $('projectSelect').disabled = !!S.generating;
  $('undoBtn').disabled = !has || !!S.generating || !S.lastGen;
  $('retryBtn').disabled = !has || !!S.generating || !S.lastGen;
  $('direction').disabled = !has;
  placeMark();
}

async function generate(direction) {
  if (S.generating || !S.doc.path) return;
  hideBanner();
  const start = editor.value.length;
  const gen = { ac: new AbortController(), start, text: '', direction, failed: false };
  S.generating = gen;
  editor.readOnly = true;
  showFrom(); // the new passage starts near the top of the page and the view stays there
  updateButtons();
  try {
    const res = await fetch(`/api/projects/${S.project.id}/generate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: gen.ac.signal,
      body: JSON.stringify({ story: storyTail(), direction }),
    });
    if (!(res.headers.get('content-type') || '').includes('ndjson')) {
      let msg = `Request failed (${res.status})`;
      try { msg = (await res.json()).error || msg; } catch (e) { /* keep default */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.type === 'meta') { S.preview = Object.assign({}, S.preview, ev); renderMeter(); if (S.tab === 'lore') renderLore(); }
        else if (ev.type === 'text') appendText(gen, ev.text);
        else if (ev.type === 'done' && typeof ev.keep === 'number' && ev.keep < gen.text.length) {
          // The reply ran out mid-sentence: keep the whole sentences, drop the fragment.
          gen.text = gen.text.slice(0, ev.keep);
          editor.value = editor.value.slice(0, gen.start + ev.keep);
        }
        else if (ev.type === 'error') throw new Error(ev.message);
      }
    }
  } catch (e) {
    if (!gen.ac.signal.aborted) { gen.failed = true; showBanner(e.message, /Model tab/.test(e.message) ? [el('button', { class: 'link', text: 'Open Model tab', onclick: () => selectTab('model') })] : []); }
  }
  S.generating = null;
  editor.readOnly = false;
  if (gen.text) {
    S.lastGen = { start: gen.start, text: gen.text, direction };
    S.doc.dirty = true;
    setSaveState('Saving…');
    await saveNow();
    if (!gen.failed && !gen.ac.signal.aborted) { $('direction').value = ''; fitBox($('direction')); directionHint(); }
  }
  updateWordCount();
  updateButtons();
  schedulePreview();
  // Hand the page back for typing without moving it: the reader is still at the top of the new passage.
  const keep = editor.scrollTop;
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(editor.value.length, editor.value.length);
  editor.scrollTop = keep;
}

// New text is added without moving the view, so it can be read from where it began.
function appendText(gen, text) {
  const keep = editor.scrollTop;
  gen.text += text;
  editor.value += text;
  editor.scrollTop = keep;
  if (!gen.marked && gen.text.trim()) { gen.marked = true; placeMark(); }
}

// The page can always be scrolled until its last line sits near the top. That is
// what lets a new passage begin near the top with room below it to fill.
function lineHeight() { return parseFloat(getComputedStyle(editor).lineHeight) || 28; }
function setPastEnd() {
  if (!editor.clientHeight) return;
  editor.style.paddingBottom = `${Math.max(160, editor.clientHeight - Math.round(lineHeight() * 5))}px`;
}
function textBottom() { return editor.scrollHeight - (parseFloat(getComputedStyle(editor).paddingBottom) || 0); }
// The last screenful of text, with some air under it.
function showEnd() { editor.scrollTop = Math.max(0, textBottom() + Math.min(320, editor.clientHeight * 0.4) - editor.clientHeight); }
// The last few lines of what is already written at the top, the rest of the page free for what comes next.
function showFrom() { editor.scrollTop = Math.max(0, textBottom() - Math.round(lineHeight() * 4)); }
if (window.ResizeObserver) new ResizeObserver(setPastEnd).observe(editor);

// A text box that grows with what is typed, up to a share of the window.
function fitBox(box) {
  const max = Math.max(120, Math.round(window.innerHeight * 0.4));
  box.style.height = 'auto';
  box.style.overflowY = 'hidden';
  const want = box.scrollHeight + 2;
  if (want > box.offsetHeight) box.style.height = `${Math.min(want, max)}px`;
  if (want > max) box.style.overflowY = 'auto';
}

// ---- the marker beside the newest passage
// The story file stays clean: nothing is written into the text. A small marker
// in the margin shows where the newest passage begins and remembers the
// direction that produced it (for this session only).
function measureY(at) {
  const cs = getComputedStyle(editor);
  const mirror = document.createElement('div');
  for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'tabSize', 'paddingLeft', 'paddingRight', 'paddingTop']) mirror.style[k] = cs[k];
  Object.assign(mirror.style, { position: 'absolute', visibility: 'hidden', left: '-99999px', top: '0', boxSizing: 'border-box', width: `${editor.clientWidth}px`, whiteSpace: 'pre-wrap', overflowWrap: 'break-word' });
  const probe = document.createElement('span');
  probe.textContent = (editor.value.slice(at, at + 80).match(/^\S+/) || ['x'])[0]; // the first word, so it wraps as it does on the page
  mirror.append(document.createTextNode(editor.value.slice(0, at)), probe);
  document.body.append(mirror);
  const y = probe.offsetTop;
  mirror.remove();
  return y;
}

function placeMark() {
  const mark = $('genMark');
  const g = S.generating || S.lastGen;
  const shown = g && g.text && g.text.trim() && !editor.hidden && S.mode !== 'editor' && editor.value.substr(g.start, g.text.length) === g.text;
  if (!shown) { mark.hidden = true; return; }
  const at = g.start + (g.text.length - g.text.trimStart().length);
  const key = `${at}/${editor.clientWidth}/${getComputedStyle(editor).fontSize}`;
  if (g.markKey !== key) { g.markY = measureY(at); g.markKey = key; }
  const lh = lineHeight();
  const y = g.markY - editor.scrollTop;
  if (y < -2 || y > editor.clientHeight - lh) { mark.hidden = true; return; }
  mark.hidden = false;
  mark.style.top = `${editor.offsetTop + editor.clientTop + y + Math.round((lh - 18) / 2)}px`;
  mark.style.left = `${editor.offsetLeft + editor.clientLeft + (parseFloat(getComputedStyle(editor).paddingLeft) || 28) - 24}px`;
  mark.classList.toggle('plain', !g.direction);
  mark.title = g.direction
    ? `This passage began here. Click to put its direction back in the box:\n\n${g.direction.length > 400 ? `${g.direction.slice(0, 400)}…` : g.direction}`
    : 'This passage began here. It was written without a direction.';
}

// Puts a direction back in the box so it can be changed and sent again.
function restoreDirection(text, ask) {
  const box = $('direction');
  if (!text || box.value.trim() === text) { box.focus(); return; }
  if (ask && box.value.trim() && !confirm('Replace what is in the direction box with the direction that produced this passage?')) return;
  box.value = text;
  fitBox(box);
  directionHint();
  schedulePreview();
  box.focus();
}

$('genMark').addEventListener('click', () => { const g = S.generating || S.lastGen; if (g && g.direction) restoreDirection(g.direction, true); });
editor.addEventListener('scroll', placeMark);
window.addEventListener('resize', debounce(placeMark, 120));

// A long direction is often draft text to be reworked, and the reply length caps what comes back.
function directionHint() {
  const hint = $('directionHint');
  const words = ($('direction').value.trim().match(/\S+/g) || []).length;
  const room = Math.max(30, Math.round(((activeConn().maxOutput || 400) * 0.7) / 10) * 10);
  hint.hidden = words <= room;
  if (!hint.hidden) hint.textContent = `This direction is about ${fmt(words)} words and the reply limit allows about ${fmt(room)}. If you want all of it rewritten, raise Reply limit in the Model tab first.`;
}

function removeLastPassage() {
  const g = S.lastGen;
  if (!g) return false;
  const v = editor.value;
  if (v.substr(g.start, g.text.length) !== g.text) {
    showBanner("The last passage has been edited since it was written, so it can't be removed automatically. Delete it by hand.");
    S.lastGen = null;
    updateButtons();
    return false;
  }
  editor.value = v.slice(0, g.start) + v.slice(g.start + g.text.length);
  S.lastGen = null;
  S.doc.dirty = true;
  setSaveState('Saving…');
  scheduleSave();
  updateWordCount();
  updateButtons();
  return true;
}

$('goBtn').addEventListener('click', () => {
  if (S.generating) S.generating.ac.abort();
  else generate($('direction').value.trim());
});
$('undoBtn').addEventListener('click', () => {
  const g = S.lastGen;
  if (!removeLastPassage()) return;
  // The direction that produced it comes back, so it can be changed and sent again.
  if (g && g.direction && !$('direction').value.trim()) restoreDirection(g.direction, false);
  schedulePreview();
});
$('retryBtn').addEventListener('click', () => {
  const g = S.lastGen;
  if (!g) return;
  const direction = $('direction').value.trim() || g.direction;
  if (removeLastPassage()) generate(direction);
});
// Enter sends; Shift+Enter makes a new line, so a direction can run to paragraphs.
$('direction').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  e.stopPropagation();
  if (!S.generating) generate($('direction').value.trim());
});
$('direction').addEventListener('input', () => { fitBox($('direction')); directionHint(); schedulePreview(); });
window.addEventListener('resize', () => { fitBox($('direction')); fitBox($('chatInput')); });
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!S.generating && S.doc.path) generate($('direction').value.trim()); }
  if (e.key === 'Escape' && S.generating) { e.preventDefault(); S.generating.ac.abort(); }
});

// ---------------------------------------------------------------- side panel

function selectTab(name) {
  S.tab = name;
  $('app').classList.remove('no-panel');
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const t of ['lore', 'memory', 'model', 'project', 'app']) $(`tab-${t}`).hidden = t !== name;
  renderTab();
}
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => selectTab(b.dataset.tab));

function renderTab() {
  if (S.tab === 'lore') renderLore();
  else if (S.tab === 'memory') renderMemory();
  else if (S.tab === 'model') renderModel();
  else if (S.tab === 'app') renderApp();
  else renderProject();
}

// ----- app tab: global instructions, updates and backups

const saveGlobal = debounce(async () => {
  try { await api('PUT', '/api/config', { globalInstructions: S.config.globalInstructions || '' }); schedulePreview.now(); } catch (e) { showBanner(`Couldn't save: ${e.message}`); }
}, 500);

function globalInstructionsField() {
  const approx = (s) => `about ${fmt(Math.ceil((s || '').trim().length / 3.6))} tokens`;
  const count = el('span', { class: 'count', text: approx(S.config.globalInstructions) });
  const area = el('textarea', { id: 'globalInstructions', class: 'tall', placeholder: 'Verbs carry the weight.\nDialogue gets a tag or a beat at least every other line.\nNo single-line narration paragraphs.', oninput: (e) => {
    S.config.globalInstructions = e.target.value;
    count.textContent = approx(e.target.value);
    saveGlobal();
  } });
  area.value = S.config.globalInstructions || '';
  return el('label', { class: 'field' }, el('span', {}, 'Global instructions', count), area,
    el('small', { text: 'Sent first with every request, in every project, ahead of that project\'s own writing instructions. For how the model should write in general: your style rules, habits to avoid. It is never part of the story text. Kept on this computer.' }));
}

const shortDate = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); };

async function renderApp(fresh) {
  const tab = $('tab-app');
  if (!S.update || fresh) {
    try { S.update = await api('GET', '/api/update'); } catch (e) { tab.replaceChildren(el('p', { class: 'error', text: e.message })); return; }
  }
  const u = S.update;
  const c = S.updateCheck;
  const busy = S.updating;
  const status = el('div', { class: 'status' },
    el('strong', { text: `Writing App, version ${u.version}` }),
    el('span', { class: 'quiet', text: u.installed ? `Build ${u.installed.short}${u.installed.date ? ` from ${shortDate(u.installed.date)}` : ''}, installed by the updater.` : 'Installed from a download; not yet updated from here.' }));
  if (u.noSandbox) status.append(el('span', { class: 'quiet', text: ' The window is running without its sandbox, because this system would not start it. To switch it on, close the app and run ./setup.sh sandbox in the app folder.' }));
  if (u.shellMismatch) status.append(el('span', { class: 'error', text: ` This build expects app shell ${u.shellWanted} and ${u.shell} is installed. Close the app, delete the runtime folder and run Setup again.` }));

  let result = null;
  if (S.updateMessage) result = el('p', { class: S.updateError ? 'error' : 'quiet', text: S.updateMessage });
  else if (c) {
    const build = `build ${c.remote.short}${c.remote.date ? ` from ${shortDate(c.remote.date)}` : ''}`;
    const theirs = c.remote.version;
    let text;
    if (c.upToDate) text = `Up to date. You have the newest build (${theirs ? `version ${theirs}, ` : ''}${build}).`;
    else if (theirs && theirs !== c.localVersion) text = `Version ${theirs} is available; this copy is ${c.localVersion || 'older'}. Latest change: "${c.remote.message}" (${build}).`;
    else if (c.known) text = `A newer build is available: "${c.remote.message}" (${build}).`;
    else text = `The newest on GitHub is ${theirs ? `version ${theirs}, ` : ''}${build}: "${c.remote.message}". This copy has the same version number but was not installed by the updater, so it can't tell whether it is that exact build. Updating is safe either way.`;
    if (c.git && c.git.ahead) text += ` This checkout also has ${c.git.ahead === 1 ? 'a commit' : `${c.git.ahead} commits`} of its own.`;
    result = el('p', { class: c.upToDate ? 'quiet' : 'update-news', text });
  }

  const canInstall = c && !c.upToDate && !u.workingCopy && !busy;
  // Don't rebuild the box someone is typing in.
  const box = document.activeElement && document.activeElement.id === 'globalInstructions' ? document.activeElement : null;
  const caret = box ? [box.selectionStart, box.selectionEnd, box.scrollTop] : null;
  const globalField = box ? box.closest('.field') : globalInstructionsField();
  tab.replaceChildren(...[
    globalField,
    el('h3', { text: 'Updates' }),
    status,
    u.gitClone ? null : field('Update from', el('input', { type: 'text', value: u.source, placeholder: 'owner/name', autocomplete: 'off', onchange: async (e) => {
      try { S.update = await api('PUT', '/api/update/source', { repo: e.target.value }); S.updateCheck = null; S.updateMessage = ''; } catch (err) { S.updateMessage = err.message; S.updateError = true; }
      renderApp();
    } }), u.sourceFrom === 'package' ? 'The GitHub repository this copy came from. It is public, so no sign-in is needed.' : 'The public GitHub repository to fetch new builds from: owner/name, or paste its address.'),
    el('div', { class: 'actions' },
      el('button', { text: busy === 'check' ? 'Checking…' : 'Check for updates', disabled: !!busy, onclick: async () => {
        // Never a dead button: with nowhere to check, say what is missing.
        if (!u.source && !u.gitClone) { S.updateMessage = 'Type the GitHub repository into "Update from" first (owner/name, or paste its address), then check again.'; S.updateError = true; renderApp(); return; }
        S.updating = 'check'; S.updateMessage = ''; S.updateError = false; renderApp();
        try { S.updateCheck = await api('POST', '/api/update/check'); } catch (e) { S.updateCheck = null; S.updateMessage = e.message; S.updateError = true; }
        S.updating = null; renderApp();
      } }),
      el('button', { class: 'primary', text: busy === 'install' ? 'Updating…' : 'Back up, update and restart', disabled: !canInstall, onclick: installUpdate })),
    result,
    u.workingCopy ? el('p', { class: 'quiet', text: 'This is the working copy that new builds are published from, so the update button is off here. It works on installed copies.' }) : null,
    u.gitClone && !u.workingCopy ? el('p', { class: 'quiet', text: `This copy is a git checkout, so it updates through git${c && c.git ? ` from ${c.git.from} (branch ${c.git.branch})` : ''}. The button backs up your writing, runs a fast-forward "git pull" and restarts. Changes of your own in the app folder are never overwritten: if any are in the way, it stops and says which.` }) : null,
    el('p', { class: 'quiet', text: 'Updating replaces the app\'s own files and restarts it. Your settings, projects and vaults are not touched, and a loaded model will need loading again.' }),
    el('h3', { text: 'Backups of your writing' }),
    el('p', { class: 'quiet', text: 'Before every update, every note in every project\'s vault (documents and lore) is copied here, along with each project\'s memory and author\'s note. The app itself is not copied. The five most recent are kept.' }),
    el('p', { class: 'path', text: u.backupRoot }),
    u.backups.length ? el('ul', { class: 'plain-list' }, u.backups.map((b) => el('li', { text: b }))) : el('p', { class: 'quiet', text: 'No backups yet.' }),
    el('div', { class: 'actions' },
      el('button', { text: busy === 'backup' ? 'Backing up…' : 'Back up now', disabled: !!busy, onclick: async () => {
        S.updating = 'backup'; renderApp();
        try { await saveNow(); const r = await api('POST', '/api/backup'); S.updateMessage = `Backed up ${fmt(r.notes)} notes.`; S.updateError = false; } catch (e) { S.updateMessage = e.message; S.updateError = true; }
        S.updating = null; renderApp(true);
      } }),
      el('button', { text: 'Open backups folder', onclick: async () => { try { await api('POST', '/api/backup/open'); } catch (e) { showBanner(e.message); } } })),
  ].filter(Boolean));
  if (box) { box.focus({ preventScroll: true }); box.setSelectionRange(caret[0], caret[1]); box.scrollTop = caret[2]; }
}

async function installUpdate() {
  if (S.generating) return showBanner('Wait for the passage to finish, then update.');
  if (!confirm('Update the app now?\n\nYour writing is backed up first. The app then closes and reopens by itself. A loaded model will need loading again.')) return;
  S.updating = 'install'; S.updateMessage = ''; renderApp();
  try {
    await saveNow();
    const r = await api('POST', '/api/update/install');
    S.updateError = false;
    S.updateMessage = r.restart === 'auto' ? `Updated to build ${r.short}. Restarting…` : `Updated to build ${r.short}. Close the app and open it again to use it.`;
    S.updateCheck = null;
  } catch (e) {
    S.updateMessage = e.message; S.updateError = true;
  }
  S.updating = null;
  renderApp(true);
}

// ----- memory tab

// Both boxes are sent together, so quick typing in one can't cancel the other's save.
const saveMemory = debounce(async (project) => {
  try { await api('PUT', `/api/projects/${project.id}`, { memory: project.memory || '', authorsNote: project.authorsNote || '' }); schedulePreview.now(); } catch (e) { showBanner(`Couldn't save: ${e.message}`); }
}, 500);

function renderMemory() {
  const tab = $('tab-memory');
  const p = S.project;
  if (!p) { tab.replaceChildren(el('p', { class: 'quiet', text: 'Create a project first.' })); return; }
  const approx = (s) => `about ${fmt(Math.ceil((s || '').trim().length / 3.6))} tokens`;
  const box = (key, label, hint, placeholder, short) => {
    const count = el('span', { class: 'count', text: approx(p[key]) });
    const area = el('textarea', { class: short ? 'short' : '', placeholder, oninput: (e) => {
      p[key] = e.target.value;
      count.textContent = approx(p[key]);
      saveMemory(p);
    } });
    area.value = p[key] || '';
    return el('label', { class: 'field' }, el('span', {}, label, count), area, el('small', { text: hint }));
  };
  tab.replaceChildren(
    box('memory', 'Memory', 'Sent with every request, ahead of the lore. For what must never be forgotten: who is where, what has already happened, what the reader knows. It stays until you change it.',
      'Mara and Oskar are alone on this dive.\nIlse does not know they found the lower ring.'),
    box('authorsNote', "Author's note", 'Placed right beside the newest text, where it steers hardest. Good for tone, pacing and what this scene is for. It also stays until you clear it. (The direction box under the editor is the one-passage version.)',
      'Slow and tense. No rescue arrives in this scene.', true),
    el('p', { class: 'quiet', text: 'Both are saved with this project, not in the vault. A lore note set to Always does the same job as Memory if you would rather keep it in Obsidian.' }),
  );
}

// ----- connection picker + chip

function renderConnSelect() {
  $('connSelect').replaceChildren(...S.config.connections.map((c) => el('option', { value: c.id, text: c.name, selected: c.id === S.config.active })));
}
$('connSelect').addEventListener('change', async (e) => {
  S.config.active = e.target.value;
  await api('PUT', '/api/config', { active: S.config.active });
  renderChip();
  if (S.tab === 'model') renderModel();
  schedulePreview();
});
$('modelChip').addEventListener('click', () => selectTab('model'));

function koboldSummary() {
  const k = S.kobold || {};
  if (k.status === 'loading') return { cls: 'loading', text: `Loading ${k.modelName || 'model'}…` };
  if (k.live && k.live.running) return { cls: 'ready', text: k.live.model || 'Model loaded' };
  if (k.status === 'failed') return { cls: 'failed', text: 'Model failed to load' };
  return { cls: '', text: 'No model loaded' };
}

function renderChip() {
  renderSwap();
  updateButtons();
  renderChatControls();
  const c = activeConn();
  const chip = $('modelChip');
  let s;
  if (c.type === 'kobold') s = koboldSummary();
  else if (c.type === 'sample') s = { cls: 'ready', text: 'No model needed' };
  else if (!c.hasKey) s = { cls: 'failed', text: 'API key needed' };
  else s = c.model ? { cls: 'ready', text: c.model } : { cls: '', text: 'No model chosen' };
  chip.querySelector('.dot').className = `dot ${s.cls}`;
  chip.querySelector('span').textContent = s.text;
}

// ----- lore tab

const STATES = [['always', 'Always'], ['keyword', 'Keyword'], ['off', 'Off']];

function segControl(current, onPick, small) {
  return el('div', { class: `seg${small ? ' small' : ''}`, role: 'group' }, STATES.map(([value, label]) => el('button', {
    type: 'button', 'data-state': value, 'aria-pressed': String(current === value), text: label, onclick: () => onPick(value),
  })));
}

async function setLore(patch) {
  for (const [rel, state] of Object.entries(patch)) {
    const n = S.notes.find((x) => x.rel === rel);
    if (n) n.state = state;
    S.project.lore[rel] = state;
  }
  renderLore();
  await api('PUT', `/api/projects/${S.project.id}`, { lorePatch: patch });
  schedulePreview.now();
}

function renderLore() {
  const tab = $('tab-lore');
  if (!S.project) { tab.replaceChildren(el('p', { class: 'quiet', text: 'Create a project to see its notes here.' })); return; }
  const keepScroll = tab.scrollTop;
  const hadFocus = document.activeElement && document.activeElement.id === 'loreFilter';
  const focusKey = document.activeElement && tab.contains(document.activeElement) && document.activeElement.closest('[data-key]')
    ? `${document.activeElement.closest('[data-key]').dataset.key}|${document.activeElement.dataset.state}` : null;
  const included = new Map(((S.preview && S.preview.lore && S.preview.lore.included) || []).map((i) => [i.rel, i]));
  const skipped = new Set(((S.preview && S.preview.lore && S.preview.lore.skipped) || []).map((i) => i.rel));
  const q = S.loreFilter.trim().toLowerCase();
  const usable = S.notes.filter((n) => !n.reserved);
  const shown = usable.filter((n) => !q || n.rel.toLowerCase().includes(q) || n.keys.some((k) => k.toLowerCase().includes(q)));
  const counts = { always: 0, keyword: 0, off: 0 };
  for (const n of usable) counts[n.state]++;

  const head = el('div', { class: 'lore-head' },
    el('input', { id: 'loreFilter', type: 'text', placeholder: 'Filter notes', value: S.loreFilter, autocomplete: 'off', oninput: (e) => { S.loreFilter = e.target.value; renderLore(); } }),
    el('button', { text: 'Rescan', title: 'Look for new or changed notes', onclick: async () => { await refreshNotes(true); renderLore(); schedulePreview.now(); } }),
  );
  const summary = el('p', { class: 'quiet lore-summary', text: usable.length
    ? `${counts.always} always in context, ${counts.keyword} waiting for a keyword, ${counts.off} off. ${included.size} in context right now.`
    : 'No notes found in this vault yet.' });
  const help = el('p', { class: 'quiet lore-summary', text: 'A keyword note is added when its file name or one of its aliases appears in the recent story or in your direction.' });

  const groups = new Map();
  for (const n of shown) {
    const dir = n.rel.includes('/') ? n.rel.slice(0, n.rel.lastIndexOf('/')) : 'Vault root';
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(n);
  }
  const rows = [];
  for (const [dir, notes] of groups) {
    const same = notes.every((n) => n.state === notes[0].state) ? notes[0].state : null;
    rows.push(el('div', { class: 'folder', 'data-key': `dir:${dir}` }, el('b', { text: dir, title: dir }),
      segControl(same, (state) => setLore(Object.fromEntries(notes.map((n) => [n.rel, state]))), true)));
    for (const n of notes) {
      const inc = included.get(n.rel);
      let detail = `${fmt(n.tokens)} tokens`;
      if (n.empty) detail = 'empty note';
      else if (inc && inc.mode === 'keyword') detail = `in context, matched "${inc.trigger}"`;
      else if (inc) detail = `in context, ${fmt(inc.tokens)} tokens`;
      else if (skipped.has(n.rel)) detail = `doesn't fit the lore budget (${fmt(n.tokens)} tokens)`;
      else if (n.state === 'keyword' && n.keys.length) detail += `, also: ${n.keys.join(', ')}`;
      const cls = ['note', n.state === 'off' ? 'off' : '', inc ? `in-${inc.mode}` : '', skipped.has(n.rel) ? 'missed' : ''].filter(Boolean).join(' ');
      rows.push(el('div', { class: cls, 'data-key': n.rel },
        el('div', { class: 'name' }, el('div', { text: n.title, title: n.rel }), el('small', { text: detail, title: detail })),
        segControl(n.state, (state) => setLore({ [n.rel]: state }))));
    }
  }
  if (usable.length && !shown.length) rows.push(el('p', { class: 'quiet', text: 'No notes match.' }));
  tab.replaceChildren(head, summary, usable.length ? help : '', ...rows);
  tab.scrollTop = keepScroll;
  if (focusKey) {
    const [key, state] = focusKey.split('|');
    const again = [...tab.querySelectorAll('[data-key]')].find((n) => n.dataset.key === key);
    const btn = again && again.querySelector(`button[data-state="${state}"]`);
    if (btn) btn.focus({ preventScroll: true });
  }
  if (hadFocus) { const f = $('loreFilter'); f.focus(); f.setSelectionRange(f.value.length, f.value.length); }
}

// ----- model tab

function field(label, control, hint) {
  return el('label', { class: 'field' }, el('span', { text: label }), control, hint ? el('small', { text: hint }) : null);
}

function numberInput(value, attrs, onChange) {
  return el('input', Object.assign({ type: 'number', value, onchange: (e) => {
    const v = Number(e.target.value);
    if (e.target.value.trim() === '' || !Number.isFinite(v)) { e.target.value = value; return; }
    onChange(v);
  } }, attrs));
}

async function saveConn(id, patch) {
  try {
    const r = await api('PUT', `/api/connections/${id}`, patch);
    S.config = r.config;
    renderChip();
    directionHint();
    schedulePreview();
  } catch (e) {
    showBanner(e.message);
  }
}

function gb(bytes) { return bytes > 0 ? ` (${(bytes / 1e9).toFixed(1)} GB)` : ''; }

async function loadKoboldModels() {
  try { S.koboldModels = (await api('GET', '/api/connections/kobold/models')).models; S.koboldModelsError = ''; } catch (e) { S.koboldModels = []; S.koboldModelsError = e.message; }
}

function renderModel() {
  const tab = $('tab-model');
  const c = activeConn();
  if (c.type === 'kobold') renderKobold(tab, c);
  else if (c.type === 'sample') {
    tab.replaceChildren(
      el('div', { class: 'status' }, el('strong', { text: 'Sample text, no model' }),
        el('span', { class: 'quiet', text: 'Continue writes placeholder text that begins with a report of what the request carried: which lore notes, how much story, the memory, author\'s note and direction. Use it to check everything except the model itself, then switch to KoboldCpp or a hosted service in the picker above.' })),
      field('Context length', numberInput(c.contextLength, { min: 1000, max: 2000000, step: 1000 }, (v) => saveConn(c.id, { contextLength: v })), 'Set this low (say 2000) to watch a long story being trimmed.'),
      ...(roleNow() === 'editor'
        ? [el('p', { class: 'quiet', text: 'In Editor mode the sample editor proposes three harmless lore changes, so the approve and skip steps can be tried.' })]
        : [field('Reply limit', numberInput(c.maxOutput, { min: 16, max: 32000, step: 50 }, (v) => saveConn(c.id, { maxOutput: v })), 'Set this low (say 40) to see a passage being cut and tidied to whole sentences.'), wholeSentences(c)]),
    );
  } else renderCloud(tab, c);
}

function wholeSentences(c) {
  return el('label', { class: 'check' },
    el('input', Object.assign({ type: 'checkbox', onchange: (e) => saveConn(c.id, { trimIncomplete: e.target.checked }) }, c.trimIncomplete !== false ? { checked: true } : {})),
    el('span', {}, 'End each passage on a complete sentence', el('small', { text: 'If the reply length runs out part-way through a sentence, the dangling fragment is dropped.' })));
}

function editorFields(c) {
  return [
    el('h3', { text: 'Editor' }),
    field('Reply length', numberInput(c.editorMaxOutput || 4000, { min: 200, max: 64000, step: 500 }, (v) => saveConn(c.id, { editorMaxOutput: v })), 'Tokens per answer, including any thinking the model does first. Reasoning models need a lot; raise this if answers come back empty or cut off.'),
  ];
}

function writingFields(c) {
  if (roleNow() === 'editor') return editorFields(c);
  return [
    el('h3', { text: 'Writing' }),
    el('div', { class: 'pair' },
      field('Reply limit', numberInput(c.maxOutput, { min: 16, max: 32000, step: 50 }, (v) => saveConn(c.id, { maxOutput: v }).then(renderModel)), `Tokens. The most one reply can be, about ${fmt(Math.round((c.maxOutput * 0.7) / 10) * 10)} words. A ceiling, not a target: set it for your longest rewrite.`),
      field('Usual passage', numberInput(c.passageWords || 300, { min: 30, max: 20000, step: 50 }, (v) => saveConn(c.id, { passageWords: v })), 'Words to aim for when you just press Continue. A direction sets its own length.')),
    field('Temperature', numberInput(c.temperature, { min: 0, max: 2, step: 0.05 }, (v) => saveConn(c.id, { temperature: v })), 'Higher is looser.'),
    wholeSentences(c),
  ];
}

// What an unload actually left behind, in words.
function unloadNote(r, c) {
  if (r.live && r.live.running) return '';
  const gpu = (r.gpu || []).map((g) => `${(g.usedMb / 1024).toFixed(1)} of ${(g.totalMb / 1024).toFixed(1)} GB in use on ${g.name}`).join('; ');
  return `Unloaded. Nothing is answering at ${c.baseUrl} any more.${gpu ? ` Graphics memory now: ${gpu}.` : ''}`;
}

function renderKobold(tab, c) {
  const k = S.kobold || {};
  const live = k.live || {};
  const sum = koboldSummary();
  const status = el('div', { class: 'status' });
  if (k.status === 'loading') {
    status.append(el('strong', { text: sum.text }), el('span', { class: 'quiet', text: `Context ${fmt(k.contextLength)} tokens. Large models can take a minute or more.` }));
  } else if (live.running) {
    status.append(el('strong', { text: `Ready: ${live.model}` }), el('span', { class: 'quiet', text: `Loaded with a ${fmt(live.maxContext || 0)}-token context${k.managed ? '' : ' (started outside the app)'}.` }));
  } else if (k.status === 'failed') {
    status.append(el('strong', { text: 'The model did not load' }), el('span', { class: 'quiet', text: k.error }));
  } else {
    status.append(el('strong', { text: 'No model loaded' }), el('span', { class: 'quiet', text: S.koboldNote || 'Pick a model below and load it.' }));
  }
  if ((k.status === 'loading' || k.status === 'failed') && k.log && k.log.length) status.append(el('pre', { text: k.log.join('\n') }));

  const models = S.koboldModels;
  if (models === null) { loadKoboldModels().then(() => { if (S.tab === 'model' && activeConn().type === 'kobold') renderModel(); }); }
  const role = roleNow();
  const ctxKey = role === 'editor' ? 'editorContextLength' : 'contextLength';
  const ctxNow = c[ctxKey] || c.contextLength;
  const chosen = S.koboldChoice[role] || (role === 'editor' ? c.editorModel : c.lastModel) || '';
  const select = el('select', { id: 'koboldModel', onchange: (e) => { S.koboldChoice[role] = e.target.value; renderModel(); } },
    el('option', { value: '', text: models === null ? 'Looking for models…' : models.length ? 'Choose a model' : 'No .gguf files found' }),
    ...(models || []).map((m) => el('option', { value: m.path, text: m.name.replace(/\.gguf$/i, '') + gb(m.sizeBytes), selected: m.path === chosen })));
  const ctxList = el('datalist', { id: 'ctxSizes' }, [4096, 8192, 12288, 16384, 24576, 32768, 65536, 131072].map((v) => el('option', { value: v })));
  const ctxInput = numberInput(ctxNow, { id: 'koboldCtx', min: 1024, max: 524288, step: 1024, list: 'ctxSizes' }, (v) => saveConn('kobold', { [ctxKey]: v }).then(renderModel));

  const sameModel = live.running && k.managed && chosen && chosen === k.model;
  const needsReload = sameModel && live.maxContext && live.maxContext !== ctxNow;
  const loadBtn = el('button', {
    class: 'primary', disabled: !chosen || k.status === 'loading' || (sameModel && !needsReload),
    text: k.status === 'loading' ? 'Loading…' : needsReload ? 'Reload at this context length' : sameModel ? 'Loaded' : live.running ? 'Switch to this model' : 'Load model',
    onclick: async () => {
      try {
        S.koboldNote = '';
        S.kobold = Object.assign({}, await api('POST', '/api/kobold/load', { model: chosen, contextLength: Number($('koboldCtx').value) || ctxNow, role }), { live: { running: false } });
        S.config = (await api('GET', '/api/state')).config;
      } catch (e) { showBanner(e.message); }
      renderChip(); renderModel(); pollKobold();
    },
  });
  // A server the app did not start can be stopped too, but only on this computer and only when asked.
  const outside = !!live.running && !k.managed && k.status !== 'loading';
  const here = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(c.baseUrl || '');
  const stopBtn = el('button', {
    text: k.status === 'loading' ? 'Cancel' : outside ? 'Stop it' : 'Unload', disabled: !(k.managed || (outside && here)),
    title: outside ? (here ? 'Stops the server answering at this address, even though the app did not start it.' : 'This server is on another computer, so it has to be stopped there.') : '',
    onclick: async () => {
      if (outside && !confirm(`The app did not start the server at ${c.baseUrl}. Stop it anyway? Anything else using it loses its model.`)) return;
      try {
        const r = await api('POST', '/api/kobold/stop', outside ? { outside: true } : undefined);
        S.kobold = r;
        S.koboldNote = unloadNote(r, c);
        if (r.live && r.live.running) showBanner(`A server is still answering at ${c.baseUrl}. The app stopped everything it started, so this one came from somewhere else. "Stop it" in the Model tab stops it.`);
      } catch (e) {
        showBanner(e.message);
        try { S.kobold = await api('GET', '/api/kobold'); } catch (e2) { /* the next poll will show it */ }
      }
      renderChip(); renderModel();
    },
  });

  let ctxHint = 'How much text the model can see at once. Changing it means reloading the model. Bigger uses more memory.';
  if (sameModel && live.maxContext && live.maxContext < ctxNow) ctxHint = `The loaded model has ${fmt(live.maxContext)}. Reload to use ${fmt(ctxNow)}.`;

  const setup = el('details', { open: !c.exePath || !c.modelsDir },
    el('summary', { text: 'Setup' }),
    field('KoboldCpp program', el('input', { type: 'text', value: c.exePath, placeholder: 'C:\\Tools\\koboldcpp.exe', onchange: (e) => saveConn('kobold', { exePath: e.target.value }).then(renderModel) }), 'Full path to koboldcpp.exe. The app starts and stops it for you.'),
    field('Models folder', el('input', { type: 'text', value: c.modelsDir, placeholder: 'D:\\Models', onchange: async (e) => { await saveConn('kobold', { modelsDir: e.target.value }); S.koboldModels = null; renderModel(); } }), S.koboldModelsError || 'Every .gguf file in this folder and its sub-folders is listed above.'),
    field('Extra launch options', el('input', { type: 'text', value: c.extraArgs, placeholder: 'Usually empty', onchange: (e) => saveConn('kobold', { extraArgs: e.target.value }) }), 'Added to the KoboldCpp command line, e.g. --usevulkan or --gpulayers 40. Left empty, KoboldCpp picks the GPU settings itself.'),
    field('Address', el('input', { type: 'text', value: c.baseUrl, onchange: (e) => saveConn('kobold', { baseUrl: e.target.value }) }), 'Where KoboldCpp listens. The default is right unless you changed its port.'),
  );

  const actions = el('div', { class: 'actions' }, loadBtn, stopBtn, el('button', { text: 'Rescan folder', onclick: () => { S.koboldModels = null; renderModel(); } }));
  if (role === 'editor') {
    tab.replaceChildren(
      el('p', { class: 'quiet role-note', text: 'These settings are for the Editor. It can use a different model from writing (a reasoning model, say); only one is loaded at a time, and switching between Write and Editor offers to swap them.' }),
      status,
      field("Editor's model", select, chosen ? null : 'Leave this unset to let the editor use whichever model is loaded.'),
      ctxList,
      field('Context length', ctxInput, ctxHint),
      actions,
      ...editorFields(c),
      setup,
    );
    return;
  }
  tab.replaceChildren(
    status,
    field('Model', select),
    ctxList,
    field('Context length', ctxInput, ctxHint),
    actions,
    ...writingFields(c),
    el('div', { class: 'pair' },
      field('Min-P', numberInput(c.minP, { min: 0, max: 1, step: 0.01 }, (v) => saveConn('kobold', { minP: v })), 'Cuts unlikely words. 0 turns it off.'),
      field('Repetition penalty', numberInput(c.repPen, { min: 1, max: 2, step: 0.01 }, (v) => saveConn('kobold', { repPen: v })), '1 turns it off.')),
    field('How the story is sent', el('select', { onchange: (e) => saveConn('kobold', { promptStyle: e.target.value }) },
      el('option', { value: 'chat', text: 'As an instruction (most models)', selected: c.promptStyle === 'chat' }),
      el('option', { value: 'raw', text: 'As plain text to continue', selected: c.promptStyle === 'raw' })),
    'Instruction mode uses the model\'s own chat format. Plain text suits base or story-tuned models that just continue whatever they are given.'),
    setup,
  );
}

function renderCloud(tab, c) {
  const list = S.cloudModels[c.id];
  const dl = el('datalist', { id: 'cloudModelList' }, (list || []).map((m) => el('option', { value: m })));
  const keyInput = el('input', { type: 'password', id: 'apiKeyInput', autocomplete: 'off', placeholder: c.hasKey ? `Saved, ends in ${c.keyHint}` : 'Paste your key' });
  const loadList = async () => {
    try { S.cloudModels[c.id] = (await api('GET', `/api/connections/${c.id}/models`)).models.map((m) => m.name); hideBanner(); } catch (e) { showBanner(e.message); }
    renderModel();
  };
  tab.replaceChildren(
    field('API key', keyInput, `Kept in the app's data folder on this computer and only sent to ${c.name}.`),
    el('div', { class: 'actions' },
      el('button', { class: 'primary', text: 'Save key', onclick: async () => { const v = $('apiKeyInput').value.trim(); if (v) { await saveConn(c.id, { apiKey: v }); renderModel(); } } }),
      el('button', { text: 'Remove key', disabled: !c.hasKey, onclick: async () => { await saveConn(c.id, { clearKey: true }); renderModel(); } })),
    dl,
    field('Model', el('input', { type: 'text', value: c.model, list: 'cloudModelList', placeholder: 'Model name', autocomplete: 'off', onchange: (e) => saveConn(c.id, { model: e.target.value }) }),
      list ? `${list.length} models available. Start typing to search.` : 'Type the model name exactly, or fetch the list to pick from.'),
    el('div', { class: 'actions' }, el('button', { text: list ? 'Refresh list' : 'Fetch model list', onclick: loadList })),
    field('Context length', numberInput(c.contextLength, { min: 1000, max: 2000000, step: 1000 }, (v) => saveConn(c.id, { contextLength: v })), 'The most text sent with each request. Hosted models charge by this, so a smaller number costs less.'),
    ...writingFields(c),
    el('details', {}, el('summary', { text: 'Setup' }),
      field('Address', el('input', { type: 'text', value: c.baseUrl, onchange: (e) => saveConn(c.id, { baseUrl: e.target.value }) }), 'Only change this to point at a different compatible service.')),
  );
}

async function pollKobold() {
  try {
    const before = JSON.stringify(S.kobold);
    S.kobold = await api('GET', '/api/kobold');
    if (JSON.stringify(S.kobold) !== before) {
      if (S.kobold.live && S.kobold.live.running && /KoboldCpp isn't running|still loading/.test($('banner').textContent)) hideBanner();
      renderChip();
      const focused = document.activeElement && $('tab-model').contains(document.activeElement) && document.activeElement.tagName !== 'BUTTON';
      if (S.tab === 'model' && activeConn().type === 'kobold' && !focused) renderModel();
      schedulePreview();
    }
  } catch (e) { /* the app's server is not answering; the next tick will try again */ }
}
let tick = 0;
setInterval(() => {
  tick++;
  const loading = S.kobold && S.kobold.status === 'loading';
  if (!S.config || document.hidden) return;
  if (loading || tick % 5 === 0) pollKobold();
}, 1200);

// ----- project tab

function renderProject() {
  const tab = $('tab-project');
  const p = S.project;
  if (!p) { tab.replaceChildren(el('p', { class: 'quiet', text: 'No project yet.' }), el('button', { class: 'primary', text: 'New project', onclick: () => $('projectDialog').showModal() })); return; }
  const save = async (patch) => {
    try { Object.assign(p, (await api('PUT', `/api/projects/${p.id}`, patch)).project); schedulePreview.now(); return true; } catch (e) { showBanner(e.message); return false; }
  };
  tab.replaceChildren(
    field('Name', el('input', { type: 'text', value: p.name, onchange: async (e) => { await save({ name: e.target.value }); renderHeader(); } })),
    field('Vault folder', el('input', { type: 'text', value: p.vaultPath, onchange: async (e) => {
      if (!confirm('Point this project at a different folder? Its lore settings and open document will be reset. No files are changed.')) { e.target.value = p.vaultPath; return; }
      await saveNow();
      if (await save({ vaultPath: e.target.value })) await loadProject(); else e.target.value = p.vaultPath;
    } }), 'Every .md note under this folder can be used as lore.'),
    field('Writing instructions', el('select', { onchange: async (e) => { await save({ instructionsPath: e.target.value }); await refreshNotes(); } },
      el('option', { value: '', text: 'Built-in (continue in the same voice)' }),
      ...S.notes.filter((n) => n.rel !== p.documentPath).map((n) => el('option', { value: n.rel, text: n.rel.replace(/\.md$/i, ''), selected: n.rel === p.instructionsPath }))),
    'A note with instructions for this project only: point of view, tense, what this story needs. It follows the global instructions (App tab).'),
    el('h3', { text: 'Lore' }),
    el('div', { class: 'pair' },
      field('Lore budget', numberInput(p.loreBudgetPct, { min: 0, max: 80, step: 5 }, (v) => save({ loreBudgetPct: v })), 'Percent of the context that lore may fill.'),
      field('Keyword scan', numberInput(p.scanWords, { min: 50, max: 100000, step: 100 }, (v) => save({ scanWords: v })), 'How many of the latest words are checked.')),
    field('Notes you haven\'t set', el('select', { onchange: async (e) => { await save({ loreDefault: e.target.value }); await refreshNotes(); } },
      STATES.map(([v, label]) => el('option', { value: v, text: label, selected: p.loreDefault === v }))),
    'What a note does until you choose for it on the Lore tab. A note can also set its own with "lore: always" in its front matter.'),
    el('div', { class: 'actions' },
      el('button', { text: 'Show what gets sent', disabled: !S.doc.path, onclick: showPrompt })),
    el('details', {}, el('summary', { text: 'Remove this project' }),
      el('p', { class: 'quiet', text: 'Removes the project from this app only. Your vault and its files are not touched.' }),
      el('div', { class: 'actions' }, el('button', { class: 'danger', text: 'Remove project', onclick: async () => {
        if (S.generating || !confirm(`Remove "${p.name}" from the app? No files are deleted.`)) return;
        await saveNow();
        const r = await api('DELETE', `/api/projects/${p.id}`);
        S.projects = r.projects;
        S.config.activeProject = r.activeProject;
        S.project = S.projects.find((x) => x.id === r.activeProject) || null;
        if (S.project) await loadProject(); else { S.doc = { path: '', mtimeMs: null, dirty: false }; S.notes = []; S.preview = null; renderHeader(); showEmpty(); renderTab(); renderMeter(); }
      } }))),
  );
}

async function showPrompt() {
  try {
    const r = await api('POST', `/api/projects/${S.project.id}/preview`, { story: storyTail(), direction: $('direction').value, full: true });
    $('promptTitle').textContent = 'What gets sent to the model';
    $('promptNote').textContent = r.error ? r.error : `Sent to ${r.connection}. About ${fmt(r.breakdown.used - r.breakdown.reply)} tokens, plus room for a ${fmt(r.breakdown.reply)}-token reply. Counts here are estimates; with KoboldCpp the app measures exactly before sending.`;
    $('promptText').textContent = r.text || '';
    $('promptDialog').showModal();
  } catch (e) { showBanner(e.message); }
}

// ---------------------------------------------------------------- modes and the model each one uses

function roleNow() { return S.mode === 'editor' ? 'editor' : 'writer'; }
function shortModel(p) { return String(p || '').split(/[\\/]/).pop().replace(/\.gguf$/i, ''); }

// Writing and the editor can each have their own KoboldCpp model. Only one fits
// in memory at a time, so entering a mode whose model isn't the loaded one asks for a swap.
function swapNeeded() {
  if (!S.config) return null;
  const c = activeConn();
  if (c.type !== 'kobold') return null;
  const want = roleNow() === 'editor' ? c.editorModel : c.lastModel;
  if (!want) return null;
  const k = S.kobold || {};
  const live = k.live || {};
  if (k.status === 'loading') return { loading: true, name: shortModel(k.model) };
  if (live.running && !k.managed) return null; // started outside the app: nothing to swap
  if (live.running && k.model === want) return null;
  return { want, loaded: live.running ? k.model : '' };
}

async function loadRoleModel() {
  const c = conn('kobold');
  const role = roleNow();
  try {
    S.kobold = Object.assign({}, await api('POST', '/api/kobold/load', { model: role === 'editor' ? c.editorModel : c.lastModel, contextLength: role === 'editor' ? c.editorContextLength : c.contextLength, role }), { live: { running: false } });
    hideBanner();
  } catch (e) { showBanner(e.message, [el('button', { class: 'link', text: 'Open Model tab', onclick: () => selectTab('model') })]); }
  renderChip();
  if (S.tab === 'model') renderModel();
  pollKobold();
}

function renderSwap() {
  const need = swapNeeded();
  for (const [id, mode] of [['writeSwap', 'write'], ['editorSwap', 'editor']]) {
    const box = $(id);
    if (!box) continue;
    if (!need || S.mode !== mode) { box.hidden = true; continue; }
    const mine = mode === 'editor' ? 'The editor' : 'Writing';
    const other = mode === 'editor' ? 'writing' : 'the editor';
    let text;
    let button = null;
    if (need.loading) text = `Loading ${need.name}…`;
    else if (need.loaded) {
      text = `${mine} uses ${shortModel(need.want)}. ${shortModel(need.loaded)} is loaded for ${other}, and only one fits at a time.`;
      button = el('button', { class: 'primary', text: `Unload it and load ${shortModel(need.want)}`, onclick: loadRoleModel });
    } else {
      text = `No model is loaded. ${mine} uses ${shortModel(need.want)}.`;
      button = el('button', { class: 'primary', text: `Load ${shortModel(need.want)}`, onclick: loadRoleModel });
    }
    box.replaceChildren(el('span', { text }), button);
    box.hidden = false;
  }
}

function setMode(mode) {
  if (S.generating || S.chatBusy) return;
  S.mode = mode;
  for (const b of document.querySelectorAll('#modeSwitch button')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  const editing = mode === 'editor';
  document.querySelector('.desk').hidden = editing;
  document.querySelector('.composer').hidden = editing;
  $('editorRoom').hidden = !editing;
  renderSwap();
  updateButtons();
  renderChat();
  if (S.tab === 'model') renderModel();
  if (editing) $('chatInput').focus();
}
for (const b of document.querySelectorAll('#modeSwitch button')) b.addEventListener('click', () => setMode(b.dataset.mode));

// ---------------------------------------------------------------- the editor's conversation

function renderChatControls() {
  if (!$('chatSend')) return;
  const busy = !!S.chatBusy;
  const blocked = !S.project || !!swapNeeded();
  $('chatSend').textContent = busy ? 'Stop' : 'Send';
  $('chatSend').classList.toggle('stop', busy);
  $('chatSend').disabled = !busy && blocked;
  $('chatInput').disabled = !S.project;
  $('chatClear').disabled = busy || !S.chat.length;
  for (const b of document.querySelectorAll('#modeSwitch button')) b.disabled = busy || !!S.generating;
}

function changeCard(mi, ci) {
  const c = S.chat[mi].changes[ci];
  const verb = { update: 'Rewrite', append: 'Add to', create: 'New note' }[c.action];
  const state = { pending: 'Waiting for your decision', approved: 'Approved and saved', skipped: 'Turned down', failed: c.error || 'Could not be saved' }[c.status];
  return el('button', { class: `change-card ${c.status}`, type: 'button', onclick: () => openReview(mi, ci) },
    el('b', { text: `${verb}: ${c.note.replace(/\.md$/i, '')}` }),
    c.why ? el('span', { text: c.why }) : null,
    el('small', { text: state + (c.incomplete && c.status === 'pending' ? ' (the reply was cut off part-way through this one)' : '') }));
}

function renderChat() {
  const log = $('chatLog');
  if (!log || S.mode !== 'editor') { renderChatControls(); return; }
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 140;
  const was = log.scrollTop;
  if (!S.chat.length) {
    log.replaceChildren(el('div', { class: 'chat-empty' },
      el('h1', { text: 'Talk it over with your editor' }),
      el('p', { text: 'The editor reads the open document and your lore notes. Ask it what it makes of a scene, where the story contradicts the notes, or tell it what has changed and have it bring the lore up to date.' }),
      el('p', { text: 'It can only propose changes to lore notes. Each one is shown to you first, and nothing is written until you approve it.' }),
      el('p', { text: 'It keeps a brief for itself beside your document (Editor brief.md): where the story stands and what to look at next. It reads that first each time and rewrites it as it goes.' }),
      el('p', { class: 'quiet', text: 'The conversation itself is not saved anywhere. It is gone when you clear it or close the app.' })));
  } else {
    log.replaceChildren(...S.chat.map((m, mi) => {
      if (m.role === 'user') return el('div', { class: 'msg you' }, el('div', { class: 'who', text: 'You' }), el('div', { class: 'body', text: m.text }));
      const pending = (m.changes || []).filter((c) => c.status === 'pending').length;
      return el('div', { class: 'msg editor' },
        el('div', { class: 'who', text: 'Editor' }),
        el('div', { class: 'body', text: m.prose || (m.streaming ? 'Thinking…' : '') }),
        m.note ? el('div', { class: 'quiet', text: m.note }) : null,
        m.error ? el('div', { class: 'error', text: m.error }) : null,
        m.brief ? el('div', { class: 'brief-line' }, m.brief.saved ? `Updated its brief (${m.brief.path}, ${fmt(m.brief.words)} words). ` : 'It began rewriting its brief but the answer was cut off, so the brief was left as it was. ',
          m.brief.saved ? el('button', { class: 'link', text: 'Read it', onclick: showBrief }) : null) : null,
        (m.changes || []).length ? el('div', { class: 'changes' },
          ...m.changes.map((c, ci) => changeCard(mi, ci)),
          !m.streaming && pending ? el('button', { class: 'primary', text: pending === 1 ? 'Review the change' : `Review ${pending} changes`, onclick: () => openReview(mi, m.changes.findIndex((c) => c.status === 'pending')) }) : null) : null);
    }));
  }
  if (S.chat.length >= 2 && S.chatHold === S.chat.length) {
    // The newest answer is read from its first line: your message sits at the top
    // (or its last lines, if it is long), the answer fills in below, and the view
    // does not follow it down.
    const you = log.children[log.children.length - 2];
    const reply = log.children[log.children.length - 1];
    const top = log.getBoundingClientRect().top;
    const y = (node) => node.getBoundingClientRect().top - top + log.scrollTop;
    const pad = parseFloat(getComputedStyle(log).paddingTop) || 0;
    const target = Math.max(0, Math.max(y(you) - pad, y(reply) - Math.round(log.clientHeight * 0.35)));
    reply.style.minHeight = `${Math.max(0, Math.round(log.clientHeight - (y(reply) - target) - pad - 24))}px`;
    log.scrollTop = S.chatHoldNew ? target : was;
    S.chatHoldNew = false;
  } else if (stick) log.scrollTop = log.scrollHeight;
  else log.scrollTop = was;
  renderChatControls();
}

function refreshMessage(m) {
  const parsed = Changes.parseChanges(m.raw);
  m.prose = parsed.text;
  // Keep decisions already made when the same reply is parsed again while it streams in.
  m.changes = parsed.changes.map((c, i) => Object.assign(c, { status: (m.changes && m.changes[i] && m.changes[i].status) || 'pending' }));
  m.unreadable = parsed.unreadable;
}

async function sendChat() {
  if (S.chatBusy) { S.chatBusy.abort(); return; }
  const text = $('chatInput').value.trim();
  if (!text || !S.project || swapNeeded()) return;
  hideBanner();
  await saveNow();
  S.chat.push({ role: 'user', text });
  const reply = { role: 'assistant', raw: '', prose: '', changes: [], streaming: true };
  S.chat.push(reply);
  $('chatInput').value = '';
  fitBox($('chatInput'));
  const ac = new AbortController();
  S.chatBusy = ac;
  S.chatHold = S.chat.length;
  S.chatHoldNew = true;
  renderChat();
  const messages = S.chat.slice(0, -1).map((m) => ({ role: m.role, content: m.role === 'user' ? m.text : Changes.forHistory(m) })).filter((m) => m.content);
  let last = 0;
  try {
    const res = await fetch(`/api/projects/${S.project.id}/editor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal, body: JSON.stringify({ messages, story: editorStory() }) });
    if (!(res.headers.get('content-type') || '').includes('ndjson')) {
      let msg = `Request failed (${res.status})`;
      try { msg = (await res.json()).error || msg; } catch (e) { /* keep default */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.type === 'brief') reply.brief = ev;
        else if (ev.type === 'meta') reply.note = `${ev.brief ? 'Read its brief first, then' : 'Read'} ${ev.shown.length} lore ${ev.shown.length === 1 ? 'note' : 'notes'}${ev.listed ? ` (${ev.listed} more ${ev.listed === 1 ? 'is' : 'are'} listed by name only)` : ''} and ${fmt(ev.breakdown.story)} tokens of the story${ev.truncated ? ', with the earliest part left out' : ''}.`;
        else if (ev.type === 'text') reply.raw += ev.text;
        else if (ev.type === 'done' && ev.reason === 'length') reply.error = "The answer ran out of length before it finished. Raise the editor's reply length on the Model tab if this keeps happening.";
        else if (ev.type === 'error') throw new Error(ev.message);
      }
      if (Date.now() - last > 150) { last = Date.now(); refreshMessage(reply); renderChat(); }
    }
  } catch (e) {
    if (!ac.signal.aborted) reply.error = e.message;
  }
  reply.streaming = false;
  refreshMessage(reply);
  if (reply.unreadable) reply.error = `${reply.error ? `${reply.error} ` : ''}${reply.unreadable === 1 ? 'One proposed change' : `${reply.unreadable} proposed changes`} could not be read (the editor did not follow the format). Ask it to propose again.`;
  if (!reply.raw && !reply.error) S.chat.pop();
  S.chatBusy = null;
  renderChat();
  const first = reply.changes.findIndex((c) => c.status === 'pending');
  if (first >= 0 && S.chat.includes(reply)) openReview(S.chat.indexOf(reply), first);
  else $('chatInput').focus();
}

// The editor reads the document as it stands in the app, most recent part first if it is too long.
function editorStory() {
  const c = activeConn();
  const limit = Math.max(40000, (c.type === 'kobold' ? (c.editorContextLength || c.contextLength) : c.contextLength || 16384) * 6);
  return editor.value.length > limit ? editor.value.slice(-limit) : editor.value;
}

async function showBrief() {
  if (!S.project) return;
  try {
    const b = await api('GET', `/api/projects/${S.project.id}/editor/brief`);
    $('promptTitle').textContent = "The editor's brief";
    $('promptNote').textContent = b.path
      ? `${b.path}. The editor reads this first every time and rewrites it as it works. It is an ordinary note: edit it in Obsidian and your version is what it reads next. It is never sent to the writing model.`
      : 'Open a document first. The brief is kept in the same folder as the document.';
    $('promptText').textContent = b.content || (b.path ? 'No brief yet. The editor starts one the first time it has something to carry forward.' : '');
    $('promptDialog').showModal();
  } catch (e) { showBanner(e.message); }
}
$('chatBrief').addEventListener('click', showBrief);

$('chatSend').addEventListener('click', sendChat);
$('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !S.chatBusy) { e.preventDefault(); sendChat(); } });
$('chatInput').addEventListener('input', () => fitBox($('chatInput')));
$('chatClear').addEventListener('click', () => { if (!S.chatBusy) { S.chat = []; renderChat(); } });

// ---------------------------------------------------------------- approving the editor's proposed changes

const R = { mi: -1, ci: -1, before: '', mtimeMs: null, editing: false, missing: false };

function reviewChange() { return S.chat[R.mi] && S.chat[R.mi].changes[R.ci]; }

function renderDiff(before, after) {
  const rows = Changes.diffLines(before, after);
  const box = $('reviewDiff');
  const out = [];
  // Show changed lines with a little of what surrounds them; fold long unchanged stretches.
  const keep = new Uint8Array(rows.length);
  rows.forEach((r, i) => { if (r.type !== 'same') for (let j = Math.max(0, i - 3); j <= Math.min(rows.length - 1, i + 3); j++) keep[j] = 1; });
  let skipped = 0;
  rows.forEach((r, i) => {
    if (!keep[i]) { skipped++; return; }
    if (skipped) { out.push(el('div', { class: 'fold', text: `${skipped} unchanged ${skipped === 1 ? 'line' : 'lines'}` })); skipped = 0; }
    out.push(el('div', { class: r.type }, el('i', { text: r.type === 'add' ? '+' : r.type === 'del' ? '−' : '' }), el('span', { text: r.line || ' ' })));
  });
  if (skipped) out.push(el('div', { class: 'fold', text: `${skipped} unchanged ${skipped === 1 ? 'line' : 'lines'}` }));
  if (!rows.some((r) => r.type !== 'same')) out.push(el('div', { class: 'fold', text: 'This would leave the note exactly as it is.' }));
  box.replaceChildren(...out);
  const added = rows.filter((r) => r.type === 'add').length;
  const removed = rows.filter((r) => r.type === 'del').length;
  $('reviewCount').textContent = `${added} ${added === 1 ? 'line' : 'lines'} added, ${removed} removed`;
}

function renderReview() {
  const c = reviewChange();
  if (!c) return;
  const all = S.chat[R.mi].changes;
  const verb = { update: 'Rewrite the note', append: 'Add to the note', create: 'Create a new note' }[c.action];
  $('reviewTitle').textContent = `Change ${R.ci + 1} of ${all.length}`;
  $('reviewWhat').textContent = `${verb}: ${c.note}`;
  $('reviewWhy').textContent = c.why || '';
  $('reviewWhy').hidden = !c.why;
  const decided = c.status === 'approved' || c.status === 'skipped';
  $('reviewState').textContent = c.status === 'approved' ? 'You approved this one. It has been saved to the vault.' : c.status === 'skipped' ? 'You turned this one down. You can still approve it.' : c.incomplete ? 'The reply was cut off part-way through this change, so its text may be incomplete. Check it before approving.' : '';
  $('reviewState').hidden = !$('reviewState').textContent;
  $('reviewEdit').hidden = !R.editing;
  $('reviewDiff').hidden = R.editing;
  $('reviewEditBtn').textContent = R.editing ? 'Show the comparison' : 'Edit before approving';
  $('reviewEditHint').hidden = !R.editing;
  $('reviewEditHint').textContent = c.action === 'append' ? 'This is the text that will be added to the end of the note.' : 'This is the complete text the note will have.';
  if (!R.editing) renderDiff(R.before, Changes.resultOf(c, R.before));
  $('reviewApprove').disabled = c.status === 'approved' || R.missing;
  $('reviewEditBtn').disabled = c.status === 'approved';
  $('reviewSkip').disabled = decided;
  const left = all.filter((x) => x.status === 'pending').length;
  $('reviewAll').hidden = left < 2;
  $('reviewAll').textContent = `Approve all ${left} remaining`;
}

async function openReview(mi, ci) {
  if (ci < 0) return;
  Object.assign(R, { mi, ci, before: '', mtimeMs: null, editing: false, missing: false });
  const c = reviewChange();
  $('reviewError').hidden = true;
  $('reviewEdit').value = c.content;
  if (c.action !== 'create') {
    try {
      const cur = await api('GET', `/api/projects/${S.project.id}/doc?path=${encodeURIComponent(c.note)}`);
      R.before = cur.content;
      R.mtimeMs = cur.mtimeMs;
    } catch (e) {
      R.missing = c.status !== 'approved';
      if (R.missing) { $('reviewError').textContent = e.status === 404 ? `There is no note at ${c.note}, so this can't be applied. If the editor meant a new note, ask it to propose creating one.` : e.message; $('reviewError').hidden = false; }
    }
  }
  renderReview();
  if (!$('reviewDialog').open) $('reviewDialog').showModal();
}

function nextPending() {
  const all = S.chat[R.mi].changes;
  let next = all.findIndex((c, i) => i > R.ci && c.status === 'pending');
  if (next < 0) next = all.findIndex((c) => c.status === 'pending');
  if (next >= 0) openReview(R.mi, next);
  else { $('reviewDialog').close(); $('chatInput').focus(); }
}

async function approveCurrent() {
  const c = reviewChange();
  if (R.editing) c.content = $('reviewEdit').value;
  if (!c.content.trim()) { $('reviewError').textContent = 'There is no text to save.'; $('reviewError').hidden = false; return false; }
  try {
    await api('POST', `/api/projects/${S.project.id}/lore/apply`, { path: c.note, action: c.action, content: c.content, baseMtimeMs: R.mtimeMs });
    c.status = 'approved';
    c.error = '';
    return true;
  } catch (e) {
    $('reviewError').textContent = e.message;
    $('reviewError').hidden = false;
    if (e.data && e.data.changed) await openReviewKeepError(e.message);
    return false;
  }
}
async function openReviewKeepError(message) {
  await openReview(R.mi, R.ci);
  $('reviewError').textContent = `${message} The comparison below now shows the note as it is at this moment.`;
  $('reviewError').hidden = false;
}

async function afterDecision() {
  renderChat();
  try { await refreshNotes(true); } catch (e) { /* the list refreshes on the next look */ }
  if (S.tab === 'lore') renderLore();
  schedulePreview.now();
}

$('reviewApprove').addEventListener('click', async () => { if (await approveCurrent()) { await afterDecision(); nextPending(); } });
$('reviewSkip').addEventListener('click', () => { reviewChange().status = 'skipped'; renderChat(); nextPending(); });
$('reviewEditBtn').addEventListener('click', () => {
  const c = reviewChange();
  if (R.editing) c.content = $('reviewEdit').value;
  R.editing = !R.editing;
  renderReview();
  if (R.editing) $('reviewEdit').focus();
});
$('reviewAll').addEventListener('click', async () => {
  const all = S.chat[R.mi].changes;
  const left = all.filter((c) => c.status === 'pending').length;
  if (!confirm(`Approve the ${left} remaining changes without looking at each one?`)) return;
  for (let i = 0; i < all.length; i++) {
    if (all[i].status !== 'pending') continue;
    await openReview(R.mi, i);
    if (R.missing || !(await approveCurrent())) { await afterDecision(); return; } // stop at the first one that can't be saved
  }
  await afterDecision();
  $('reviewDialog').close();
});
$('reviewDialog').addEventListener('close', () => { renderChat(); });
$('reviewLater').addEventListener('click', () => $('reviewDialog').close());

boot().catch((e) => showBanner(`The app couldn't start: ${e.message}`));
