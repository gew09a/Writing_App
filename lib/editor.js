'use strict';
// The editor: a reasoning model that reads the story and the lore, talks it over
// with the author, and proposes changes to lore notes. It never writes anything
// itself; every change goes through the author's approval (see /lore/apply).
const fs = require('fs');
const path = require('path');
const prompt = require('./prompt');
const vault = require('./vault');

const est = prompt.estimateTokens;

const ROLE = [
  "You are the author's editor and continuity keeper for the story below. The author is the boss.",
  'Talk with them plainly, the way a good editor would: answer what they ask, say what works and what does not, point out contradictions, gaps and things the lore notes have fallen behind on.',
  'You never change anything yourself. When a lore note should change, you propose the change and the author approves it or turns it down.',
  '',
  '# How to propose a change to a lore note',
  'First say in a sentence or two what you are proposing (for example: "I\'ve come up with 3 changes:"). Then give one block per change, in exactly this form:',
  '',
  '=== CHANGE ===',
  'note: Folder/Note name.md',
  'action: update',
  'why: one sentence the author can judge it by',
  '--- content ---',
  'the text',
  '=== END ===',
  '',
  'action is one of:',
  '- update: replace an existing note. Give its complete new text. Keep everything that is still true, including the front matter at its top (the lines between --- marks) and any [[links]].',
  '- append: add to the end of an existing note. Give only the new lines. Prefer this for adding a fact to a long note.',
  '- create: make a new note. Give its path and complete text.',
  '',
  'Rules for changes:',
  '- Use the exact path of an existing note as it is shown below.',
  '- Only propose what the story or the author supports. Never invent facts to fill a gap; ask instead.',
  '- One block per note. Do not propose changes to the story document itself.',
  '- If nothing needs changing, say so and give no blocks.',
  '- Do not describe a change as made. It is only made if the author approves it.',
  '',
  '# Your brief',
  'You will not remember this conversation next time. What carries over is your brief: short working notes you keep for yourself about this story. If you have one it is shown below, before anything else. Read it first and trust it over your own guesses.',
  'When a reply leaves something worth carrying forward (where the story stands, arcs in motion, what will probably need a lore update next time, decisions the author made, things you were asked to watch), end that reply with the whole brief, rewritten, in this form:',
  '',
  '=== BRIEF ===',
  'the complete brief, at most about 1000 words',
  '=== END ===',
  '',
  'Keep what still matters and drop what is settled. If nothing has changed, leave the block out. The brief is saved for you as you write it; it needs no approval and is not a lore change.',
].join('\n');

const BRIEF_NAME = 'Editor brief.md';
const isBrief = (rel) => String(rel || '').split('/').pop().toLowerCase() === BRIEF_NAME.toLowerCase();

// The brief lives beside the story: same folder as the open document.
function briefPath(project) {
  const doc = project.documentPath || '';
  if (!doc || isBrief(doc)) return null;
  const dir = doc.includes('/') ? doc.slice(0, doc.lastIndexOf('/') + 1) : '';
  return `${dir}${BRIEF_NAME}`;
}

function readBrief(project) {
  const rel = briefPath(project);
  if (!rel) return { rel: null, text: '', exists: false };
  const raw = readRaw(project.vaultPath, rel);
  const text = raw.replace(/^---[ \t]*\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/, '').trim();
  return { rel, text, exists: fs.existsSync(path.join(path.resolve(project.vaultPath), ...rel.split('/'))) };
}

// Written by the app on the editor's behalf. "lore: off" keeps it out of what the writing model is sent.
function saveBrief(project, text, backupDir) {
  const rel = briefPath(project);
  text = String(text || '').trim();
  if (!rel || !text) return null;
  const body = `---\nlore: off\n---\n\n${text.slice(0, 20000)}\n`;
  const abs = vault.resolveInVault(project.vaultPath, rel);
  if (fs.existsSync(abs)) vault.readDoc(project.vaultPath, rel); // notes its line endings so they are kept
  vault.writeDoc(project.vaultPath, rel, body, { force: true, backupDir });
  return { path: rel, words: (text.match(/\S+/g) || []).length };
}

function readRaw(vaultPath, rel) {
  try {
    let t = fs.readFileSync(path.join(path.resolve(vaultPath), ...rel.split('/')), 'utf8');
    if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);
    return t.replace(/\r\n/g, '\n').trim();
  } catch (e) { return ''; }
}

