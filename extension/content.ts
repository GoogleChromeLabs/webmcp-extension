/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Content scripts cannot be ES modules, so the build bundles this file as a
// classic script (IIFE). The export only makes TypeScript treat it as a module,
// which keeps its top-level names out of the global scope.
export {};

console.debug(`[WebMCP] Content script injected in ${window.location.href}`);

const WEBMCP_DISABLED_MESSAGE =
  'Turn on the "WebMCP for testing" flag in about://flags and restart browser to use tools exposed by this website.';

interface ContentMessage {
  action?: string;
  name?: string;
  inputArgs?: Record<string, unknown>;
  frameId?: number;
  fromOrigins?: string[];
}

/**
 * The reply to `EXECUTE_TOOL` when the tool could not run or threw. Results
 * are strings (or null), so this shape cannot be mistaken for one. Keep in sync
 * with `executeTabTool` in sidepanel/services/extensionBridge.ts.
 */
interface ToolErrorReply {
  toolError: string;
}

chrome.runtime.onMessage.addListener((message: ContentMessage, _sender, reply) => {
  const { action, name, inputArgs, frameId = 0, fromOrigins = [] } = message;
  const modelContext = document.modelContext;
  if (!modelContext) {
    chrome.runtime.sendMessage({ message: WEBMCP_DISABLED_MESSAGE });
    // A tool call still gets an answer, so the model hears why it failed
    // instead of a closed message port.
    if (action === 'EXECUTE_TOOL') reply({ toolError: WEBMCP_DISABLED_MESSAGE } satisfies ToolErrorReply);
    return;
  }
  try {
    if (action === 'LIST_TOOLS') {
      observeTools(modelContext, fromOrigins);
    }
    if (action === 'EXECUTE_TOOL' && name) {
      console.debug(`[WebMCP] Execute tool "${name}" with ${JSON.stringify(inputArgs)} in ${window.location.href}`);
      void (async () => {
        try {
          reply(await executeTool(modelContext, name, inputArgs, frameId));
        } catch (error) {
          // Sent as an object, which a result never is, so the side panel can
          // tell a tool that failed from one that returned a message.
          reply({ toolError: toMessage(error) } satisfies ToolErrorReply);
        }
      })();
      // Keeps the message channel open until `reply` is called.
      return true;
    }
  } catch (error) {
    console.debug('[WebMCP] Content script error:', error);
  }
});

/**
 * Runs a tool from the top frame's `ToolSource` (covering both the top frame
 * and any cross-origin iframes) and returns its result.
 */
async function executeTool(
  modelContext: WebMCP.ModelContext,
  name: string,
  inputArgs: Record<string, unknown> | undefined,
  frameId: number
): Promise<unknown> {
  const targetWindow = frameId === 0 ? window : frameWindows[frameId - 1]?.deref();
  const tools = targetWindow ? await getTools(modelContext) : undefined;
  const tool = tools?.find((t) => t.name === name && getToolSource(t) === targetWindow);
  if (!tool) throw new Error(`Tool "${name}" is not available on this page.`);
  return await modelContext.executeTool(tool, inputArgs);
}

/**
 * Turns anything that can be thrown into a string safe to send over the wire,
 * since a rejection can be a string, null, or an Error/DOMException.
 */
function toMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return String(message ?? error);
}

let activeToolSource: {
  source: ToolSource;
  controller: AbortController;
  originsKey: string;
  ready: Promise<void>;
} | undefined;
let lastFromOrigins: string[] = [];
const frameWindows: Array<WeakRef<Window>> = [];

async function getTools(modelContext: WebMCP.ModelContext): Promise<readonly WebMCP.Tool[] | undefined> {
  if (!('ToolSource' in window)) {
    // TODO: Remove the `getTools()` fallback once `ToolSource` reaches Chrome Stable.
    return await modelContext.getTools({ fromOrigins: lastFromOrigins });
  }
  while (activeToolSource) {
    const current = activeToolSource;
    await current.ready;
    if (activeToolSource === current) return current.source.tools;
  }
  return undefined;
}

