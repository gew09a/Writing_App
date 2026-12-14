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
    editor.scrollTop = editor.scrollHeight;
    editor.setSelectionRange(editor.value.length, editor.value.length);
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
    el('i', { class: 'seg-story', style: `flex: 0 0 ${pct(b.story)}` }),
    el('i', { style: 'flex: 1 1 0' }),
    el('i', { class: 'seg-reply', style: `flex: 0 0 ${pct(b.reply)}` }),
  );
  const n = p.lore.included.length;
  const items = [
    el('span', { class: 'key instr' }, 'Instructions ', el('b', { text: fmt(b.instructions) })),
    b.memory ? el('span', { class: 'key memo' }, 'Memory ', el('b', { text: fmt(b.memory) })) : null,
    el('span', { class: 'key lore' }, 'Lore ', el('b', { text: fmt(b.lore) }), ` (${n} ${n === 1 ? 'note' : 'notes'})`),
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
  go.disabled = !has;
  go.textContent = S.generating ? 'Stop' : 'Continue';
  go.classList.toggle('stop', !!S.generating);
  $('docButton').disabled = !S.project || !!S.generating;
  $('projectSelect').disabled = !!S.generating;
  $('undoBtn').disabled = !has || !!S.generating || !S.lastGen;
  $('retryBtn').disabled = !has || !!S.generating || !S.lastGen;
  $('direction').disabled = !has;
}

async function generate(direction) {
  if (S.generating || !S.doc.path) return;
  hideBanner();
  const start = editor.value.length;
  const gen = { ac: new AbortController(), start, text: '', direction, failed: false };
  S.generating = gen;
  editor.readOnly = true;
  editor.scrollTop = editor.scrollHeight;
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
    if (!gen.failed && !gen.ac.signal.aborted) $('direction').value = '';
  }
  updateWordCount();
  updateButtons();
  schedulePreview();
  editor.focus();
  editor.setSelectionRange(editor.value.length, editor.value.length);
}

