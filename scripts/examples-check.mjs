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

const approval = execFileSync(process.execPath, [path.join(root, 'examples/mcp-tool-approval.mjs')], { encoding: 'utf8' });
assert.match(approval, /read_doc\(\{\}\) => accept/);
assert.match(approval, /delete_section\(\{"section":"appendix"\}\) => accept/);
assert.match(approval, /delete_section\(\{"section":"intro"\}\) => decline/);
assert.match(approval, /Remaining sections: intro/);
console.log('ok  examples/mcp-tool-approval.mjs');

const swap = execFileSync(process.execPath, [path.join(root, 'examples/provider-swap-eval.mjs')], { encoding: 'utf8' });
assert.match(swap, /persisted 2 turns across swapped providers/);
assert.match(swap, /mock-fast \(fast-v1\)/);
assert.match(swap, /mock-thorough \(thorough-v2\)/);
console.log('ok  examples/provider-swap-eval.mjs');