// Builds the request for one turn of the conversation.
// messages: [{ role: 'user' | 'assistant', content }], oldest first, ending with the author's latest.
function build({ globalInstructions, project, notes, story, messages, ctx, maxOutput, sample, brief }) {
  messages = (messages || []).filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim());
  if (!messages.length || messages[messages.length - 1].role !== 'user') { const e = new Error('Write a message to the editor first.'); e.status = 400; throw e; }
  const usable = Math.floor(ctx * 0.92) - maxOutput; // a little slack, since these counts are estimates
  const last = messages[messages.length - 1];

  let fixed = ROLE;
  // The brief comes first. A full one (about 1000 words) is always read whole;
  // only a runaway one is cut, and never to more than half the room there is.
  const briefText = String(brief || '').trim().slice(0, Math.min(9000, Math.floor(usable * 0.5 * prompt.CHARS_PER_TOKEN)));
  fixed += `\n\n# Your brief from earlier sessions\n${briefText || '(You have no brief yet. Start one at the end of this reply.)'}`;
  const rules = (globalInstructions || '').trim();
  if (rules) fixed += `\n\n# The author's standing writing rules\nUse these when judging the prose.\n\n${rules}`;
  const memory = (project.memory || '').trim();
  const note = (project.authorsNote || '').trim();
  if (memory) fixed += `\n\n# The author's memory notes for this story\n${memory}`;
  if (note) fixed += `\n\n# The author's current note to the writer\n${note}`;

  let room = usable - est(fixed) - est(last.content) - 200;
  if (room < 600) {
    const e = new Error(`The editor needs more room than a ${ctx.toLocaleString('en-US')}-token context with a ${maxOutput.toLocaleString('en-US')}-token reply leaves. Raise the context length or lower the editor's reply length (Model tab).`);
    e.status = 400;
    throw e;
  }

  // Earlier conversation: as much of the recent part as fits in a quarter of the room.
  const history = [];
  let historyTokens = 0;
  for (let i = messages.length - 2; i >= 0; i--) {
    const t = est(messages[i].content) + 6;
    if (historyTokens + t > room * 0.25) break;
    history.unshift(messages[i]);
    historyTokens += t;
  }
  while (history.length && history[0].role !== 'user') historyTokens -= est(history.shift().content) + 6;
  room -= historyTokens;

  // Lore, as the notes are actually written (front matter and links included),
  // because the editor may be asked to rewrite them. Order of claim on the space:
  // notes the author just named, always-on notes, notes the recent story mentions, then the rest.
  story = String(story || '').replace(/\r\n/g, '\n');
  const talk = prompt.plain([...history.slice(-4).map((m) => m.content), last.content].join('\n'));
  const talkLower = talk.toLowerCase();
  const tail = prompt.plain(story.slice(-12000));
  const tailLower = tail.toLowerCase();
  const rank = (n) => {
    if (n.keys.some((k) => prompt.lastMatch(talk, k, talkLower) >= 0)) return 0;
    if (n.state === 'off') return 9; // switched off: only shown when the author names it
    if (n.state === 'always') return 1;
    if (n.keys.some((k) => prompt.lastMatch(tail, k, tailLower) >= 0)) return 2;
    return 3;
  };
  const candidates = notes.filter((n) => !n.reserved && !isBrief(n.rel)).map((n) => ({ n, r: rank(n) })).sort((a, b) => a.r - b.r);
  const loreBudget = Math.floor(room * 0.55);
  const shown = [];
  const listed = [];
  let loreTokens = 0;
  for (const { n, r } of candidates) {
    if (r === 9) { listed.push(n.rel); continue; }
    const raw = readRaw(project.vaultPath, n.rel);
    const block = `----- NOTE: ${n.rel} -----\n${raw || '(empty)'}\n----- END NOTE -----`;
    const t = est(block) + 2;
    if (loreTokens + t > loreBudget) { listed.push(n.rel); continue; }
    loreTokens += t;
    shown.push({ rel: n.rel, title: n.title, raw, block });
  }
  shown.sort((a, b) => a.rel.localeCompare(b.rel));
  const listText = listed.length ? `\n\n# Other notes in the vault (not shown here)\nIf you need one of these, ask the author to name it.\n${listed.slice(0, 400).map((r) => `- ${r}`).join('\n')}` : '';
  room -= loreTokens + est(listText);

  const cleanStory = story.replace(/^---[ \t]*\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/, '').trim();
  const storyPart = cleanStory ? prompt.takeTail(cleanStory, Math.max(0, Math.floor((room - 60) * prompt.CHARS_PER_TOKEN))) : '';
  const cut = storyPart.length < cleanStory.length;
  const storyTokens = est(storyPart);

  let system = fixed;
  system += `\n\n# Lore notes as they are now\n${shown.length ? shown.map((s) => s.block).join('\n\n') : '(none shown)'}${listText}`;
  system += `\n\n# The story (document: ${project.documentPath || 'none open'})\n${cut ? '(The earlier part is left out for length.)\n\n' : ''}${storyPart || '(The document is empty.)'}`;

  const out = {
    style: 'chat',
    system,
    messages: [{ role: 'system', content: system }, ...history, last],
    user: last.content,
    shown: shown.map((s) => s.rel),
    listed,
    truncated: cut,
    breakdown: { instructions: est(fixed), lore: loreTokens, story: storyTokens, conversation: historyTokens + est(last.content), reply: maxOutput, context: ctx, used: est(system) + historyTokens + est(last.content) + maxOutput },
  };

  if (sample) {
    // No model: a canned reply that proposes real, harmless changes to the notes it was shown,
    // so the whole approve/skip flow can be tried.
    const blocks = [];
    if (shown[0]) blocks.push(`=== CHANGE ===\nnote: ${shown[0].rel}\naction: append\nwhy: Sample proposal: adds one line to the end of this note.\n--- content ---\n- (Added by the sample editor) This line shows what an approved append looks like.\n=== END ===`);
    if (shown[1]) blocks.push(`=== CHANGE ===\nnote: ${shown[1].rel}\naction: update\nwhy: Sample proposal: rewrites this note, keeping its text and adding a closing line.\n--- content ---\n${shown[1].raw}\n\nSample edit: this closing line was added by the sample editor.\n=== END ===`);
    blocks.push('=== CHANGE ===\nnote: Sample notes/Proposed by the sample editor.md\naction: create\nwhy: Sample proposal: a brand-new note.\n--- content ---\n---\naliases: [sample proposal]\n---\nA note created through the approval flow. Delete it whenever you like.\n=== END ===');
    const kept = briefText ? briefText.split('\n').filter((l) => l.trim().startsWith('- ')).slice(-8) : [];
    const sampleBrief = ['Sample brief. A real editor keeps its notes on the story here and reads them first next time.', ...kept, `- You asked: "${last.content.trim().slice(0, 80)}"`].join('\n');
    out.sampleReply = `[Sample editor. No model is running. I was shown ${shown.length} lore ${shown.length === 1 ? 'note' : 'notes'} and ${storyTokens} tokens of story. ${briefText ? 'I read my brief from last time first.' : 'I had no brief yet.'} You said: "${last.content.trim().slice(0, 120)}".]\n\nI've come up with ${blocks.length} ${blocks.length === 1 ? 'change' : 'changes'}:\n\n${blocks.join('\n\n')}\n\n=== BRIEF ===\n${sampleBrief}\n=== END ===`;
  }
  return out;
}

