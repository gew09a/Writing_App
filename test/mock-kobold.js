'use strict';
// Stand-in for KoboldCpp used by the tests. Accepts the same launch flags the
// app passes and answers the handful of endpoints the app calls.
const http = require('http');
const path = require('path');
const fs = require('fs');
const argv = process.argv.slice(2);
const arg = (name, d) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : d; };
const model = arg('--model', '');
const ctx = Number(arg('--contextsize', 16384));
const port = Number(arg('--port', 5001));
const recordFile = process.env.MOCK_RECORD;
if (process.env.MOCK_IGNORE_TERM) process.on('SIGTERM', () => {}); // a server that shrugs off a polite stop
if (/broken/i.test(model)) { console.error('Failed to load model: file is not a valid GGUF'); process.exit(3); }
console.log(`Loading model ${path.basename(model)} with context ${ctx}`);
const reply = process.env.MOCK_REPLY || '<think>plan the scene</think>\n\nThe door gave way under her shoulder. Beyond it the corridor ran on into the dark, and somewhere ahead a pump was still turning.';
const body = (req) => new Promise((r) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => r(s ? JSON.parse(s) : {})); });
setTimeout(() => {
  http.createServer(async (req, res) => {
    const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/v1/model') return json({ result: 'koboldcpp/' + path.basename(model, '.gguf') });
    if (req.url === '/api/extra/true_max_context_length') return json({ value: ctx });
    const b = req.method === 'POST' ? await body(req) : {};
    if (req.url === '/api/extra/tokencount') return json({ value: Math.ceil((b.prompt || '').length / 3) });
    if (req.url === '/api/extra/abort') { if (recordFile) fs.writeFileSync(recordFile + '.abort', '1'); return json({ success: 'true' }); }
    if (req.url === '/v1/chat/completions' || req.url === '/v1/completions') {
      if (recordFile) fs.writeFileSync(recordFile, JSON.stringify({ url: req.url, body: b, model, ctx }));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chat = req.url.includes('chat');
      const asked = JSON.stringify(b);
      let text = chat ? reply : ' ' + reply.replace(/<think>.*?<\/think>\s*/s, '');
      if (asked.includes('THINK FOREVER')) text = '<think>I will consider this at great length and never finish';
      // Acting as the editor: discuss, then propose lore changes in the agreed form (one of them malformed).
      if (asked.includes('continuity keeper')) {
        text = ['<think>compare the notes with the story</think>', 'The tug is described two ways. I\'ve come up with 3 changes:', '',
          '=== CHANGE ===', 'note: Lore/Heron.md', 'action: append', 'why: The story now says the pump failed.', '--- content ---', '- The bilge pump failed at Kessa Deep.', '=== END ===', '',
          '=== CHANGE ===', 'note: Lore/Mara Venn.md', 'action: update', 'why: She is captain, not commander.', '--- content ---', 'Mara Venn captains the salvage tug [[Heron|the Heron]]. She lost two fingers at Kessa Deep.', '=== END ===', '',
          '=== CHANGE ===', 'note: Lore/New Harbor', 'action: create', 'why: A place the story introduces.', '--- content ---', 'New Harbor is where the Heron refits.', '=== END ===', '',
          '=== CHANGE ===', 'action: update', '--- content ---', 'a block with no note named', '=== END ===', '', 'Tell me which you want.', '',
          '=== BRIEF ===', '## Where things stand', 'The tug has reached Kessa Deep.', '- The pump arc is advancing; Oskar will likely need a character update next run.', ...(asked.includes('CUT BRIEF') ? [] : ['=== END ==='])].join('\n');
      }
      const pieces = text.match(/\S+\s*|\s+/g);
      let i = 0;
      const delay = Number(process.env.MOCK_DELAY || 2);
      const tick = () => {
        if (res.destroyed) return;
        if (asked.includes('CUT BRIEF') && i >= pieces.length) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        if (asked.includes('CUT SHORT') && i === 14) {
          // The reply length ran out: stop part-way through a sentence.
          res.write(`data: ${JSON.stringify({ choices: [chat ? { delta: {}, finish_reason: 'length' } : { text: '', finish_reason: 'length' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        if (i >= pieces.length) {
          res.write(`data: ${JSON.stringify({ choices: [chat ? { delta: {}, finish_reason: 'stop' } : { text: '', finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        if (asked.includes('CRASH NOW') && i === 9) process.exit(9); // dies part-way through a reply
        const piece = pieces[i++];
        res.write(`data: ${JSON.stringify({ choices: [chat ? { delta: { content: piece }, finish_reason: null } : { text: piece, finish_reason: null }] })}\n\n`);
        setTimeout(tick, delay);
      };
      return tick();
    }
    res.writeHead(404); res.end();
  }).listen(port, '127.0.0.1', () => console.log(`Listening on ${port}`));
}, Number(process.env.MOCK_LOAD_MS || 300));
