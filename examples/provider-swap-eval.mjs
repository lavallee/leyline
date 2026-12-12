#!/usr/bin/env node
// Self-contained, zero-API-key example:
//   Swap mock providers implementing the Leyline provider contract across the same
//   ConversationStore and compare provenance, latency/tokens, and replies on one history.
//
// Run: node examples/provider-swap-eval.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConversationStore, readConversation } from '@lyra-forge/leyline/server/conversations';
import { assertProvider } from '@lyra-forge/leyline/server/providers';

function createMockProvider({ name, model, respond }) {
  const seenKeys = new Set();
  const provider = {
    name,
    capabilities: {
      activity: true,
      textStream: true,
      sessions: true,
      cancel: true,
      shell: false,
      structuredOutput: false,
      asks: false,
      steer: false,
      resume: false,
    },
    async run({ key, input, onEvent, onText }) {
      const memory = seenKeys.has(key) ? 'kept' : 'new';
      seenKeys.add(key);
      const { reply, reasoning, usage } = respond(String(input));
      if (reasoning) {
        onEvent?.({ id: `${name}-reason`, kind: 'reasoning', title: `${name} analysis`, text: reasoning, status: 'done' });
      }
      for (const piece of reply.match(/.{1,24}/g) ?? [reply]) {
        onText?.(piece, { segment: 0 });
      }
      return {
        message: reply,
        provenance: { provider: name, model, memory },
        usage,
      };
    },
    cancel() {},
    reset(key) { seenKeys.delete(key); },
    async close() { seenKeys.clear(); },
  };
  assertProvider(provider);
  return provider;
}

const providers = {
  fast: createMockProvider({
    name: 'mock-fast',
    model: 'fast-v1',
    respond: input => ({
      reply: `[fast] Concise rewrite for "${input}": Cut filler words and lead with the verdict.`,
      usage: { inputTokens: 38, outputTokens: 16 },
    }),
  }),
  thorough: createMockProvider({
    name: 'mock-thorough',
    model: 'thorough-v2',
    respond: input => ({
      reasoning: 'Checked structure, active voice, and concrete metrics.',
      reply: `[thorough] Structured rewrite for "${input}": (1) State the conclusion first; (2) quantify impact; (3) tighten transitions.`,
      usage: { inputTokens: 38, outputTokens: 31 },
    }),
  }),
};

const dir = mkdtempSync(path.join(tmpdir(), 'leyline-provider-swap-'));
const docKey = 'eval-doc-1';
let activeProvider = 'fast';

const store = createConversationStore({
  dir,
  maxLanes: 1,
  async run(_turn, lane, signal, tools) {
    const chosen = providers[tools.payload?.provider ?? activeProvider];
    const result = await chosen.run({
      key: lane.id,
      input: tools.payload.prompt,
      signal,
      onEvent: tools.activity,
      onText: tools.text,
    });
    return { message: result.message, provenance: result.provenance, usage: result.usage };
  },
});

async function waitForSettled(turn, timeoutMs = 5000) {
  const start = Date.now();
  while (!['succeeded', 'failed', 'stopped'].includes(turn.status)) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for turn');
    await new Promise(r => setTimeout(r, 10));
  }
}

try {
  const prompt = 'Tighten the executive summary';

  // Run 1 with mock-fast
  activeProvider = 'fast';
  const t1 = await store.send(docKey, { user: prompt, payload: { prompt, provider: activeProvider } });
  await waitForSettled(t1);

  // Swap provider to mock-thorough on the exact same conversation store & key
  activeProvider = 'thorough';
  const t2 = await store.send(docKey, { user: prompt, payload: { prompt, provider: activeProvider } });
  await waitForSettled(t2);

  await store.close();

  // Read back from disk to prove both providers' turns and provenance persisted together.
  const persisted = await readConversation(dir, docKey);
  console.log(`Conversation "${persisted.key}" persisted ${persisted.turns.length} turns across swapped providers:`);
  for (const turn of persisted.turns) {
    console.log(
      `  - ${turn.provenance.provider} (${turn.provenance.model}) ` +
      `[in=${turn.usage.inputTokens}, out=${turn.usage.outputTokens}] => ${turn.message}`,
    );
  }
} finally {
  await store.close();
  await Promise.all(Object.values(providers).map(p => p.close()));
  rmSync(dir, { recursive: true, force: true });
}