// Carries out one approved change. Returns the note's new modification time.
function apply({ project, relPath, action, content, baseMtimeMs, backupDir }) {
  const err = (status, message) => { const e = new Error(message); e.status = status; return e; };
  const rel = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.?\/+/, '');
  if (!['update', 'append', 'create'].includes(action)) throw err(400, 'Unknown kind of change.');
  if (typeof content !== 'string' || !content.trim()) throw err(400, 'The change has no text.');
  if (content.length > 400000) throw err(400, 'That change is too large to apply in one go.');
  if (rel && (rel === project.documentPath || rel === project.instructionsPath)) throw err(400, 'That note is the open document or the writing instructions. The editor can only change lore notes.');
  if (isBrief(rel)) throw err(400, "That is the editor's own brief, which it keeps by itself. It is not a lore note.");
  const abs = vault.resolveInVault(project.vaultPath, rel);
  const exists = fs.existsSync(abs);
  if (action === 'create') {
    if (exists) throw err(409, `A note already exists at ${rel}. Ask the editor for an update instead.`);
    const made = vault.createDoc(project.vaultPath, rel);
    const w = vault.writeDoc(project.vaultPath, made.path, `${content.replace(/\s+$/, '')}\n`, { force: true });
    return { path: made.path, mtimeMs: w.mtimeMs, created: true };
  }
  if (!exists) throw err(404, `There is no note at ${rel} (it may have been renamed). Nothing was changed.`);
  const current = vault.readDoc(project.vaultPath, rel);
  if (typeof baseMtimeMs === 'number' && Math.abs(current.mtimeMs - baseMtimeMs) > 2) {
    const e = err(409, 'That note was changed after you opened this proposal. Look at it again before approving.');
    e.changed = true;
    throw e;
  }
  let next;
  if (action === 'append') next = `${current.content.replace(/\s+$/, '')}${current.content.trim() ? '\n\n' : ''}${content.trim()}\n`;
  else {
    const fm = /^---[ \t]*\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*\n?/.exec(current.content);
    next = `${fm && !/^---[ \t]*\n/.test(content) ? fm[0].replace(/\n*$/, '\n') : ''}${content.replace(/\s+$/, '')}\n`;
  }
  const w = vault.writeDoc(project.vaultPath, rel, next, { baseMtimeMs: current.mtimeMs, backupDir });
  return { path: rel, mtimeMs: w.mtimeMs, created: false };
}

module.exports = { build, apply, briefPath, readBrief, saveBrief, isBrief, ROLE };
