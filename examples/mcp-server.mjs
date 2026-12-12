#!/usr/bin/env node
// Self-contained, zero-API-key example:
//   Expose host document operations as MCP tools via ./server/mcp.
//
// Run self-test demo:   node examples/mcp-server.mjs
// Run as stdio server:  node examples/mcp-server.mjs --stdio
import { PassThrough } from 'node:stream';
import { serveMcp } from '@lyra-forge/leyline/server/mcp';

const doc = { title: 'Architecture Notes', notes: ['Initial draft'] };

const tools = [
  {
    name: 'read_doc',
    description: 'Return the current document title and notes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'append_note',
    description: 'Append a note to the document.',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: { text: { type: 'string' } },
    },
  },
];

async function call(name, args) {
  if (name === 'read_doc') return doc;
  if (name === 'append_note') {
    doc.notes.push(String(args.text));
    return { count: doc.notes.length, notes: doc.notes };
  }
  throw new Error(`Unknown tool: ${name}`);
}

if (process.argv.includes('--stdio')) {
  const served = serveMcp({ tools, call });
  await served.done;
  process.exit(0);
}

// In-memory demo: exercise initialize -> tools/list -> tools/call with zero external deps.
const input = new PassThrough();
const output = new PassThrough();
const replies = [];
let buf = '';
output.on('data', chunk => {
  buf += chunk.toString('utf8');
  for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) replies.push(JSON.parse(line));
  }
});

const served = serveMcp({ tools, call, input, output });
const send = msg => input.write(`${JSON.stringify(msg)}\n`);

send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'example', version: '1.0' } } });
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'append_note', arguments: { text: 'Verified via MCP' } } });
send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_doc', arguments: {} } });
input.end();

await served.done;

const listed = replies.find(r => r.id === 2).result.tools.map(t => t.name);
const finalDoc = replies.find(r => r.id === 4).result.structuredContent;
console.log(`MCP tools exposed: ${listed.join(', ')}`);
console.log(`Document after tool call: ${JSON.stringify(finalDoc)}`);
