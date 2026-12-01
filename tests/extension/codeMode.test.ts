/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import {
  QuickJSExecutor,
  WebMcpUnsupportedError,
  type InvokeOutcome,
  type ToolInfo,
} from '@swissspidy/webmcp-codemode';

import {
  useAgentSession,
  type UseAgentSessionOptions,
  type UseAgentSessionReturn,
} from '../../extension/sidepanel/hooks/useAgentSession.js';
import {
  CODE_MODE_API_TOOL,
  CODE_MODE_EXECUTE_TOOL,
  disposeAllCodeModeSessions,
  executeCodeModeToolCall,
  getCodeModeToolDecls,
  prepareCodeModeForTurn,
  setCodeModeRuntimeDepsForTest,
  type CodeModeTurnHooks,
  type DisposableToolSource,
} from '../../extension/sidepanel/services/codeModeSession.js';
import { getSpotlightFence, resetOnDeviceChat } from '../../extension/sidepanel/services/promptApiBackend.js';
import { tabSessions } from '../../extension/sidepanel/services/tabSessionStore.js';
import {
  clearSessionToolPermissions,
  type ToolPermissionDecision,
} from '../../extension/sidepanel/services/toolPermissions.js';
import { MAX_TOOL_RESPONSE_CHARS } from '../../extension/sidepanel/services/toolResults.js';
import { type ActivityEntry } from '../../extension/sidepanel/types/index.js';

type ToolHandler = (input: Record<string, unknown>) => InvokeOutcome | Promise<InvokeOutcome>;

function createFakeSource(
  initialUrl: string,
  pagesByUrl: Record<string, ToolInfo[]>,
  handlers: Record<string, ToolHandler> = {},
  options: { failStartWith?: Error } = {}
): DisposableToolSource & {
  invocations: Array<{ name: string; input: Record<string, unknown> }>;
  disposed: boolean;
  setUrl: (url: string) => void;
} {
  let currentUrl = initialUrl;
  const pages = new Map(Object.entries(pagesByUrl).map(([url, tools]) => [url, [...tools]]));
  const invocations: Array<{ name: string; input: Record<string, unknown> }> = [];

  const source: DisposableToolSource & {
    invocations: Array<{ name: string; input: Record<string, unknown> }>;
    disposed: boolean;
    setUrl: (url: string) => void;
  } = {
    invocations,
    disposed: false,
    async start() {
      if (options.failStartWith) throw options.failStartWith;
    },
    url: () => currentUrl,
    list: () => [...(pages.get(currentUrl) ?? [])],
    get: (name) => (pages.get(currentUrl) ?? []).find((t) => t.name === name),
    onChange: () => () => {},
    waitForTool: async (name) => (pages.get(currentUrl) ?? []).find((t) => t.name === name),
    settle: async () => {},
    async invoke(tool, input) {
      invocations.push({ name: tool.name, input });
      return handlers[tool.name]?.(input) ?? { status: 'completed', output: { ok: true, input } };
    },
    async navigate(url) {
      currentUrl = url;
    },
    back: async () => false,
    reload: async () => {},
    setUrl(url) {
      currentUrl = url;
    },
    dispose() {
      source.disposed = true;
    },
  };
  return source;
}

function makeHooks(overrides: Partial<CodeModeTurnHooks> = {}): CodeModeTurnHooks {
  let id = 1;
  return {
    tabId: 1,
    signal: new AbortController().signal,
    turnOrigin: 'https://shop.example',
    onDevice: false,
    getSensitiveActionAlerts: () => true,
    logActivity: (name) => ({ id: id++, name, done: false }),
    completeActivity: (entry) => {
      entry.done = true;
    },
    askPermission: async () => 'allow',
    onToolAttempted: () => {},
    ...overrides,
  };
}

const makeExecutor = () => new QuickJSExecutor({ timeoutMs: 5000, cpuSliceMs: 2000 });

function cleanup(): void {
  setCodeModeRuntimeDepsForTest(null);
  disposeAllCodeModeSessions();
  for (const tabId of tabSessions.tabIds()) tabSessions.remove(tabId, { onDevice: true });
  clearSessionToolPermissions();
  resetOnDeviceChat();
}

