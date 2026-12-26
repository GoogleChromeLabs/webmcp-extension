/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

const TOKEN = 'chat-context-test-token';
const BOUND_MESSAGE =
  'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.';

interface ClaudeRequest {
  system: Array<{ text: string }>;
  tools?: unknown[];
  thinking?: { block_binding?: { prefix_mismatch_behavior?: string } };
  messages: Array<{ role: string; content: Array<{ type: string; text?: string; signature?: string }> }>;
}

/**
 * Stands in for the Anthropic API. Like the real one, it signs its thinking
 * for the system prompt and tools of the request, and answers 400 when that
 * thinking comes back with others, unless told to drop it.
 */
async function startFakeClaude() {
  const requests: Array<{ body: ClaudeRequest; beta: string; status: number }> = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as ClaudeRequest;
    const signature = createHash('sha256').update(JSON.stringify([body.system, body.tools])).digest('hex');
    const stale = body.messages
      .flatMap(({ content }) => content)
      .some((block) => block.type === 'thinking' && block.signature !== signature);
    const drops = body.thinking?.block_binding?.prefix_mismatch_behavior === 'drop_block';
    const status = stale && !drops ? 400 : 200;
    requests.push({ body, beta: String(req.headers['anthropic-beta'] ?? ''), status });
    if (status === 400) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: BOUND_MESSAGE } }));
      return;
    }
    const events = [
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'fake', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, requests, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

/** Moves the server's clock a day ahead when it gets SIGUSR2. */
const CLOCK = `data:text/javascript,${encodeURIComponent(`
  const Real = Date; let offset = 0;
  globalThis.Date = class extends Real {
    constructor(...args) { if (args.length) super(...args); else super(Real.now() + offset); }
    static now() { return Real.now() + offset; }
  };
  process.on('SIGUSR2', () => { offset += 86400000; console.log('next day'); });
`)}`;

async function freePort(): Promise<number> {
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

test('a chat goes on after midnight and after its tools change', { timeout: 20_000 }, async (t) => {
  const claude = await startFakeClaude();
  t.after(() => claude.server.close());
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', CLOCK, path.resolve(process.cwd(), 'server/server.ts')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      MODEL: 'anthropic:claude-sonnet-5-6',
      ANTHROPIC_API_KEY: 'fake',
      ANTHROPIC_BASE_URL: claude.url,
      WEBMCP_AUTH_TOKEN: TOKEN,
      ALLOWED_EXTENSION_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let output = '';
  const printed = async (text: string) => {
    while (!output.includes(text)) {
      assert.equal(child.exitCode, null, output);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  await printed('listening');

  const tool = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } });
  const send = async (message: string, toolName: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WebMCP-Auth': TOKEN, Origin: 'chrome-extension://test' },
      body: JSON.stringify({ chatId: 'chat', message, tools: [tool(toolName)] }),
    });
    const last = JSON.parse((await res.text()).trim().split('\n').at(-1)!);
    assert.equal(last.error, undefined, output);
    assert.equal(last.text, 'ok');
  };
  const lastUserText = () => claude.requests.at(-1)!.body.messages.at(-1)!.content.map(({ text }) => text).join('');
  const statuses = () => claude.requests.map(({ status }) => status);

  await send('one', 'tool_a');
  child.kill('SIGUSR2');
  await printed('next day');

  // Midnight: the system prompt stays, the new date comes with the message, once.
  await send('two', 'tool_a');
  assert.deepEqual(statuses(), [200, 200]);
  assert.deepEqual(claude.requests[1].body.system, claude.requests[0].body.system);
  assert.match(lastUserText(), /^two\n\n\(Today's date is now: \w+, \w+ \d+, \d{4}\)$/);
  await send('three', 'tool_a');
  assert.equal(lastUserText(), 'three');

  // Another page: rejected once, then answered without the old thinking.
  await send('four', 'tool_b');
  assert.deepEqual(statuses(), [200, 200, 200, 400, 200]);
  assert.match(claude.requests.at(-1)!.beta, /thinking-binding-controls-2026-08-01/);

  // The chat remembers, so the next turn is not rejected first.
  await send('five', 'tool_b');
  assert.deepEqual(statuses(), [200, 200, 200, 400, 200, 200]);
});
