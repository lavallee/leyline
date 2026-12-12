#!/usr/bin/env node
// Self-contained, zero-API-key example:
//   MCP tool-call approval/denial flow using ./server/conversations (`onAsk` + `tools.ask` +
//   `store.answer`) and ./server/mcp (`serveMcp` over in-memory stdio streams).
//
// Run: node examples/mcp-tool-approval.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createConversationStore } from '@lyra-forge/leyline/server/conversations';
import { serveMcp } from '@lyra-forge/leyline/server/mcp';

const dir = mkdtempSync(path.join(tmpdir(), 'leyline-approval-'));
const docKey = 'spec-1';
const doc = {
  title: 'Release Spec',
  sections: {
    intro: 'Overview of the release.',
    appendix: 'Scratch notes to be removed.',
  },
};

// 1. Expose host document tools through ./server/mcp over in-memory streams.
const mcpTools = [
  {
    name: 'read_doc',
    description: 'Read current document sections.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'delete_section',
    description: 'Delete a named section from the document (requires approval).',
    inputSchema: {
      type: 'object',
      required: ['section'],
      properties: { section: { type: 'string' } },
    },
  },
];

const input = new PassThrough();
const output = new PassThrough();
const pendingRpc = new Map();
let rpcId = 0;
let buf = '';

output.on('data', chunk => {
  buf += chunk.toString('utf8');
  for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pendingRpc.has(msg.id)) {
      pendingRpc.get(msg.id)(msg);
      pendingRpc.delete(msg.id);
    }
  }
});

function mcpCall(method, params = {}) {
  const id = ++rpcId;
  return new Promise(resolve => {
    pendingRpc.set(id, resolve);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

const served = serveMcp({
  tools: mcpTools,
  async call(name, args) {
    if (name === 'read_doc') return { title: doc.title, sections: Object.keys(doc.sections) };
    if (name === 'delete_section') {
      const target = String(args.section);
      const existed = Object.prototype.hasOwnProperty.call(doc.sections, target);
      delete doc.sections[target];
      return { deleted: target, existed, remaining: Object.keys(doc.sections) };
    }
    throw new Error(`Unknown tool: ${name}`);
  },
  input,
  output,
});

// Initialize the MCP session.
await mcpCall('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'approval-demo', version: '1.0' } });
input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

// 2. Create a conversation store whose `onAsk` policy auto-approves read-only tools
//    and holds destructive tool calls pending until a person answers via `store.answer()`.
const decisionsLog = [];
const store = createConversationStore({
  dir,
  maxLanes: 1,
  askTimeout: 10_000,
  onAsk(ask) {
    if (ask.detail?.tool === 'read_doc') return 'accept';
    return undefined; // leave pending for a human decision
  },
  async run(turn, _lane, _signal, tools) {
    const { tool, args } = tools.payload;
    const answer = await tools.ask({
      kind: 'permissions',
      title: `Call MCP tool "${tool}"`,
      detail: { tool, args },
      options: [
        { id: 'accept', label: 'Approve' },
        { id: 'decline', label: 'Deny' },
      ],
    });
    const decision = typeof answer === 'string' ? answer : answer?.option ?? 'decline';
    decisionsLog.push({ tool, args, decision });

    if (decision !== 'accept') {
      tools.activity({ id: `mcp-${turn.id}`, kind: 'activity', title: `${tool} denied`, status: 'stopped' });
      return { message: `Denied tool call: ${tool}(${JSON.stringify(args)})` };
    }

    const res = await mcpCall('tools/call', { name: tool, arguments: args });
    const result = res.result.structuredContent;
    tools.activity({ id: `mcp-${turn.id}`, kind: 'activity', title: `${tool} approved`, status: 'done' });
    return { message: `Executed ${tool}: ${JSON.stringify(result)}` };
  },
});

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for turn state');
    await new Promise(r => setTimeout(r, 10));
  }
}

try {
  // Turn 1: Read-only tool -> auto-approved by policy.
  const t1 = await store.send(docKey, {
    user: 'Inspect the document sections',
    payload: { tool: 'read_doc', args: {} },
  });
  await waitFor(() => t1.status === 'succeeded');

  // Turn 2: Destructive tool -> pending ask -> human approves.
  const t2 = await store.send(docKey, {
    user: 'Remove the scratch appendix',
    payload: { tool: 'delete_section', args: { section: 'appendix' } },
  });
  await waitFor(() => t2.asks?.some(a => a.status === 'pending'));
  await store.answer(docKey, t2.id, t2.asks[0].id, 'accept');
  await waitFor(() => t2.status === 'succeeded');

  // Turn 3: Destructive tool -> pending ask -> human denies.
  const t3 = await store.send(docKey, {
    user: 'Remove the intro section',
    payload: { tool: 'delete_section', args: { section: 'intro' } },
  });
  await waitFor(() => t3.asks?.some(a => a.status === 'pending'));
  await store.answer(docKey, t3.id, t3.asks[0].id, 'decline');
  await waitFor(() => t3.status === 'succeeded');

  console.log('Tool approval decisions:');
  for (const entry of decisionsLog) {
    console.log(`  - ${entry.tool}(${JSON.stringify(entry.args)}) => ${entry.decision}`);
  }
  console.log(`Turn 1: ${t1.message}`);
  console.log(`Turn 2: ${t2.message}`);
  console.log(`Turn 3: ${t3.message}`);
  console.log(`Remaining sections: ${Object.keys(doc.sections).join(', ')}`);
} finally {
  await store.close();
  input.end();
  await served.done;
  rmSync(dir, { recursive: true, force: true });
}
