/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { buildContentScript } from './contentScriptSource.js';

// `extension/content.ts` is a content script, not a module the tests can import: it
// touches `window`, `document` and `chrome` at the top level and exports
// nothing. It is built with the release esbuild options and run in a
// `node:vm` sandbox instead, so the tests assert on the actual shipped code.
// That matters most for the annotation hints: if the projection below ever
// stops forwarding `consequentialHint`, every downstream consequential-action
// guard silently turns into a no-op, because the side panel would simply never
// see the hint.

const CONTENT_SCRIPT = buildContentScript();

interface SentMessage {
  tools?: unknown[];
  url?: string;
  message?: string;
}

interface FakeToolInit {
  name: string;
  description: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: Record<string, unknown>;
  /** Defaults to the sandbox `window`, i.e. a tool of the frame itself. */
  source?: unknown;
}

/**
 * Fakes a `Tool` as exposed by `ToolSource.tools` / `getTools()`: an interface
 * object whose attributes are getters on the prototype, so it has no own
 * properties, and a missing schema or annotations is null.
 */
class FakeTool {
  readonly #init: FakeToolInit;
  readonly #source: unknown;
  constructor(init: FakeToolInit, source: unknown) {
    this.#init = init;
    this.#source = source;
  }
  get name() { return this.#init.name; }
  get title() { return ''; }
  get description() { return this.#init.description; }
  get inputSchema() { return this.#init.inputSchema ?? null; }
  get outputSchema() { return this.#init.outputSchema ?? null; }
  get annotations() { return this.#init.annotations ?? null; }
  get origin() { return ''; }
  get source() { return this.#source; }
}

interface FakeToolSourceRecord {
  source: unknown;
  fromOrigins: string[];
  signal?: AbortSignal;
  aborted: boolean;
  instance: FakeToolSource;
}

/**
 * Fakes Chromium's `ToolSource` (CL 8840027 + CL 8990758): starts with empty
 * frozen `tools`, delivers initial tools asynchronously via a `change` task,
 * and clears `tools` synchronously + queues `change` when `signal` aborts.
 */
class FakeToolSource extends EventTarget {
  readonly #source: unknown;
  #tools: readonly FakeTool[] = Object.freeze([]);
  #onchange: ((this: FakeToolSource, ev: Event) => unknown) | null = null;
  #aborted = false;

  constructor(
    source: unknown,
    initialTools: readonly FakeTool[],
    signal?: AbortSignal
  ) {
    super();
    this.#source = source;
    this.#aborted = Boolean(signal?.aborted);
    if (!this.#aborted && initialTools.length > 0) {
      setTimeout(() => {
        if (this.#aborted) return;
        this.setTools(initialTools);
      }, 0);
    }
    signal?.addEventListener('abort', () => {
      this.#aborted = true;
      if (this.#tools.length === 0) return;
      this.#tools = Object.freeze([]);
      setTimeout(() => this.dispatchEvent(new Event('change')), 0);
    }, { once: true });
  }

  get source() { return this.#source; }
  get tools() { return this.#tools; }

  get onchange() { return this.#onchange; }
  set onchange(handler: ((this: FakeToolSource, ev: Event) => unknown) | null) {
    if (this.#onchange) {
      this.removeEventListener('change', this.#onchange as EventListener);
    }
    this.#onchange = handler;
    if (handler) {
      this.addEventListener('change', handler as EventListener);
    }
  }

  setTools(nextTools: readonly FakeTool[]) {
    this.#tools = Object.freeze([...nextTools]);
    this.dispatchEvent(new Event('change'));
  }
}

interface LoadOptions {
  /** Set false to test the legacy `document.modelContext.getTools()` fallback. */
  useToolSource?: boolean;
  /** Initial `tools` for newly constructed `ToolSource` instances; defaults to `tools`. */
  initialToolSourceTools?: FakeToolInit[];
  /** Custom `executeTool` handler on `document.modelContext`. */
  executeTool?: (tool: unknown, inputArgs: unknown) => Promise<unknown>;
}

/**
 * Loads the real content script into an isolated sandbox and returns the
 * handles a test needs to drive it: the message listener it registered and the
 * list of messages it sent back to the extension.
 */
function loadContentScript(tools: FakeToolInit[], href: string, options: LoadOptions = {}) {
  const { useToolSource = true, initialToolSourceTools, executeTool } = options;

  const sent: SentMessage[] = [];
  const toolSources: FakeToolSourceRecord[] = [];
  let listener: ((message: unknown, sender: unknown, reply: unknown) => unknown) | undefined;

  const win: Record<string, unknown> = {
    location: { href },
    addEventListener() {},
    removeEventListener() {},
  };
  // The script only announces itself from the top frame, and it decides a tool
  // is same-frame via `tool.source == window`, so the tools must reference the
  // very object the sandbox exposes as `window`.
  win.top = win;
  const toFakeTools = (inits: FakeToolInit[]) =>
    inits.map((init) => new FakeTool(init, 'source' in init ? init.source : win));
  const pageTools = toFakeTools(tools);
  const initialTools = initialToolSourceTools ? toFakeTools(initialToolSourceTools) : pageTools;

  const modelContext: Record<string, unknown> = {
    ontoolchange: undefined,
    getTools: async () => pageTools,
    executeTool: executeTool ?? (async () => 'ok'),
  };

  const sandbox: Record<string, unknown> = {
    window: win,
    console: { debug() {}, log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    AbortController,
    document: {
      forms: [],
      modelContext,
    },
    chrome: {
      runtime: {
        onMessage: {
          addListener(fn: (message: unknown, sender: unknown, reply: unknown) => unknown) {
            listener = fn;
          },
        },
        sendMessage(message: SentMessage) {
          sent.push(message);
          // The real API returns a promise; the script chains `.catch()` on it.
          return Promise.resolve();
        },
      },
    },
  };
  if (useToolSource) {
    sandbox.ToolSource = class extends FakeToolSource {
      constructor(source: unknown, init: { fromOrigins?: string[]; signal?: AbortSignal } = {}) {
        super(source, initialTools, init.signal);
        const record: FakeToolSourceRecord = {
          source,
          fromOrigins: [...(init.fromOrigins ?? [])],
          signal: init.signal,
          aborted: Boolean(init.signal?.aborted),
          instance: this,
        };
        init.signal?.addEventListener('abort', () => {
          record.aborted = true;
        }, { once: true });
        toolSources.push(record);
      }
    };
    win.ToolSource = sandbox.ToolSource;
  }
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(CONTENT_SCRIPT, sandbox, { filename: 'content.js' });

  assert.ok(listener, 'content script should register a chrome.runtime.onMessage listener');
  return { sent, listener: listener!, toolSources, modelContext, toFakeTools, win };
}

/** Waits for the debounced `listTools` call to publish its message. */
async function waitForTools(sent: SentMessage[], minCount = 1): Promise<SentMessage> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const messages = sent.filter((m) => Array.isArray(m.tools));
    if (messages.length >= minCount) return messages[messages.length - 1];
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`content script never sent ${minCount} tools message(s); sent: ${JSON.stringify(sent)}`);
}

test('content script forwards every annotation hint the permission gate relies on', async () => {
  const { sent, listener } = loadContentScript(
    [
      {
        name: 'place_order',
        description: 'Places the order and charges the card.',
        inputSchema: { type: 'object', properties: {} },
        annotations: {
          consequentialHint: true,
          readOnlyHint: false,
          untrustedContentHint: true,
        },
      },
    ],
    'https://shop.example/checkout',
  );

  listener({ action: 'LIST_TOOLS' }, {}, () => {});
  const message = await waitForTools(sent);

  assert.equal(message.url, 'https://shop.example/checkout');
  // Round-tripped through JSON because the sandbox has its own realm, so its
  // objects fail `deepStrictEqual`'s prototype check despite being identical.
  assert.deepEqual(JSON.parse(JSON.stringify(message.tools)), [
    {
      description: 'Places the order and charges the card.',
      inputSchema: { type: 'object', properties: {} },
      readOnlyHint: false,
      untrustedContentHint: true,
      consequentialHint: true,
      name: 'place_order',
      frameId: 0,
    },
  ]);
});

test('content script preserves a false consequentialHint rather than dropping it', async () => {
  const { sent, listener } = loadContentScript(
    [
      {
        name: 'search_products',
        description: 'Searches the catalogue.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { consequentialHint: false, readOnlyHint: true },
      },
    ],
    'https://shop.example/',
  );

  listener({ action: 'LIST_TOOLS' }, {}, () => {});
  const message = await waitForTools(sent);

  const [tool] = message.tools as Array<Record<string, unknown>>;
  assert.equal(tool.consequentialHint, false);
  assert.equal(tool.readOnlyHint, true);
});

test('content script leaves consequentialHint undefined when a page omits annotations', async () => {
  const { sent, listener } = loadContentScript(
    [
      {
        name: 'legacy_tool',
        description: 'A tool from a page that predates annotations.',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    'https://legacy.example/',
  );

  listener({ action: 'LIST_TOOLS' }, {}, () => {});
  const message = await waitForTools(sent);

  const [tool] = message.tools as Array<Record<string, unknown>>;
  // Undefined, not `false`: the side panel must be able to tell "the page said
  // this is safe" apart from "the page said nothing".
  assert.equal(tool.consequentialHint, undefined);
  assert.ok('consequentialHint' in tool);
});

test('content script forwards the output schema', async () => {
  const outputSchema = { type: 'object', properties: { temperature: { type: 'number' } } };
  const { sent, listener } = loadContentScript(
    [
      {
        name: 'get_weather',
        description: 'Gets the weather.',
        inputSchema: { type: 'object', properties: {} },
        outputSchema,
      },
    ],
    'https://weather.example/',
  );

  listener({ action: 'LIST_TOOLS' }, {}, () => {});
  const message = await waitForTools(sent);

  const [tool] = JSON.parse(JSON.stringify(message.tools)) as Array<Record<string, unknown>>;
  assert.deepEqual(tool.outputSchema, outputSchema);
});

test('content script turns null schemas into undefined', async () => {
  const { sent, listener } = loadContentScript(
    [{ name: 'bare', description: 'No schema.' }],
    'https://bare.example/',
  );

  listener({ action: 'LIST_TOOLS' }, {}, () => {});
  const message = await waitForTools(sent);

  const [tool] = message.tools as Array<Record<string, unknown>>;
  assert.equal(tool.inputSchema, undefined);
  assert.equal(tool.outputSchema, undefined);
  assert.equal(tool.frameId, 0);
});

test('content script skips a tool whose source document is gone', async () => {
  const { sent, listener } = loadContentScript(
    [
      { name: 'gone', description: 'Navigated away.', source: null },
      { name: 'here', description: 'Still here.' },
    ],
    'https://shop.example/',
  );

  listener({ action: 'LIST_TOOLS' }, {}, () => {});
  const message = await waitForTools(sent);

  const tools = JSON.parse(JSON.stringify(message.tools)) as Array<Record<string, unknown>>;
  assert.deepEqual(tools.map((tool) => tool.name), ['here']);
});

test('content script observes tool updates via ToolSource and aborts replaced sources', async () => {
  const { sent, listener, toolSources, toFakeTools } = loadContentScript(
    [{ name: 'initial', description: 'Initial tool.' }],
    'https://shop.example/',
  );

  listener({ action: 'LIST_TOOLS', fromOrigins: ['https://shop.example'] }, {}, () => {});
  const first = await waitForTools(sent, 1);
  assert.equal(toolSources.length, 1);
  assert.deepEqual(toolSources[0].fromOrigins, ['https://shop.example']);
  assert.equal(toolSources[0].aborted, false);
  assert.deepEqual(
    (JSON.parse(JSON.stringify(first.tools)) as Array<Record<string, unknown>>).map((t) => t.name),
    ['initial'],
  );

  // Same `fromOrigins` reuses the existing ToolSource instead of recreating it.
  listener({ action: 'LIST_TOOLS', fromOrigins: ['https://shop.example'] }, {}, () => {});
  await waitForTools(sent, 2);
  assert.equal(toolSources.length, 1);
  assert.equal(toolSources[0].aborted, false);

  // A `change` event on the ToolSource publishes the updated tools.
  toolSources[0].instance.setTools(toFakeTools([
    { name: 'initial', description: 'Initial tool.' },
    { name: 'added', description: 'Added later.' },
  ]));
  const updated = await waitForTools(sent, 3);
  assert.deepEqual(
    (JSON.parse(JSON.stringify(updated.tools)) as Array<Record<string, unknown>>).map((t) => t.name),
    ['initial', 'added'],
  );

  // New `fromOrigins` creates a new ToolSource and aborts the previous one
  // without publishing an empty list from the abort's `change` event.
  listener({ action: 'LIST_TOOLS', fromOrigins: ['https://shop.example', 'https://embed.example'] }, {}, () => {});
  const replaced = await waitForTools(sent, 4);
  assert.equal(toolSources.length, 2);
  assert.equal(toolSources[0].aborted, true);
  assert.equal(toolSources[1].aborted, false);
  assert.deepEqual(toolSources[1].fromOrigins, ['https://shop.example', 'https://embed.example']);
  assert.deepEqual(
    (JSON.parse(JSON.stringify(replaced.tools)) as Array<Record<string, unknown>>).map((t) => t.name),
    ['initial'],
  );
});

test('content script falls back to document.modelContext.getTools when ToolSource is unavailable', async () => {
  const { sent, listener, modelContext } = loadContentScript(
    [{ name: 'fallback_tool', description: 'Discovered via getTools().' }],
    'https://legacy.example/',
    { useToolSource: false },
  );

  listener({ action: 'LIST_TOOLS' }, {}, () => {});
  const message = await waitForTools(sent, 1);

  assert.equal(typeof modelContext.ontoolchange, 'function');
  const tools = JSON.parse(JSON.stringify(message.tools)) as Array<Record<string, unknown>>;
  assert.deepEqual(tools.map((tool) => tool.name), ['fallback_tool']);
});

test('content script executes both top-frame and iframe tools from the top frame ToolSource', async () => {
  const executed: Array<{ name: string; source: unknown; inputArgs: unknown }> = [];
  const iframeWindow = {};

  const { sent, listener, win } = loadContentScript(
    [
      { name: 'search', description: 'Top-frame search.' },
      { name: 'search', description: 'Iframe search.', source: iframeWindow },
    ],
    'https://shop.example/',
    {
      executeTool: async (tool, inputArgs) => {
        const t = tool as { name: string; source: unknown };
        executed.push({ name: t.name, source: t.source, inputArgs });
        return t.source === iframeWindow ? 'iframe-result' : 'top-result';
      },
    },
  );

  listener({ action: 'LIST_TOOLS', fromOrigins: ['https://shop.example', 'https://embed.example'] }, {}, () => {});
  const listed = await waitForTools(sent, 1);
  const tools = JSON.parse(JSON.stringify(listed.tools)) as Array<Record<string, unknown>>;
  assert.deepEqual(tools.map((t) => t.frameId), [0, 1]);

  const iframeReply = await new Promise<unknown>((resolve) => {
    listener({ action: 'EXECUTE_TOOL', name: 'search', frameId: 1, inputArgs: { q: 'hi' } }, {}, resolve);
  });
  assert.equal(iframeReply, 'iframe-result');

  const topReply = await new Promise<unknown>((resolve) => {
    listener({ action: 'EXECUTE_TOOL', name: 'search', frameId: 0, inputArgs: { q: 'bye' } }, {}, resolve);
  });
  assert.equal(topReply, 'top-result');

  assert.deepEqual(executed, [
    { name: 'search', source: iframeWindow, inputArgs: { q: 'hi' } },
    { name: 'search', source: win, inputArgs: { q: 'bye' } },
  ]);
});

test('content script EXECUTE_TOOL waits for ToolSource initial snapshot across concurrent calls and source replacement', async () => {
  const executed: Array<{ name: string; inputArgs: unknown }> = [];
  const { listener } = loadContentScript(
    [{ name: 'inspect_cart', description: 'Inspects the cart.' }],
    'https://shop.example/',
    {
      executeTool: async (tool, inputArgs) => {
        executed.push({ name: (tool as { name: string }).name, inputArgs });
        return 'ok';
      },
    },
  );

  // LIST_TOOLS followed immediately by two concurrent EXECUTE_TOOL calls before
  // FakeToolSource's initial `change` task fires.
  listener({ action: 'LIST_TOOLS', fromOrigins: ['https://shop.example'] }, {}, () => {});
  const exec1 = new Promise<unknown>((resolve) => {
    listener({ action: 'EXECUTE_TOOL', name: 'inspect_cart', frameId: 0, inputArgs: { n: 1 } }, {}, resolve);
  });
  const exec2 = new Promise<unknown>((resolve) => {
    listener({ action: 'EXECUTE_TOOL', name: 'inspect_cart', frameId: 0, inputArgs: { n: 2 } }, {}, resolve);
  });

  // Replace the ToolSource with new fromOrigins before the first change fires;
  // both in-flight calls should follow the replacement and succeed.
  listener({ action: 'LIST_TOOLS', fromOrigins: ['https://shop.example', 'https://embed.example'] }, {}, () => {});

  assert.deepEqual(await Promise.all([exec1, exec2]), ['ok', 'ok']);
  assert.deepEqual(executed, [
    { name: 'inspect_cart', inputArgs: { n: 1 } },
    { name: 'inspect_cart', inputArgs: { n: 2 } },
  ]);
});