function appendText(gen, text) {
  const stick = editor.scrollHeight - editor.scrollTop - editor.clientHeight < 120;
  gen.text += text;
  editor.value += text;
  if (stick) editor.scrollTop = editor.scrollHeight;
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
$('undoBtn').addEventListener('click', () => { if (removeLastPassage()) schedulePreview(); });
$('retryBtn').addEventListener('click', () => {
  const g = S.lastGen;
  if (!g) return;
  const direction = $('direction').value.trim() || g.direction;
  if (removeLastPassage()) generate(direction);
});
$('direction').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !S.generating) { e.preventDefault(); generate($('direction').value.trim()); } });
$('direction').addEventListener('input', () => schedulePreview());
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
    el('strong', { text: `Writing App ${u.version}` }),
    el('span', { class: 'quiet', text: u.installed ? `Build ${u.installed.short}${u.installed.date ? ` from ${shortDate(u.installed.date)}` : ''}, installed by the updater.` : 'This copy has not been updated from here yet.' }));
  if (u.shellMismatch) status.append(el('span', { class: 'error', text: ` This build expects app shell ${u.shellWanted} and ${u.shell} is installed. Close the app, delete the runtime folder and run Setup again.` }));

  let result = null;
  if (S.updateMessage) result = el('p', { class: S.updateError ? 'error' : 'quiet', text: S.updateMessage });
  else if (c && c.upToDate) result = el('p', { class: 'quiet', text: `Up to date. The newest build on GitHub is ${c.remote.short}${c.remote.date ? ` from ${shortDate(c.remote.date)}` : ''}.` });
  else if (c) result = el('p', { class: 'quiet', text: `${c.known ? 'A newer build is available' : 'Newest build on GitHub'}: ${c.remote.short}${c.remote.date ? ` from ${shortDate(c.remote.date)}` : ''}, "${c.remote.message}".` });

  const canInstall = c && !c.upToDate && !u.gitClone && !u.workingCopy && !busy;
  // Don't rebuild the box someone is typing in.
  const box = document.activeElement && document.activeElement.id === 'globalInstructions' ? document.activeElement : null;
  const caret = box ? [box.selectionStart, box.selectionEnd, box.scrollTop] : null;
  const globalField = box ? box.closest('.field') : globalInstructionsField();
  tab.replaceChildren(...[
    globalField,
    el('h3', { text: 'Updates' }),
    status,
    field('Update from', el('input', { type: 'text', value: u.source, placeholder: 'owner/name', autocomplete: 'off', onchange: async (e) => {
      try { S.update = await api('PUT', '/api/update/source', { repo: e.target.value }); S.updateCheck = null; S.updateMessage = ''; } catch (err) { S.updateMessage = err.message; S.updateError = true; }
      renderApp();
    } }), u.sourceFrom === 'package' ? 'The GitHub repository this copy came from. It is public, so no sign-in is needed.' : 'The public GitHub repository to fetch new builds from: owner/name, or paste its address.'),
    el('div', { class: 'actions' },
      el('button', { text: busy === 'check' ? 'Checking…' : 'Check for updates', disabled: !u.source || !!busy, onclick: async () => {
        S.updating = 'check'; S.updateMessage = ''; S.updateError = false; renderApp();
        try { S.updateCheck = await api('POST', '/api/update/check'); } catch (e) { S.updateCheck = null; S.updateMessage = e.message; S.updateError = true; }
        S.updating = null; renderApp();
      } }),
      el('button', { class: 'primary', text: busy === 'install' ? 'Updating…' : 'Back up, update and restart', disabled: !canInstall, onclick: installUpdate })),
    result,
    u.workingCopy ? el('p', { class: 'quiet', text: 'This is the working copy that new builds are published from, so the update button is off here. It works on installed copies.' }) : null,
    u.gitClone ? el('p', { class: 'quiet', text: 'This copy is a git checkout, so the update button is off here to protect work in progress. Use "git pull" on this computer.' }) : null,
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
      field('Reply length', numberInput(c.maxOutput, { min: 16, max: 32000, step: 50 }, (v) => saveConn(c.id, { maxOutput: v })), 'Set this low (say 40) to see a passage being cut and tidied to whole sentences.'),
      wholeSentences(c),
    );
  } else renderCloud(tab, c);
}

function wholeSentences(c) {
  return el('label', { class: 'check' },
    el('input', Object.assign({ type: 'checkbox', onchange: (e) => saveConn(c.id, { trimIncomplete: e.target.checked }) }, c.trimIncomplete !== false ? { checked: true } : {})),
    el('span', {}, 'End each passage on a complete sentence', el('small', { text: 'If the reply length runs out part-way through a sentence, the dangling fragment is dropped.' })));
}

