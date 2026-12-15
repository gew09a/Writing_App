'use strict';
// Decides which lore notes go in, and builds the text sent to the model so it
// fits the context length.

const CHARS_PER_TOKEN = 3.6;
const estimateTokens = (s) => (s ? Math.ceil(s.length / CHARS_PER_TOKEN) : 0);

const DEFAULT_INSTRUCTIONS = [
  'You are co-writing a piece of fiction with its author.',
  'Continue the story in the same voice, tense and point of view as the text so far.',
  'Keep to what the story and the reference notes have established.',
  "Move the scene forward with concrete action, dialogue and detail. Don't summarise, don't wrap the scene up early, and don't comment on the writing.",
].join(' ');

// Curly quotes and the various dashes are treated as their plain forms, so a
// note called "Mara's Ship" still matches text typed with a typographic apostrophe.
// Every replacement is one character for one, so positions stay the same.
function plain(s) {
  return s.replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2010-\u2015]/g, '-');
}

function keyPattern(key) {
  const esc = plain(key).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  // Whole words only, but let a plural or possessive ending through.
  return new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?:['’]s|s|es)?(?![\\p{L}\\p{N}])`, 'giu');
}

function lastMatch(text, key, lower) {
  if (!key || key.trim().length < 2) return -1;
  text = plain(text);
  // Cheap check first: the key's first word has to be there at all.
  const first = plain(key).trim().split(/\s+/)[0].toLowerCase();
  if (!(lower || text.toLowerCase()).includes(first)) return -1;
  let last = -1;
  for (const m of text.matchAll(keyPattern(key))) last = m.index;
  return last;
}

// notes: [{ rel, title, keys, body, state }] where state is always | keyword | off
function selectLore({ notes, scanText, budget }) {
  const included = [];
  const skipped = [];
  let used = 0;
  const candidates = [];
  for (const n of notes) {
    if (n.state !== 'always' || !n.body) continue;
    candidates.push({ n, mode: 'always', trigger: null, pos: -1 });
  }
  const hits = [];
  scanText = plain(scanText || '');
  const lower = scanText.toLowerCase();
  for (const n of notes) {
    if (n.state !== 'keyword' || !n.body) continue;
    let best = -1;
    let trigger = null;
    for (const k of n.keys) {
      const p = lastMatch(scanText, k, lower);
      if (p > best) { best = p; trigger = k; }
    }
    if (best >= 0) hits.push({ n, mode: 'keyword', trigger, pos: best });
  }
  hits.sort((a, b) => b.pos - a.pos); // most recently mentioned gets first claim on the budget
  for (const c of [...candidates, ...hits]) {
    const text = `## ${c.n.title}\n${c.n.body}`;
    const tokens = estimateTokens(text) + 2;
    if (used + tokens > budget) {
      skipped.push({ rel: c.n.rel, title: c.n.title, mode: c.mode, tokens });
      continue;
    }
    used += tokens;
    included.push({ rel: c.n.rel, title: c.n.title, mode: c.mode, trigger: c.trigger, tokens, pos: c.pos, text });
  }
  // In the prompt: always-on notes first, then keyword notes with the most recent mention last.
  const ordered = [...included.filter((i) => i.mode === 'always'), ...included.filter((i) => i.mode === 'keyword').sort((a, b) => a.pos - b.pos)];
  return {
    included: included.map(({ text, pos, ...rest }) => rest),
    skipped,
    text: ordered.map((i) => i.text).join('\n\n'),
    tokens: used,
  };
}

// The last n characters of the story, starting at a clean break where one is close.
function takeTail(story, n) {
  if (n <= 0) return '';
  if (story.length <= n) return story;
  let start = story.length - n;
  const c = story.charCodeAt(start);
  if (c >= 0xdc00 && c <= 0xdfff) start++; // don't begin in the middle of an emoji
  const window = story.slice(start, start + Math.min(1500, Math.floor(n * 0.2)));
  let m = /\n\s*\n/.exec(window);
  if (m) start += m.index + m[0].length;
  else if ((m = /[.!?]["'”’]?\s+/.exec(window.slice(0, 400)))) start += m.index + m[0].length;
  else if ((m = /\s+/.exec(window.slice(0, 80)))) start += m.index + m[0].length;
  return story.slice(start);
}

function stripFrontmatter(text) {
  const m = /^---[ \t]*\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  return m ? text.slice(m[0].length) : text;
}

// Where the last complete sentence in a piece of text ends (the position just
// past its closing punctuation and any closing quote), or -1 if there is none.
function lastSentenceEnd(text) {
  const re = /(?:[.!?\u2026]+|[\u2014\u2013-](?=["\u201d\u2019]))["'\u201d\u2019)\]*_]*(?=\s|$)/g;
  let end = -1;
  let m;
  while ((m = re.exec(text))) end = m.index + m[0].length;
  return end;
}

function taskText({ hasStory, direction, authorsNote, maxOutput, passageWords, hasGlobal }) {
  // The reply limit is a ceiling, never a target. A direction sets its own
  // length; with none, the usual passage length is what to aim for.
  const limit = Math.max(30, Math.round((maxOutput * 0.7) / 10) * 10);
  const usual = Math.min(limit, Math.max(30, Math.round((passageWords || 300) / 10) * 10));
  const length = direction
    ? `Let the direction set the length: write what it asks for and stop as soon as that is written, whether that takes a paragraph or several pages. If it leaves the length open, write about ${usual} words. Never pad or carry on past what was asked to fill space${limit > usual ? `; the most there is room for is about ${limit} words` : ''}.`
    : `Write about ${usual} words.`;
  // A short direction rides along in the sentence. A long one, or one with
  // paragraphs, is set apart whole, so pasted draft text keeps its shape.
  let dir = '';
  if (direction && (direction.includes('\n') || direction.length > 400)) {
    dir = `\nThe author's direction for this passage is between the two lines of dashes. Everything there comes from the author: follow what it asks, and if it includes draft text, work from that text as asked.\n-----\n${direction}\n-----`;
  } else if (direction) {
    dir = ` Follow this direction from the author: ${direction}`;
  }
  if (authorsNote) dir += `\nAuthor's note, to keep in mind while writing: ${authorsNote}`;
  // Said last, where it carries most weight: stop cleanly, and don't tie the scene off.
  const ending = ` End on a complete sentence with the scene still in progress: don't conclude it, sum it up or skip ahead in time unless told to.${hasGlobal ? " Keep to the author's standing rules given at the start." : ''}`;
  if (hasStory) {
    return `Continue the story from the exact point where it stops.${dir}\nWrite only the new text. ${length} No preamble, recap, title or commentary. If the text stops mid-sentence, finish that sentence first.${ending}`;
  }
  return `Write the opening of the story.${dir}\nWrite only story text. ${length} No preamble, title or commentary.${ending}`;
}

// Builds the request and trims the story to fit.
// count(text) returns a token count; it may be exact (KoboldCpp) or an estimate.
async function assemble({ globalInstructions, instructions, memory, authorsNote, loreText, story, direction, ctx, maxOutput, passageWords, style, count }) {
  count = count || (async (s) => estimateTokens(s));
  // Global instructions lead; the project's own instructions (or the built-in ones) follow.
  const globalText = (globalInstructions || '').trim();
  instructions = (instructions || '').trim() || DEFAULT_INSTRUCTIONS;
  if (globalText) instructions = `${globalText}\n\n${instructions}`;
  memory = (memory || '').trim();
  authorsNote = (authorsNote || '').trim().replace(/\s*\n\s*/g, ' ');
  direction = (direction || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  story = stripFrontmatter(story || '').replace(/^\s+/, '');
  const hasStory = story.trim().length > 0;
  const raw = style === 'raw';

  let system = instructions;
  if (memory) system += `\n\n# Memory\nThe author's standing notes about this story. Treat them as true throughout.\n\n${memory}`;
  if (loreText) system += `\n\n# Reference notes\nThese notes are canon for this story. Use them to stay consistent. Don't quote or summarise them.\n\n${loreText}`;

  const task = taskText({ hasStory, direction, authorsNote, maxOutput, passageWords, hasGlobal: !!globalText });
  const rawNote = [authorsNote, direction].filter(Boolean).join(' ');
  const fixedText = raw ? `${system}\n\n***\n\n${rawNote ? `[Author's note: ${rawNote}]\n\n` : ''}` : `${system}\n# Story so far\n\n\n\n# Your task\n${task}`;
  const instrTokens = await count(instructions);
  const memoryTokens = (memory ? await count(memory) : 0) + (authorsNote ? await count(authorsNote) : 0);
  const loreTokens = loreText ? await count(loreText) : 0;
  const directionTokens = direction ? await count(direction) : 0;
  const fixedTokens = await count(fixedText);
  const margin = 64; // chat template wrapping, rounding
  const storyBudget = ctx - maxOutput - fixedTokens - margin;

  let tail = '';
  let storyTokens = 0;
  if (hasStory) {
    if (storyBudget < 150) {
      const big = directionTokens > fixedTokens / 3;
      const e = new Error(`${big ? `Instructions, lore and your direction (${directionTokens.toLocaleString('en-US')} tokens of it)` : 'Instructions and lore'} take ${fixedTokens.toLocaleString('en-US')} tokens, which leaves no room for the story in a ${ctx.toLocaleString('en-US')}-token context with a ${maxOutput}-token reply. Raise the context length, or ${big ? 'shorten the direction, or ' : ''}lower the lore budget or reply length.`);
      e.status = 400;
      throw e;
    }
    tail = takeTail(story, Math.floor(storyBudget * CHARS_PER_TOKEN));
    storyTokens = await count(tail);
    if (storyTokens < storyBudget * 0.8 && tail.length < story.length) {
      tail = takeTail(story, Math.floor((tail.length * storyBudget) / Math.max(1, storyTokens) * 0.95));
      storyTokens = await count(tail);
    }
    for (let i = 0; i < 5 && storyTokens > storyBudget; i++) {
      tail = takeTail(story, Math.floor((tail.length * storyBudget) / storyTokens * 0.97));
      storyTokens = await count(tail);
    }
  }
  if (!hasStory && ctx - maxOutput - fixedTokens - margin < 0) {
    const e = new Error(`Instructions, lore and your direction take ${fixedTokens.toLocaleString('en-US')} tokens, more than a ${ctx.toLocaleString('en-US')}-token context holds with a ${maxOutput}-token reply. Raise the context length, or shorten the direction.`);
    e.status = 400;
    throw e;
  }
  const truncated = tail.length < story.length;

  const out = {
    style: raw ? 'raw' : 'chat',
    system,
    truncated,
    breakdown: { instructions: instrTokens, memory: memoryTokens, lore: loreTokens, direction: directionTokens, story: storyTokens, reply: maxOutput, context: ctx, used: fixedTokens + storyTokens + maxOutput },
  };

  if (raw) {
    // Plain continuation: the model sees the notes, then the story, and keeps typing.
    let body = tail.replace(/[ \t]+$/, '');
    if (rawNote && hasStory) {
      // The classic placement: just above the last paragraph, close enough to steer.
      const cut = body.lastIndexOf('\n\n');
      const note = `[Author's note: ${rawNote}]`;
      body = cut > 0 ? `${body.slice(0, cut)}\n\n${note}${body.slice(cut)}` : `${note}\n\n${body}`;
    } else if (rawNote) {
      body = `[Author's note: ${rawNote}]\n\n`;
    }
    out.prompt = `${system}\n\n***\n\n${body}`;
  } else {
    const user = hasStory
      ? `# Story so far\n${truncated ? '(Earlier chapters are left out for length.)\n' : ''}\n${tail}\n\n# Your task\n${task}`
      : `# Your task\n${task}`;
    out.user = user;
    out.messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  }
  return out;
}

// What goes between the existing text and the model's first word.
function joinerFor(story, firstChar) {
  if (!story || !story.trim()) return '';
  const blankLines = story.trim().includes('\n\n') || !story.trim().includes('\n'); // paragraphs separated by an empty line?
  const trailing = /\s*$/.exec(story)[0];
  if (trailing.includes('\n')) return '\n'.repeat(Math.max(0, (blankLines ? 2 : 1) - trailing.split('\n').length + 1));
  if (trailing) return '';
  if (/[\u2014\u2013-]$/.test(story)) return ''; // a dash runs straight on
  if (/[.!?\u2026"'\u201d\u2019*_)\]~]$/.test(story)) {
    return blankLines ? '\n\n' : '\n';
  }
  return /^[,.;:!?…'’”)]/.test(firstChar) ? '' : ' ';
}

module.exports = { plain, lastSentenceEnd, estimateTokens, selectLore, takeTail, assemble, joinerFor, keyPattern, lastMatch, DEFAULT_INSTRUCTIONS, CHARS_PER_TOKEN };