function observeTools(modelContext: WebMCP.ModelContext, fromOrigins: string[]): void {
  if (!('ToolSource' in window)) {
    // TODO: Remove the `getTools()` fallback once `ToolSource` reaches Chrome Stable.
    lastFromOrigins = [...fromOrigins];
    modelContext.ontoolchange = () => listTools(modelContext.getTools({ fromOrigins }));
    listTools(modelContext.getTools({ fromOrigins }));
    return;
  }
  const originsKey = fromOrigins.join('\n');
  if (activeToolSource?.originsKey !== originsKey) {
    const controller = new AbortController();
    const source = new ToolSource(window, { fromOrigins, signal: controller.signal });
    source.onchange = () => listTools(source.tools);
    const ready = new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeoutId);
        source.removeEventListener('change', finish);
        controller.signal.removeEventListener('abort', finish);
        resolve();
      };
      const timeoutId = setTimeout(finish, 1000);
      source.addEventListener('change', finish, { once: true });
      controller.signal.addEventListener('abort', finish, { once: true });
    });
    const previous = activeToolSource;
    activeToolSource = { source, controller, originsKey, ready };
    if (previous) {
      // Detach the handler before aborting, since aborting clears `tools` and
      // fires a `change` event.
      previous.source.onchange = null;
      previous.controller.abort();
    }
  }
  listTools(activeToolSource.source.tools);
}

let listToolsTimeout: ReturnType<typeof setTimeout> | undefined;

function listTools(rawTools: readonly WebMCP.Tool[] | Promise<readonly WebMCP.Tool[]>): void {
  clearTimeout(listToolsTimeout);
  listToolsTimeout = setTimeout(async () => {
    const tools = [];
    for (const tool of await rawTools) {
      const source = getToolSource(tool);
      // The document that registered the tool stopped being fully active
      // (e.g. it navigated away) after the tools were read, so it can no
      // longer run.
      if (!source) continue;
      tools.push({
        description: tool.description,
        // A `Tool` reports a missing schema or annotations as null, where a
        // `RegisteredTool` left them undefined. Both are normalized to undefined
        // so the side panel sees the same message on every Chrome version.
        inputSchema: tool.inputSchema ?? undefined,
        outputSchema: tool.outputSchema ?? undefined,
        readOnlyHint: tool.annotations?.readOnlyHint,
        untrustedContentHint: tool.annotations?.untrustedContentHint,
        consequentialHint: tool.annotations?.consequentialHint,
        name: tool.name,
        frameId: getFrameId(source),
      });
    }
    console.debug(`[WebMCP] Got ${tools.length} tools`, tools);
    chrome.runtime.sendMessage({ tools, url: window.location.href });
  }, 100);
}

/**
 * Returns the window of the document that registered the tool, or null when
 * that document is no longer fully active.
 */
// TODO: Remove the `window` fallback when Chrome 160 reaches Stable (January 5, 2027).
function getToolSource(tool: WebMCP.Tool): Window | null {
  return tool.source ?? tool.window ?? null;
}

/**
 * Returns a stable id for `targetWindow` (0 for the top frame, 1+ for child
 * frames) so the side panel can disambiguate same-name tools across frames.
 */
function getFrameId(targetWindow: Window): number {
  if (targetWindow === window) return 0;
  const index = frameWindows.findIndex((ref) => ref.deref() === targetWindow);
  return index !== -1 ? index + 1 : frameWindows.push(new WeakRef(targetWindow));
}

type ToolEvent = Event & { toolName?: string };

// TODO: Remove when window.ontoolactivated and window.ontoolcancel are removed in Chrome Stable.
function addToolEventListener(type: 'toolactivated' | 'toolcancel', listener: (event: ToolEvent) => void): void {
  const target: EventTarget =
    document.modelContext && `on${type}` in document.modelContext ? document.modelContext : window;
  target.addEventListener(type, listener);
}

addToolEventListener('toolactivated', ({ toolName }) => {
  console.debug(`[WebMCP] Tool "${toolName}" started execution.`);
});

addToolEventListener('toolcancel', ({ toolName }) => {
  console.debug(`[WebMCP] Tool "${toolName}" execution is cancelled.`);
});

chrome.runtime.sendMessage({ type: 'contentScriptReady' }).catch(() => {});