function writingFields(c) {
  return [
    el('h3', { text: 'Writing' }),
    el('div', { class: 'pair' },
      field('Reply length', numberInput(c.maxOutput, { min: 16, max: 32000, step: 50 }, (v) => saveConn(c.id, { maxOutput: v })), 'Tokens per passage. 400 is about 300 words.'),
      field('Temperature', numberInput(c.temperature, { min: 0, max: 2, step: 0.05 }, (v) => saveConn(c.id, { temperature: v })), 'Higher is looser.')),
    wholeSentences(c),
  ];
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
    status.append(el('strong', { text: 'No model loaded' }), el('span', { class: 'quiet', text: 'Pick a model below and load it.' }));
  }
  if ((k.status === 'loading' || k.status === 'failed') && k.log && k.log.length) status.append(el('pre', { text: k.log.join('\n') }));

  const models = S.koboldModels;
  if (models === null) { loadKoboldModels().then(() => { if (S.tab === 'model' && activeConn().type === 'kobold') renderModel(); }); }
  const chosen = S.koboldChoice || c.lastModel || '';
  const select = el('select', { id: 'koboldModel', onchange: (e) => { S.koboldChoice = e.target.value; renderModel(); } },
    el('option', { value: '', text: models === null ? 'Looking for models…' : models.length ? 'Choose a model' : 'No .gguf files found' }),
    ...(models || []).map((m) => el('option', { value: m.path, text: m.name.replace(/\.gguf$/i, '') + gb(m.sizeBytes), selected: m.path === chosen })));
  const ctxList = el('datalist', { id: 'ctxSizes' }, [4096, 8192, 12288, 16384, 24576, 32768, 65536, 131072].map((v) => el('option', { value: v })));
  const ctxInput = numberInput(c.contextLength, { id: 'koboldCtx', min: 1024, max: 524288, step: 1024, list: 'ctxSizes' }, (v) => saveConn('kobold', { contextLength: v }).then(renderModel));

  const sameModel = live.running && k.managed && chosen && chosen === k.model;
  const needsReload = sameModel && live.maxContext && live.maxContext !== c.contextLength;
  const loadBtn = el('button', {
    class: 'primary', disabled: !chosen || k.status === 'loading' || (sameModel && !needsReload),
    text: k.status === 'loading' ? 'Loading…' : needsReload ? 'Reload at this context length' : sameModel ? 'Loaded' : live.running ? 'Switch to this model' : 'Load model',
    onclick: async () => {
      try {
        S.kobold = Object.assign({}, await api('POST', '/api/kobold/load', { model: chosen, contextLength: Number($('koboldCtx').value) || c.contextLength }), { live: { running: false } });
        S.config = (await api('GET', '/api/state')).config;
      } catch (e) { showBanner(e.message); }
      renderChip(); renderModel(); pollKobold();
    },
  });
  const stopBtn = el('button', { text: k.status === 'loading' ? 'Cancel' : 'Unload', disabled: !k.managed, onclick: async () => { S.kobold = Object.assign({}, await api('POST', '/api/kobold/stop'), { live: { running: false } }); renderChip(); renderModel(); } });

  let ctxHint = 'How much text the model can see at once. Changing it means reloading the model. Bigger uses more memory.';
  if (live.running && live.maxContext && live.maxContext < c.contextLength) ctxHint = `The loaded model has ${fmt(live.maxContext)}. Reload to use ${fmt(c.contextLength)}.`;

  const setup = el('details', { open: !c.exePath || !c.modelsDir },
    el('summary', { text: 'Setup' }),
    field('KoboldCpp program', el('input', { type: 'text', value: c.exePath, placeholder: 'C:\\Tools\\koboldcpp.exe', onchange: (e) => saveConn('kobold', { exePath: e.target.value }).then(renderModel) }), 'Full path to koboldcpp.exe. The app starts and stops it for you.'),
    field('Models folder', el('input', { type: 'text', value: c.modelsDir, placeholder: 'D:\\Models', onchange: async (e) => { await saveConn('kobold', { modelsDir: e.target.value }); S.koboldModels = null; renderModel(); } }), S.koboldModelsError || 'Every .gguf file in this folder and its sub-folders is listed above.'),
    field('Extra launch options', el('input', { type: 'text', value: c.extraArgs, placeholder: 'Usually empty', onchange: (e) => saveConn('kobold', { extraArgs: e.target.value }) }), 'Added to the KoboldCpp command line, e.g. --usevulkan or --gpulayers 40. Left empty, KoboldCpp picks the GPU settings itself.'),
    field('Address', el('input', { type: 'text', value: c.baseUrl, onchange: (e) => saveConn('kobold', { baseUrl: e.target.value }) }), 'Where KoboldCpp listens. The default is right unless you changed its port.'),
  );

  tab.replaceChildren(
    status,
    field('Model', select),
    ctxList,
    field('Context length', ctxInput, ctxHint),
    el('div', { class: 'actions' }, loadBtn, stopBtn, el('button', { text: 'Rescan folder', onclick: () => { S.koboldModels = null; renderModel(); } })),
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
    $('promptNote').textContent = r.error ? r.error : `Sent to ${r.connection}. About ${fmt(r.breakdown.used - r.breakdown.reply)} tokens, plus room for a ${fmt(r.breakdown.reply)}-token reply. Counts here are estimates; with KoboldCpp the app measures exactly before sending.`;
    $('promptText').textContent = r.text || '';
    $('promptDialog').showModal();
  } catch (e) { showBanner(e.message); }
}

boot().catch((e) => showBanner(`The app couldn't start: ${e.message}`));
