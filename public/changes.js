'use strict';
/* Reading the editor's proposed lore changes out of its reply, and showing
   what a change would do. Used by the page and by the tests. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Changes = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const START = /^[ \t>*]*={2,}[ \t]*CHANGE[ \t]*={2,}[ \t*]*$/i;
  const END = /^[ \t>*]*={2,}[ \t]*END[ \t]*={2,}[ \t*]*$/i;
  const CONTENT = /^[ \t]*-{2,}[ \t]*content[ \t]*-{2,}[ \t]*$/i;
  const BRIEF = /^[ \t>*]*={2,}[ \t]*BRIEF[ \t]*={2,}[ \t*]*$/i;
  const ACTIONS = { update: 'update', replace: 'update', edit: 'update', rewrite: 'update', modify: 'update', append: 'append', add: 'append', create: 'create', new: 'create' };

  function cleanPath(p) {
    p = String(p || '').trim().replace(/^[`"'\[]+|[`"'\]]+$/g, '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\.?\/+/, '').trim();
    if (p && !/\.md$/i.test(p)) p += '.md';
    return p;
  }

  function cleanContent(lines) {
    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    // Some models wrap the note in a code fence; take it back out.
    if (lines.length >= 2 && /^```/.test(lines[0].trim()) && lines[lines.length - 1].trim() === '```') lines = lines.slice(1, -1);
    return lines.join('\n');
  }

  // Splits a reply into what the editor said and the changes it proposed.
  function parseChanges(text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const prose = [];
    const changes = [];
    let unreadable = 0;
    let brief = null;
    let briefComplete = false;
    let i = 0;
    while (i < lines.length) {
      if (BRIEF.test(lines[i])) {
        // The editor's updated notes to itself. The last one in a reply is the one that counts.
        i++;
        const body = [];
        while (i < lines.length && !END.test(lines[i]) && !START.test(lines[i]) && !BRIEF.test(lines[i])) { body.push(lines[i]); i++; }
        briefComplete = i < lines.length && END.test(lines[i]);
        if (briefComplete) i++;
        brief = cleanContent(body);
        continue;
      }
      if (!START.test(lines[i])) { prose.push(lines[i]); i++; continue; }
      i++;
      const head = {};
      while (i < lines.length && !CONTENT.test(lines[i]) && !END.test(lines[i]) && !START.test(lines[i]) && !BRIEF.test(lines[i])) {
        const m = /^[ \t*-]*([A-Za-z]+)[ \t*]*:[ \t]*(.*)$/.exec(lines[i]);
        if (m) head[m[1].toLowerCase()] = m[2].replace(/^[\s*`]+|[\s*`]+$/g, '');
        i++;
      }
      const body = [];
      let closed = false;
      if (i < lines.length && CONTENT.test(lines[i])) {
        i++;
        while (i < lines.length && !END.test(lines[i]) && !START.test(lines[i]) && !BRIEF.test(lines[i])) { body.push(lines[i]); i++; }
      }
      if (i < lines.length && END.test(lines[i])) { closed = true; i++; }
      const note = cleanPath(head.note || head.path || head.file);
      const action = ACTIONS[String(head.action || '').toLowerCase().split(/\s/)[0]];
      const content = cleanContent(body);
      if (!note || !action || !content) { unreadable++; continue; }
      changes.push({ note, action, why: head.why || head.reason || head.summary || '', content, incomplete: !closed });
    }
    return { text: prose.join('\n').replace(/\n{3,}/g, '\n\n').trim(), changes, unreadable, brief: brief && brief.trim() ? brief : null, briefComplete: !!(brief && brief.trim()) && briefComplete };
  }

  // What the note would hold if the change were approved.
  function resultOf(change, current) {
    current = current || '';
    if (change.action === 'append') return `${current.replace(/\s+$/, '')}${current.trim() ? '\n\n' : ''}${change.content.trim()}\n`;
    if (change.action === 'update') {
      // A note's front matter (aliases, lore setting) is kept even if the editor left it out.
      const fm = /^---[ \t]*\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*\n?/.exec(current);
      const hasOwn = /^---[ \t]*\n/.test(change.content);
      return `${fm && !hasOwn ? `${fm[0].replace(/\n*$/, '\n')}` : ''}${change.content.replace(/\s+$/, '')}\n`;
    }
    return `${change.content.replace(/\s+$/, '')}\n`;
  }

  // Line-by-line comparison: [{ type: 'same' | 'add' | 'del', line }]
  function diffLines(before, after) {
    const a = before ? before.replace(/\n$/, '').split('\n') : [];
    const b = after ? after.replace(/\n$/, '').split('\n') : [];
    if (a.length * b.length > 4000000) return [...a.map((line) => ({ type: 'del', line })), ...b.map((line) => ({ type: 'add', line }))];
    const w = b.length + 1;
    const lcs = new Uint32Array((a.length + 1) * w);
    for (let x = a.length - 1; x >= 0; x--) {
      for (let y = b.length - 1; y >= 0; y--) lcs[x * w + y] = a[x] === b[y] ? lcs[(x + 1) * w + y + 1] + 1 : Math.max(lcs[(x + 1) * w + y], lcs[x * w + y + 1]);
    }
    const out = [];
    let x = 0;
    let y = 0;
    while (x < a.length && y < b.length) {
      if (a[x] === b[y]) { out.push({ type: 'same', line: a[x] }); x++; y++; }
      else if (lcs[(x + 1) * w + y] >= lcs[x * w + y + 1]) out.push({ type: 'del', line: a[x++] });
      else out.push({ type: 'add', line: b[y++] });
    }
    while (x < a.length) out.push({ type: 'del', line: a[x++] });
    while (y < b.length) out.push({ type: 'add', line: b[y++] });
    return out;
  }

  // What the editor is told about its earlier proposals on later turns.
  function forHistory(message) {
    const lines = (message.changes || []).map((c) => `(You proposed to ${c.action} "${c.note}". The author ${c.status === 'approved' ? 'approved it; it is done' : c.status === 'skipped' ? 'turned it down' : 'has not decided yet'}.)`);
    return [message.prose || '', ...lines].filter(Boolean).join('\n');
  }

  return { parseChanges, resultOf, diffLines, forHistory, cleanPath };
}));
