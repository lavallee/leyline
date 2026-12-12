// Event Stream Inspector: live SSE wire-frame capture, filtering, toggle state,
// bounded buffer, and zero-external-dependency component contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConversationStore as create } from '../server/conversations.mjs';
import { streamConversation } from '../server/stream.mjs';
import { followConversation } from '../src/stream-client.mjs';
import {
  createInspectorState,
  filterWireFrames,
  formatFramePayload,
  formatFramePreview,
  formatFrameTime,
  normalizeWireFrame,
} from '../src/event-stream-inspector.mjs';
import { tempDir, until, beforeCleanup } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const createConversationStore = options => { const store = create(options); beforeCleanup(() => store.close()); return store; };

test('event capture: followConversation onFrame streams live SSE frames into the inspector', async t => {
  const dir = await tempDir(t);
  const store = createConversationStore({
    dir,
    coalesce: 0,
    saveDelay: 0,
    run: async (_turn, lane, _signal, tools) => {
      tools.activity({ id: 'act-1', kind: 'activity', title: 'Inspect draft', status: 'done' });
      tools.text('Draft looks clean.');
      await store.save(lane.key);
      return { message: 'Draft looks clean.' };
    },
  });

  const sockets = new Set();
  const server = http.createServer((req, res) => {
    streamConversation(store, 'doc-wire', req, res);
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  beforeCleanup(() => new Promise(resolve => { for (const s of sockets) s.destroy(); server.close(resolve); }));

  const inspector = createInspectorState();
  const client = followConversation(`http://127.0.0.1:${server.address().port}/stream`, {
    onFrame: frame => inspector.capture(frame),
  });
  beforeCleanup(() => client.close());

  await until(() => inspector.getSnapshot().frames.length >= 1);
  await store.send('doc-wire', { user: 'Check wire frames' });
  await until(() => inspector.getSnapshot().frames.some(f => f.type === 'turn.finished'));

  const snap = inspector.getSnapshot();
  assert.equal(snap.frames[0].event, 'snapshot');
  assert.equal(snap.frames[0].type, 'snapshot:start');
  assert.equal(snap.frames[0].seq, 0);
  assert.ok(snap.frames[0].id.endsWith(':0'));

  const types = snap.frames.map(f => f.type);
  assert.ok(types.includes('turn.created'), `expected turn.created in ${types}`);
  assert.ok(types.includes('turn.status'), `expected turn.status in ${types}`);
  assert.ok(types.includes('turn.activity'), `expected turn.activity in ${types}`);
  assert.ok(types.includes('turn.text'), `expected turn.text in ${types}`);
  assert.ok(types.includes('turn.finished'), `expected turn.finished in ${types}`);

  const finished = snap.frames.find(f => f.type === 'turn.finished');
  assert.equal(typeof finished.seq, 'number');
  assert.ok(finished.seq > 0);
  assert.match(formatFrameTime(finished.at), /^\d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.ok(finished.preview.includes('turn.finished'));
  assert.ok(formatFramePayload(finished.payload).includes('Draft looks clean.'));

  client.close();
});

test('filtering: filters frames by type, text query, cursor/seq, and payload preview', () => {
  const inspector = createInspectorState();
  inspector.capture({ event: 'snapshot', id: 'abc:0', data: { cursor: 'abc:0', reason: 'start', conversation: { key: 'k', turns: [] } } });
  inspector.capture({ event: 'message', id: 'abc:1', data: { seq: 1, at: '2026-12-01T10:00:00.123Z', type: 'turn.created', turn: { id: 't1', user: 'Summarize' } } });
  inspector.capture({ event: 'message', id: 'abc:2', data: { seq: 2, at: '2026-12-01T10:00:01.000Z', type: 'turn.text', turnId: 't1', append: { preview: 'Hello world' } } });
  inspector.capture({ event: 'message', id: 'abc:3', data: { seq: 3, at: '2026-12-01T10:00:02.000Z', type: 'turn.finished', turnId: 't1', set: { status: 'succeeded' } } });

  assert.equal(inspector.getSnapshot().filteredFrames.length, 4);
  assert.deepEqual(inspector.getSnapshot().types, ['snapshot:start', 'turn.created', 'turn.finished', 'turn.text']);

  // Type filter
  inspector.setTypeFilter('turn.text');
  assert.deepEqual(inspector.getSnapshot().filteredFrames.map(f => f.seq), [2]);

  // Prefix match for 'snapshot'
  inspector.setTypeFilter('snapshot');
  assert.deepEqual(inspector.getSnapshot().filteredFrames.map(f => f.type), ['snapshot:start']);

  // Text query (case-insensitive against payload JSON)
  inspector.setTypeFilter('all');
  inspector.setFilter('HELLO WORLD');
  assert.deepEqual(inspector.getSnapshot().filteredFrames.map(f => f.type), ['turn.text']);

  // Query against cursor/id
  inspector.setFilter('abc:3');
  assert.deepEqual(inspector.getSnapshot().filteredFrames.map(f => f.type), ['turn.finished']);

  // Combined type + query filter
  inspector.setTypeFilter('turn.created');
  inspector.setFilter('summarize');
  assert.equal(inspector.getSnapshot().filteredFrames.length, 1);
  inspector.setFilter('nonexistent');
  assert.equal(inspector.getSnapshot().filteredFrames.length, 0);

  // Direct helper
  const direct = filterWireFrames(inspector.getSnapshot().frames, { query: 'succeeded' });
  assert.equal(direct.length, 1);
  assert.equal(direct[0].type, 'turn.finished');
});

test('toggle state, pause/resume, selection, bounded buffer, and clear controls', () => {
  const events = [];
  const inspector = createInspectorState({ defaultOpen: false, maxFrames: 3 });
  const unsub = inspector.subscribe(snap => events.push({ open: snap.open, count: snap.frames.length, selected: snap.selectedId }));

  assert.equal(inspector.getSnapshot().open, false);
  assert.equal(inspector.toggle(), true);
  assert.equal(inspector.getSnapshot().open, true);
  assert.equal(inspector.toggle(), false);
  assert.equal(inspector.setOpen(true), true);
  assert.equal(inspector.toggle(false), false);

  // Bounded buffer keeps newest maxFrames
  for (let i = 1; i <= 5; i++) {
    inspector.capture({ event: 'message', id: `ep:${i}`, data: { seq: i, at: '2026-12-01T12:00:00.000Z', type: 'turn.text', append: { preview: `chunk-${i}` } } });
  }
  assert.equal(inspector.getSnapshot().frames.length, 3);
  assert.equal(inspector.getSnapshot().totalCaptured, 5);
  assert.deepEqual(inspector.getSnapshot().frames.map(f => f.seq), [3, 4, 5]);

  // Pause drops incoming frames until resumed
  inspector.setPaused(true);
  assert.equal(inspector.capture({ event: 'message', id: 'ep:6', data: { seq: 6, type: 'turn.text' } }), null);
  assert.equal(inspector.getSnapshot().frames.length, 3);
  inspector.setPaused(false);
  const resumed = inspector.capture({ event: 'message', id: 'ep:7', data: { seq: 7, type: 'turn.finished' } });
  assert.ok(resumed);
  assert.deepEqual(inspector.getSnapshot().frames.map(f => f.seq), [4, 5, 7]);

  // Selection & clear
  inspector.select(resumed.uid);
  assert.equal(inspector.getSnapshot().selectedId, resumed.uid);
  inspector.clear();
  assert.equal(inspector.getSnapshot().frames.length, 0);
  assert.equal(inspector.getSnapshot().selectedId, null);

  unsub();
  const before = events.length;
  inspector.toggle(true);
  assert.equal(events.length, before, 'unsubscribed listener is no longer notified');
});

test('helpers: normalizeWireFrame and preview truncation handle edge cases', () => {
  const plain = normalizeWireFrame({ type: 'reset', seq: 9, at: '2026-12-01T00:00:00.000Z' }, 'u-1');
  assert.equal(plain.type, 'reset');
  assert.equal(plain.seq, 9);
  assert.equal(normalizeWireFrame(plain, 'u-2'), plain, 'already normalized frame is returned as-is');

  const longPreview = formatFramePreview({ text: 'a'.repeat(500) }, 40);
  assert.equal(longPreview.length, 40);
  assert.ok(longPreview.endsWith('…'));
});

test('component contract: EventStreamInspector is zero-external-dep, browser-safe, and exported with Shell', async () => {
  const stateSrc = await readFile(path.join(root, 'src/event-stream-inspector.mjs'), 'utf8');
  const compSrc = await readFile(path.join(root, 'src/event-stream-inspector.tsx'), 'utf8');
  const shellSrc = await readFile(path.join(root, 'src/shell.tsx'), 'utf8');

  // State module uses no Node built-ins or external packages
  assert.ok(!/from\s+['"]node:/.test(stateSrc), 'event-stream-inspector.mjs has no node: imports');
  assert.ok(!/^\s*import\b/m.test(stateSrc), 'event-stream-inspector.mjs has zero imports');

  // React component only imports from 'react' and relative local modules
  for (const [, specifier] of compSrc.matchAll(/^\s*import\b[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
    assert.ok(specifier === 'react' || specifier.startsWith('.'), `unexpected external import: ${specifier}`);
  }
  assert.match(compSrc, /export function EventStreamInspector\b/);
  assert.match(compSrc, /export function useEventStreamInspector\b/);

  // Re-exported alongside Shell
  assert.match(shellSrc, /export\s*\{[^}]*\bEventStreamInspector\b/);
});