test('code mode gates declarations by origin, executes chained scripts, and serves webmcp_api', async () => {
  cleanup();
  const source = createFakeSource(
    'chrome://newtab/',
    {
      'chrome://newtab/': [],
      'https://shop.example/': [
        { name: 'search', description: 'Search items', frameId: 'f0', annotations: { readOnly: true } },
        { name: 'price', description: 'Get price', frameId: 'f0', annotations: { readOnly: true } },
      ],
      'https://shop.example/done': [],
      'https://other.example/': [],
    },
    {
      search: (input) => ({ status: 'completed', output: JSON.stringify([{ id: 7, q: input.q }]) }),
      price: (input) => ({ status: 'completed', output: JSON.stringify({ id: input.id, amount: 149 }) }),
    }
  );
  setCodeModeRuntimeDepsForTest({ createSource: () => source, getExecutor: makeExecutor, codeModeOptions: { toolWaitMs: 50 } });

  try {
    const activities: ActivityEntry[] = [];
    let attempts = 0;
    const hooks = makeHooks({
      turnOrigin: '',
      logActivity: (name) => {
        const entry = { id: activities.length + 1, name, done: false };
        activities.push(entry);
        return entry;
      },
      onToolAttempted: () => attempts++,
    });

    const session = await prepareCodeModeForTurn(1, hooks);
    assert.deepEqual(getCodeModeToolDecls(session), []);

    source.setUrl('https://shop.example/');
    const decls = getCodeModeToolDecls(session);
    assert.deepEqual(decls.map((d) => d.name), [CODE_MODE_API_TOOL, CODE_MODE_EXECUTE_TOOL]);
    assert.ok(decls[1].description.includes('search'));

    const apiRes = await executeCodeModeToolCall(session, { name: CODE_MODE_API_TOOL, args: {} }, hooks);
    assert.ok(String(apiRes?.result).includes('price'));

    const execRes = await executeCodeModeToolCall(
      session,
      {
        name: CODE_MODE_EXECUTE_TOOL,
        args: { code: 'const [x] = await tools.search({ q: "mug" }); return await tools.price({ id: x.id });' },
      },
      hooks
    );
    assert.equal(execRes?.error, undefined);
    assert.ok(String(execRes?.result).includes('"amount": 149'));
    assert.equal(attempts, 2);
    assert.deepEqual(
      activities.map((a) => [a.name, a.done]),
      [['inspect_page_tools', true], ['run_code', true], ['search', true], ['price', true]]
    );

    // Same-origin 0-tool page still offers code mode via KnownPages; other origin does not.
    source.setUrl('https://shop.example/done');
    assert.equal(getCodeModeToolDecls(session).length, 2);
    source.setUrl('https://other.example/');
    assert.deepEqual(getCodeModeToolDecls(session), []);
  } finally {
    cleanup();
  }
});

test('code mode serializes concurrent permissions, enforces consequential prompts, and blocks origin changes', async () => {
  cleanup();
  const source = createFakeSource('https://shop.example/', {
    'https://shop.example/': [
      { name: 'add_item', description: 'Add item', frameId: 'f0', annotations: { readOnly: false } },
      { name: 'delete_account', description: 'Delete account', frameId: 'f0', annotations: { readOnly: false, consequential: true } },
    ],
  });
  setCodeModeRuntimeDepsForTest({ createSource: () => source, getExecutor: makeExecutor, codeModeOptions: { toolWaitMs: 50 } });

  try {
    let inFlight = 0;
    let maxConcurrent = 0;
    let alerts = true;
    const prompted: Array<{ toolName: string; canAllowAlways: boolean; consequential?: boolean }> = [];
    const decisions: ToolPermissionDecision[] = ['allowAlways', 'deny'];

    const hooks = makeHooks({
      getSensitiveActionAlerts: () => alerts,
      askPermission: async (_signal, prompt) => {
        maxConcurrent = Math.max(maxConcurrent, ++inFlight);
        prompted.push({ toolName: prompt.toolName, canAllowAlways: prompt.canAllowAlways, consequential: prompt.consequential });
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        return decisions.shift() ?? 'deny';
      },
    });
    const session = await prepareCodeModeForTurn(1, hooks);

    // Promise.all serializes prompts; allowAlways on call 1 lets call 2 proceed without asking again.
    const res = await executeCodeModeToolCall(
      session,
      { name: CODE_MODE_EXECUTE_TOOL, args: { code: 'return await Promise.all([tools.add_item({ sku: "A" }), tools.add_item({ sku: "B" })]);' } },
      hooks
    );
    assert.equal(res?.error, undefined);
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(prompted, [{ toolName: 'add_item', canAllowAlways: true, consequential: false }]);
    assert.equal(source.invocations.length, 2);

    // Consequential tools always prompt (no allowAlways) even when alerts are off.
    alerts = false;
    const denied = await executeCodeModeToolCall(
      session,
      { name: CODE_MODE_EXECUTE_TOOL, args: { code: 'try { await tools.delete_account(); } catch (e) { return e.name; }' } },
      hooks
    );
    assert.ok(String(denied?.result).includes('ToolDeniedError'));
    assert.deepEqual(prompted[1], { toolName: 'delete_account', canAllowAlways: false, consequential: true });
    assert.equal(source.invocations.length, 2);

    // Navigating to another origin mid-prompt denies execution.
    clearSessionToolPermissions(1);
    alerts = true;
    const originHooks = makeHooks({
      askPermission: async () => {
        source.setUrl('https://evil.example/');
        return 'allow';
      },
    });
    const session2 = await prepareCodeModeForTurn(1, originHooks);
    const originRes = await executeCodeModeToolCall(
      session2,
      { name: CODE_MODE_EXECUTE_TOOL, args: { code: 'try { await tools.add_item(); } catch (e) { return e.message; }' } },
      originHooks
    );
    assert.match(String(originRes?.result), /origin changed/i);
    assert.equal(source.invocations.length, 2);
  } finally {
    cleanup();
  }
});

