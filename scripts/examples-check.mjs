// Smoke test for runnable examples/ scripts (zero API keys, zero network).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const sse = execFileSync(process.execPath, [path.join(root, 'examples/conversation-sse.mjs')], { encoding: 'utf8' });
assert.match(sse, /Conversation "doc-1" completed turn /);
assert.match(sse, /2 concise edits applied\./);
console.log('ok  examples/conversation-sse.mjs');

const mcp = execFileSync(process.execPath, [path.join(root, 'examples/mcp-server.mjs')], { encoding: 'utf8' });
assert.match(mcp, /MCP tools exposed: read_doc, append_note/);
assert.match(mcp, /Verified via MCP/);
console.log('ok  examples/mcp-server.mjs');
