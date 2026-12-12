#!/usr/bin/env node
// Self-contained, zero-API-key example:
//   ConversationStore + stub agent + SSE stream (./server/stream) + client (./stream-client)
//
// Run: node examples/conversation-sse.mjs
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConversationStore } from '@lyra-forge/leyline/server/conversations';
import { streamConversation } from '@lyra-forge/leyline/server/stream';
import { followConversation } from '@lyra-forge/leyline/stream-client';

const dir = mkdtempSync(path.join(tmpdir(), 'leyline-example-'));
const docKey = 'doc-1';

const store = createConversationStore({
  dir,
  maxLanes: 1,
  async run(turn, _lane, _signal, tools) {
    tools.activity({ kind: 'command', label: 'read_doc', status: 'done' });
    for (const chunk of ['Reviewed the draft. ', 'Suggested 2 concise edits.']) {
      tools.text(chunk);
      await new Promise(r => setTimeout(r, 10));
    }
    return { message: `Done: ${turn.user} -> 2 concise edits applied.` };
  },
});

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/stream') {
    streamConversation(store, url.searchParams.get('key') || docKey, req, res);
    return;
  }
  res.writeHead(404).end();
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

try {
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  const events = [];

  const feed = followConversation(`http://127.0.0.1:${port}/stream?key=${docKey}`, {
    onChange(conversation, event) {
      events.push(event.type);
      const latest = conversation.turns.at(-1);
      if (latest?.status === 'succeeded') resolveDone(latest);
    },
  });

  await store.send(docKey, { user: 'Tighten the opening paragraph' });
  const finished = await done;

  console.log(`Conversation "${docKey}" completed turn ${finished.id}`);
  console.log(`Events observed: ${events.join(', ')}`);
  console.log(`Reply: ${finished.message}`);

  feed.close();
} finally {
  await store.close();
  await new Promise(resolve => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
}
