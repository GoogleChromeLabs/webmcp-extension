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
  const { action, name, inputArgs, fromOrigins = [] } = message;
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
          reply(await executeTool(modelContext, name, inputArgs));
        } catch (error) {
          // Sent as an object, which a result never is, so the side panel can
          // tell a tool that failed from one that returned a message.
          reply({ toolError: toMessage(error) } satisfies ToolErrorReply);
        }
      })();
      // Keeps the message channel open until `reply` is called.
      return true;
    }
    if (action === 'GET_CROSS_DOCUMENT_SCRIPT_TOOL_RESULT') {
      console.debug(`[WebMCP] Get cross document script tool result in ${window.location.href}`);
      reply(document.querySelector('script[type="application/ld+json"]')?.textContent);
    }
  } catch (error) {
    console.debug('[WebMCP] Content script error:', error);
  }
});

/**
 * Runs a tool of this frame and returns its result.
 *
 * A declarative form tool can post into a named iframe (`<form target>`). Its
 * result is then the JSON-LD the iframe loads, not the return value, so the
 * iframe's load is awaited and the result read from there.
 */
async function executeTool(
  modelContext: WebMCP.ModelContext,
  name: string,
  inputArgs: Record<string, unknown> | undefined
): Promise<unknown> {
  // The tool name comes from the page, so it is compared as a value rather
  // than interpolated into a selector; there is then nothing to escape.
  const formTarget = [...document.forms].find((form) => form.getAttribute('toolname') === name)?.target;
  // May be missing, e.g. for target="_blank"; the result then lives in a new
  // tab and the side panel retrieves it from there.
  const targetFrame = formTarget
    ? (document.getElementsByName(formTarget)[0] as HTMLIFrameElement | undefined)
    : undefined;
  // Listen before running the tool, so a fast load is not missed.
  const targetLoaded =
    targetFrame && new Promise((resolve) => targetFrame.addEventListener('load', resolve, { once: true }));

  const tool = await findFrameTool(modelContext, name);
  if (!tool) throw new Error(`Tool "${name}" is not available on this page.`);

  let result: unknown = await modelContext.executeTool(tool, inputArgs);

  if (result === null && targetFrame) {
    console.debug(`[WebMCP] Waiting for form target ${formTarget} to load`);
    await targetLoaded;
    console.debug('[WebMCP] Get cross document script tool result');
    result = targetFrame.contentWindow?.document.querySelector('script[type="application/ld+json"]')?.textContent;
  }
  return result;
}

/**
 * Turns anything that can be thrown into a string safe to send over the wire:
 * a rejection can be a string, null, or a DOMException from touching a
 * cross-origin `contentWindow`.
 */
function toMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return String(message ?? error);
}

let activeToolSource: { source: ToolSource; controller: AbortController; originsKey: string } | undefined;

function getOrCreateToolSource(fromOrigins: string[] = []): ToolSource {
  const originsKey = fromOrigins.join('\n');
  if (activeToolSource?.originsKey === originsKey) {
    return activeToolSource.source;
  }
  const controller = new AbortController();
  const source = new ToolSource(window, { fromOrigins, signal: controller.signal });
  if (activeToolSource) {
    // Detach the handler before aborting, since aborting clears `tools` and
    // fires a `change` event.
    activeToolSource.source.onchange = null;
    activeToolSource.controller.abort();
  }
  activeToolSource = { source, controller, originsKey };
  return source;
}

async function findFrameTool(modelContext: WebMCP.ModelContext, name: string): Promise<WebMCP.Tool | undefined> {
  const find = (tools: readonly WebMCP.Tool[]) =>
    tools.find((t) => t.name === name && getToolSource(t) === window);
  if (!('ToolSource' in window)) {
    // TODO: Remove the `getTools()` fallback once `ToolSource` reaches Chrome Stable.
    return find(await modelContext.getTools());
  }
  if (activeToolSource) {
    return find(activeToolSource.source.tools);
  }
  const source = getOrCreateToolSource();
  // A newly constructed `ToolSource` starts empty until the browser delivers
  // the frame's tools via a `change` event.
  await new Promise<void>((resolve) => {
    const onChange = () => {
      clearTimeout(timeoutId);
      resolve();
    };
    const timeoutId = setTimeout(() => {
      source.removeEventListener('change', onChange);
      resolve();
    }, 1000);
    source.addEventListener('change', onChange, { once: true });
  });
  return find(source.tools);
}

function observeTools(modelContext: WebMCP.ModelContext, fromOrigins: string[]): void {
  if ('ToolSource' in window) {
    const source = getOrCreateToolSource(fromOrigins);
    source.onchange = () => listTools(source.tools);
    listTools(source.tools);
    return;
  }
  // TODO: Remove the `getTools()` fallback once `ToolSource` reaches Chrome Stable.
  modelContext.ontoolchange = () => listTools(modelContext.getTools({ fromOrigins }));
  listTools(modelContext.getTools({ fromOrigins }));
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
      const frameId = source === window ? 0 : await getFrameId(source);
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
        frameId,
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
 * Asks a child frame for its extension frame id, which the side panel needs
 * to run the frame's tools. The copy of this script in that frame answers with
 * the id Chrome gave it (see the `GET_FRAME_ID` listener below).
 */
async function getFrameId(targetWindow: Window): Promise<number | null> {
  const frameId = new Promise<number | null>((resolve) => {
    const listener = ({ source, data }: MessageEvent) => {
      // `data` is attacker-controlled: any frame can post anything, including
      // null or a bare string, so never dereference it unguarded.
      if (source === targetWindow && data?.action === 'GET_FRAME_ID_RESPONSE'
        && Number.isInteger(data.frameId) && data.frameId >= 0) {
        window.removeEventListener('message', listener);
        clearTimeout(timeoutId);
        resolve(data.frameId);
      }
    };
    window.addEventListener('message', listener);
    const timeoutId = setTimeout(() => {
      window.removeEventListener('message', listener);
      resolve(null);
    }, 2000);
  });
  targetWindow.postMessage({ action: 'GET_FRAME_ID' }, '*');
  return frameId;
}

// Answers a parent frame's `getFrameId`. This script runs in every frame (the
// manifest sets `all_frames`, and the service worker injects it into tabs that
// were open before install), so every frame can answer for itself.
window.addEventListener('message', async ({ data, source, origin }) => {
  // Any frame can post anything here, so `data` may not be an object, and
  // `source` is null when the sending context has already gone away.
  if (data?.action !== 'GET_FRAME_ID' || !source) return;
  // @ts-expect-error: getFrameId exists at runtime but is currently not
  // included in all browsers and is missing from types.
  if (chrome.runtime.getFrameId) {
    // @ts-expect-error: getFrameId is missing in types, see above.
    const frameId = chrome.runtime.getFrameId(source);
    if (Number.isInteger(frameId) && frameId >= 0) {
      (source as Window).postMessage({ action: 'GET_FRAME_ID_RESPONSE', frameId }, origin);
      return;
    }
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const frameId = await chrome.runtime.sendMessage({ action: 'GET_FRAME_ID' });
    if (Number.isInteger(frameId) && frameId >= 0) {
      (source as Window).postMessage({ action: 'GET_FRAME_ID_RESPONSE', frameId }, origin);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  console.debug('[WebMCP] failed to get frameId after 10 attempts');
});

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

if (window === window.top) {
  chrome.runtime.sendMessage({ type: 'contentScriptReady' }).catch(() => {});
}