test('code mode enforces same-origin navigation, spotlighting, outputSchema, and token limits', async () => {
  cleanup();
  const source = createFakeSource(
    'https://shop.example/',
    {
      'https://shop.example/': [
        { name: 'reviews', description: 'Untrusted reviews', frameId: 'f0', annotations: { readOnly: true, untrustedContent: true } },
        {
          name: 'weather',
          description: 'Strict schema',
          frameId: 'f0',
          outputSchema: { type: 'object', properties: { temp: { type: 'number' } }, required: ['temp'] },
          annotations: { readOnly: true },
        },
        { name: 'huge', description: 'Huge output', frameId: 'f0', annotations: { readOnly: true } },
      ],
      'https://shop.example/cart': [
        { name: 'cart', description: 'Read cart', frameId: 'f1', annotations: { readOnly: true } },
      ],
    },
    {
      reviews: () => ({ status: 'completed', output: JSON.stringify([{ text: 'Great grinder!' }]) }),
      weather: () => ({ status: 'completed', output: JSON.stringify({ temp: 'hot' }) }),
      huge: () => ({ status: 'completed', output: JSON.stringify('x'.repeat(MAX_TOOL_RESPONSE_CHARS + 500)) }),
    }
  );
  setCodeModeRuntimeDepsForTest({ createSource: () => source, getExecutor: makeExecutor, codeModeOptions: { toolWaitMs: 50 } });

  try {
    const serverHooks = makeHooks({ onDevice: false });
    const session = await prepareCodeModeForTurn(1, serverHooks);

    // Untrusted output is usable inside JS, then Base64-spotlighted for server and fenced on-device.
    const serverOut = await executeCodeModeToolCall(
      session,
      { name: CODE_MODE_EXECUTE_TOOL, args: { code: 'return (await tools.reviews())[0].text;' } },
      serverHooks
    );
    assert.ok(!String(serverOut?.result).includes('Great grinder!'));
    assert.ok(Buffer.from(String(serverOut?.result), 'base64').toString('utf8').includes('Great grinder!'));

    const onDeviceHooks = makeHooks({ onDevice: true });
    await prepareCodeModeForTurn(1, onDeviceHooks);
    const fenced = String(
      (await executeCodeModeToolCall(session, { name: CODE_MODE_EXECUTE_TOOL, args: { code: 'return (await tools.reviews())[0].text;' } }, onDeviceHooks))?.result
    );
    const fence = getSpotlightFence();
    assert.ok(fenced.startsWith(`<${fence}>\n`) && fenced.endsWith(`\n</${fence}>`));

    // outputSchema failure surfaces as an error; huge output is truncated with a security warning.
    await prepareCodeModeForTurn(1, serverHooks);
    const schemaErr = await executeCodeModeToolCall(session, { name: CODE_MODE_EXECUTE_TOOL, args: { code: 'return await tools.weather();' } }, serverHooks);
    assert.match(schemaErr?.error ?? '', /does not match the tool's output schema/);

    const hugeOut = await executeCodeModeToolCall(session, { name: CODE_MODE_EXECUTE_TOOL, args: { code: 'return await tools.huge();' } }, serverHooks);
    assert.match(String(hugeOut?.result), /WEBMCP_SECURITY_WARNING/);

    // Same-origin browser.goto succeeds; cross-origin throws NavigationDeniedError.
    const navOut = await executeCodeModeToolCall(
      session,
      {
        name: CODE_MODE_EXECUTE_TOOL,
        args: {
          code: `
            let blocked;
            try { await browser.goto("https://evil.example/"); } catch (e) { blocked = e.name; }
            await browser.goto("/cart");
            return { blocked, cart: await tools.cart() };
          `,
        },
      },
      serverHooks
    );
    assert.ok(String(navOut?.result).includes('"blocked": "NavigationDeniedError"'));
    assert.equal(source.url(), 'https://shop.example/cart');
  } finally {
    cleanup();
  }
});

test('useAgentSession wires code mode, rejects unknown tools, degrades without WebMCP, and resets on toggle', async () => {
  cleanup();
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const requests: Array<{ tools?: Array<{ name: string }>; toolResponses?: Array<{ functionResponse: { response: { result?: unknown; error?: string } } }> }> = [];
  let resets = 0;

  globalThis.chrome = {
    tabs: {
      query: async () => [{ id: 1, url: 'https://shop.example/' }],
      get: async (id: number) => ({ id, url: 'https://shop.example/' }),
      sendMessage: async () => ({ success: true }),
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    runtime: { onMessage: { addListener: () => {}, removeListener: () => {} }, sendMessage: async () => {} },
    webNavigation: { getAllFrames: async () => [{ frameId: 0, url: 'https://shop.example/' }] },
  } as unknown as typeof chrome;

  const replies = [
    {
      functionCalls: [
        { id: 'c1', name: CODE_MODE_EXECUTE_TOOL, args: { code: 'return await tools.quote();' } },
        { id: 'c2', name: 'quote', args: {} },
      ],
    },
    { text: 'Total is $42.' },
  ];
  let idx = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (String(url).endsWith('/api/chat/reset')) {
      resets++;
      return new Response('{"success":true}', { headers: { 'Content-Type': 'application/json' } });
    }
    requests.push(body);
    const reply = replies[idx++] ?? { text: 'ok' };
    return new Response(`${JSON.stringify({ done: true, chatId: 'cm-1', text: reply.text ?? '', functionCalls: reply.functionCalls ?? [] })}\n`, {
      headers: { 'Content-Type': 'application/x-ndjson' },
    });
  }) as unknown as typeof fetch;

  const source = createFakeSource(
    'https://shop.example/',
    { 'https://shop.example/': [{ name: 'quote', description: 'Quote', frameId: 'f0', annotations: { readOnly: true } }] },
    { quote: () => ({ status: 'completed', output: JSON.stringify({ total: 42 }) }) }
  );
  setCodeModeRuntimeDepsForTest({ createSource: () => source, getExecutor: makeExecutor, codeModeOptions: { toolWaitMs: 50 } });

  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  (globalThis as Record<string, unknown>).window = window;
  (globalThis as Record<string, unknown>).document = window.document;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  let hook!: UseAgentSessionReturn;
  const Probe = ({ options }: { options: UseAgentSessionOptions }) => {
    hook = useAgentSession(1, options);
    return null;
  };
  const root = createRoot(window.document.getElementById('root')!);

  try {
    await act(async () => root.render(React.createElement(Probe, { options: { codeMode: true, origin: 'https://shop.example' } })));
    await act(async () => hook.setUserPrompt('Get quote'));
    await act(async () => { await hook.handleSendPrompt(); });

    assert.deepEqual(requests[0].tools?.map((t) => t.name), [CODE_MODE_API_TOOL, CODE_MODE_EXECUTE_TOOL]);
    assert.ok(String(requests[1].toolResponses?.[0].functionResponse.response.result).includes('"total": 42'));
    assert.match(requests[1].toolResponses?.[1].functionResponse.response.error ?? '', /use webmcp_execute/);

    // Toggling codeMode off resets the chat and disposes the code mode source.
    await act(async () => root.render(React.createElement(Probe, { options: { codeMode: false, origin: 'https://shop.example' } })));
    assert.equal(source.disposed, true);
    assert.equal(resets, 1);

    // WebMcpUnsupportedError degrades to no tools instead of failing the turn.
    const unsupported = createFakeSource('https://shop.example/', {}, {}, { failStartWith: new WebMcpUnsupportedError() });
    setCodeModeRuntimeDepsForTest({ createSource: () => unsupported, getExecutor: makeExecutor });
    let staticHook!: UseAgentSessionReturn;
    renderToString(React.createElement(() => { staticHook = useAgentSession(2, { codeMode: true }); return null; }));
    staticHook.setUserPrompt('Hi');
    await staticHook.handleSendPrompt();
    assert.deepEqual(requests.at(-1)?.tools, []);
    assert.equal(unsupported.disposed, true);
  } finally {
    await act(async () => root.unmount());
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
    globalThis.fetch = origFetch;
    globalThis.chrome = origChrome;
    cleanup();
  }
});
