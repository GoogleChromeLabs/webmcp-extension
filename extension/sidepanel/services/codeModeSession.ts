/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chromeTabSource,
  CodeMode,
  formatResult,
  SandboxedFrameExecutor,
  toolDefinitions,
  WebMcpUnsupportedError,
  type CodeModeOptions,
  type Executor,
  type InvokeOutcome,
  type ToolCallRequest,
  type ToolInfo,
  type ToolSource,
} from '@swissspidy/webmcp-codemode';
import { getSpotlighting } from './chatBridge.js';
import { getChrome } from './extensionBridge.js';
import {
  applyToolPermissionDecision,
  isGrantEligible,
  needsToolPermission,
  originOfUrl,
  type ToolPermissionDecision,
  type ToolPermissionQuery,
} from './toolPermissions.js';
import { applySpotlighting, applyTokenLimit, checkOutputSchema } from './toolResults.js';
import {
  type ActivityEntry,
  type PendingToolPermission,
  type ToolDeclaration,
} from '../types/index.js';

/** Tool names exposed to the model when WebMCP code mode is enabled. */
export const CODE_MODE_API_TOOL = 'webmcp_api';
export const CODE_MODE_EXECUTE_TOOL = 'webmcp_execute';

/** Wall-clock budget for a single sandboxed code mode script, in milliseconds. */
export const CODE_MODE_TIMEOUT_MS = 60_000;

/** A `ToolSource` that can be torn down when a tab's chat resets or closes. */
export interface DisposableToolSource extends ToolSource {
  dispose?: () => void;
}

/**
 * Callbacks linking a tab's long-lived `CodeMode` session to the chat turn
 * currently in flight on that tab. Replaced at the start of each turn and
 * cleared when the turn ends, so a session carries `knownPages()` across turns
 * without retaining stale signals or callbacks.
 */
export interface CodeModeTurnHooks {
  tabId: number;
  signal: AbortSignal;
  /** The origin of the tab when this turn started; `browser.goto()` is restricted to it. */
  turnOrigin: string;
  onDevice: boolean;
  getSensitiveActionAlerts: () => boolean;
  logActivity: (name: string) => ActivityEntry;
  completeActivity: (entry: ActivityEntry) => void;
  askPermission: (
    signal: AbortSignal,
    prompt: Omit<PendingToolPermission, 'allow' | 'allowAlways' | 'deny'> & { canAllowAlways: boolean }
  ) => Promise<ToolPermissionDecision>;
  onToolAttempted: () => void;
}

/**
 * Runtime dependencies for creating a code mode session. Overridden in unit
 * tests to run against `QuickJSExecutor` and a fake `ToolSource` without a
 * Chrome extension runtime or sandbox iframe.
 */
export interface CodeModeRuntimeDeps {
  createSource: (tabId: number) => DisposableToolSource;
  getExecutor: () => Executor;
  codeModeOptions?: Partial<CodeModeOptions>;
}

const ABORTED = Symbol('aborted');

let sharedExecutor: Executor | null = null;
let testRuntimeDeps: Partial<CodeModeRuntimeDeps> | null = null;

function getDefaultExecutor(): Executor {
  if (!sharedExecutor) {
    const chromeApi = getChrome();
    if (!chromeApi?.runtime?.getURL) {
      throw new Error('Code mode requires the Chrome extension runtime.');
    }
    sharedExecutor = new SandboxedFrameExecutor({
      src: chromeApi.runtime.getURL('sandbox.html'),
      timeoutMs: CODE_MODE_TIMEOUT_MS,
    });
  }
  return sharedExecutor;
}

function getRuntimeDeps(): CodeModeRuntimeDeps {
  return {
    createSource: testRuntimeDeps?.createSource ?? ((tabId) => chromeTabSource(tabId)),
    getExecutor: testRuntimeDeps?.getExecutor ?? getDefaultExecutor,
    codeModeOptions: testRuntimeDeps?.codeModeOptions,
  };
}

/**
 * Replaces the source and executor factories for unit tests, and clears any
 * active sessions. Pass `null` to restore the default Chrome extension runtime.
 */
export function setCodeModeRuntimeDepsForTest(deps: Partial<CodeModeRuntimeDeps> | null): void {
  disposeAllCodeModeSessions();
  sharedExecutor = null;
  testRuntimeDeps = deps;
}

/**
 * Converts `@swissspidy/webmcp-codemode`'s `webmcp_api` and `webmcp_execute`
 * definitions (with the page's current TypeScript API embedded) into the
 * `ToolDeclaration` shape used by both chat backends.
 */
export function buildCodeModeToolDecls(declarations: string): ToolDeclaration[] {
  return toolDefinitions(declarations).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as unknown as Record<string, unknown>,
  }));
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve(ABORTED);
  }
  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      resolve(ABORTED);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Wraps a `ToolSource` so every real invocation inside a code mode script
 * reports activity to the side panel, counts toward attempted tool calls,
 * records untrusted-content taint, and enforces the tool's `outputSchema`.
 */
function wrapSourceForSession(source: DisposableToolSource, session: TabCodeModeSession): ToolSource {
  return {
    start: source.start ? () => source.start!() : undefined,
    url: () => source.url(),
    list: () => source.list(),
    get: (name) => source.get(name),
    onChange: (listener) => source.onChange(listener),
    waitForTool: (name, timeoutMs, signal) => source.waitForTool(name, timeoutMs, signal),
    settle: (quietMs, timeoutMs) => source.settle(quietMs, timeoutMs),
    navigate: (url, timeoutMs) => source.navigate(url, timeoutMs),
    back: (timeoutMs) => source.back(timeoutMs),
    reload: (timeoutMs) => source.reload(timeoutMs),
    async invoke(tool: ToolInfo, input: Record<string, unknown>, timeoutMs: number): Promise<InvokeOutcome> {
      const turn = session.activeTurn;
      const entry = session.takeApprovedActivity(tool.name) ?? turn?.logActivity(tool.name);
      let counted = false;
      try {
        const outcome = await source.invoke(tool, input, timeoutMs);
        // Stale calls were refused before running on the page and will be
        // retried against the current registration.
        const refusedAsStale = outcome.status === 'error' && outcome.stale === true;
        if (!refusedAsStale) {
          counted = true;
          turn?.onToolAttempted();
          if (tool.annotations?.untrustedContent === true) {
            session.markUntrusted();
          }
        }
        if (
          tool.outputSchema &&
          (outcome.status === 'completed' || (outcome.status === 'navigated' && outcome.output !== undefined))
        ) {
          const violation = checkOutputSchema(outcome.output, {
            name: tool.name,
            outputSchema: tool.outputSchema,
          });
          if (violation) {
            return { status: 'error', error: violation };
          }
        }
        return outcome;
      } catch (error) {
        if (!counted) {
          turn?.onToolAttempted();
          if (tool.annotations?.untrustedContent === true) {
            session.markUntrusted();
          }
        }
        throw error;
      } finally {
        if (entry && turn) turn.completeActivity(entry);
      }
    },
  };
}

/**
 * Per-tab code mode controller bridging `CodeMode` to the side panel's
 * permission prompts, activity log, navigation boundary, and spotlighting.
 */
export class TabCodeModeSession {
  readonly source: DisposableToolSource;
  codeMode!: CodeMode;
  activeTurn: CodeModeTurnHooks | null = null;
  private approvalQueue: Promise<unknown> = Promise.resolve();
  private approvedActivities = new Map<string, ActivityEntry[]>();
  private taintedByUntrusted = false;
  private disposed = false;

  constructor(source: DisposableToolSource) {
    this.source = source;
  }

  /**
   * Serializes permission prompts so concurrent tool calls (e.g. `Promise.all`
   * inside one script) ask the user one at a time instead of overwriting the
   * tab's single permission card. Re-checks `needsToolPermission` inside the
   * queue so a session grant from the first call applies to the second.
   */
  handleToolCall(request: ToolCallRequest): Promise<boolean | string> {
    const decision = this.approvalQueue.then(() => this.approveToolCall(request));
    this.approvalQueue = decision.catch(() => {});
    return decision;
  }

  private async approveToolCall(request: ToolCallRequest): Promise<boolean | string> {
    const turn = this.activeTurn;
    if (this.disposed || !turn || turn.signal.aborted || request.signal.aborted) {
      return 'The turn was stopped.';
    }

    const callOrigin = originOfUrl(request.url);
    const query: ToolPermissionQuery = {
      sensitiveActionAlerts: turn.getSensitiveActionAlerts(),
      origin: callOrigin,
      toolName: request.tool.name,
      tabId: turn.tabId,
      readOnlyHint: request.tool.annotations?.readOnly,
      consequentialHint: request.tool.annotations?.consequential,
      // ChromeTabSource only drives main-frame tools.
      toolFrameId: 0,
    };

    if (!needsToolPermission(query)) {
      return true;
    }

    const entry = turn.logActivity(request.tool.name);
    const combinedSignal = AbortSignal.any([turn.signal, request.signal]);
    const decision = await turn.askPermission(combinedSignal, {
      toolName: request.tool.name,
      toolDescription: request.tool.description || undefined,
      origin: callOrigin || undefined,
      consequential: request.tool.annotations?.consequential === true,
      canAllowAlways: isGrantEligible(query),
    });

    if (this.disposed || combinedSignal.aborted) {
      turn.completeActivity(entry);
      return 'The turn was stopped.';
    }
    if (originOfUrl(this.source.url()) !== callOrigin) {
      turn.completeActivity(entry);
      return 'Page origin changed before tool execution was approved.';
    }
    if (!applyToolPermissionDecision(decision, query)) {
      turn.completeActivity(entry);
      return 'User denied permission to execute this tool.';
    }

    const list = this.approvedActivities.get(request.tool.name) ?? [];
    list.push(entry);
    this.approvedActivities.set(request.tool.name, list);
    return true;
  }

  takeApprovedActivity(toolName: string): ActivityEntry | undefined {
    const list = this.approvedActivities.get(toolName);
    if (!list || list.length === 0) return undefined;
    const entry = list.shift();
    if (list.length === 0) this.approvedActivities.delete(toolName);
    return entry;
  }

  flushApprovedActivities(turn: CodeModeTurnHooks): void {
    for (const entries of this.approvedActivities.values()) {
      for (const entry of entries) turn.completeActivity(entry);
    }
    this.approvedActivities.clear();
  }

  /**
   * Restricts `browser.goto()` to the origin the tab was on when the user sent
   * the prompt, so a script cannot navigate the user's tab to another site.
   */
  handleCanNavigate(url: URL): boolean {
    const turn = this.activeTurn;
    if (this.disposed || !turn || turn.signal.aborted || !turn.turnOrigin) return false;
    return url.origin === turn.turnOrigin;
  }

  resetUntrustedTaint(): void {
    this.taintedByUntrusted = false;
  }

  markUntrusted(): void {
    this.taintedByUntrusted = true;
  }

  wasTaintedByUntrusted(): boolean {
    return this.taintedByUntrusted;
  }

  clearActiveTurn(hooks: CodeModeTurnHooks): void {
    if (this.activeTurn === hooks) {
      this.flushApprovedActivities(hooks);
      this.activeTurn = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.activeTurn) {
      this.flushApprovedActivities(this.activeTurn);
      this.activeTurn = null;
    }
    this.source.dispose?.();
  }
}

const sessions = new Map<number, TabCodeModeSession>();

/**
 * Returns the tab's code mode session (creating and attaching it on first use)
 * and binds `hooks` for the active turn. Returns `null` when the tab does not
 * expose `document.modelContext` (WebMCP disabled) or the turn was aborted.
 */
export async function prepareCodeModeForTurn(
  tabId: number,
  hooks: CodeModeTurnHooks
): Promise<TabCodeModeSession | null> {
  if (hooks.signal.aborted) return null;

  let session = sessions.get(tabId);
  if (!session) {
    const { createSource, getExecutor, codeModeOptions } = getRuntimeDeps();
    const source = createSource(tabId);
    const created = new TabCodeModeSession(source);
    created.activeTurn = hooks;
    try {
      const wrappedSource = wrapSourceForSession(source, created);
      const codeMode = await raceWithAbort(
        CodeMode.create(wrappedSource, {
          executor: getExecutor(),
          onToolCall: (request) => created.handleToolCall(request),
          canNavigate: (url) => created.handleCanNavigate(url),
          ...codeModeOptions,
        }),
        hooks.signal
      );
      if (codeMode === ABORTED || hooks.signal.aborted) {
        created.dispose();
        return null;
      }
      created.codeMode = codeMode;
    } catch (error) {
      created.dispose();
      if (error instanceof WebMcpUnsupportedError) {
        return null;
      }
      throw error;
    }
    // Replace any session that appeared while this one was attaching.
    sessions.get(tabId)?.dispose();
    sessions.set(tabId, created);
    session = created;
  } else {
    session.activeTurn = hooks;
    const settled = await raceWithAbort(session.codeMode.registry.settle(), hooks.signal);
    if (settled === ABORTED || hooks.signal.aborted) {
      session.clearActiveTurn(hooks);
      return null;
    }
  }

  // Anchor same-origin navigation checks to the tab's live URL at turn start.
  const liveOrigin = originOfUrl(session.codeMode.registry.url());
  if (liveOrigin) {
    hooks.turnOrigin = liveOrigin;
  }

  return session;
}

/** Releases the turn's callbacks from `tabId`'s code mode session without tearing it down. */
export function clearCodeModeTurnHooks(tabId: number, hooks: CodeModeTurnHooks): void {
  sessions.get(tabId)?.clearActiveTurn(hooks);
}

/**
 * Returns the `[webmcp_api, webmcp_execute]` tool declarations for the current
 * tab, or `[]` when the tab has no WebMCP tools and no known pages on the
 * current origin (for example `chrome://newtab` or a page without WebMCP).
 */
export function getCodeModeToolDecls(session: TabCodeModeSession | null): ToolDeclaration[] {
  if (!session) return [];
  const { codeMode } = session;
  if (codeMode.registry.list().length > 0) {
    return buildCodeModeToolDecls(codeMode.declarations());
  }
  const currentOrigin = originOfUrl(codeMode.registry.url());
  const hasKnownPageOnOrigin =
    Boolean(currentOrigin) &&
    codeMode.knownPages().some((page) => originOfUrl(page.url) === currentOrigin);
  return hasKnownPageOnOrigin ? buildCodeModeToolDecls(codeMode.declarations()) : [];
}

/**
 * Executes one model tool call in code mode (`webmcp_api` or `webmcp_execute`).
 * Returns `null` when the turn was stopped before the call finished.
 */
export async function executeCodeModeToolCall(
  session: TabCodeModeSession | null,
  call: { name: string; args: Record<string, unknown> },
  hooks: CodeModeTurnHooks
): Promise<{ result?: unknown; error?: string } | null> {
  if (hooks.signal.aborted) return null;

  if (!session) {
    return { error: 'Code mode is not available on this page.' };
  }

  if (call.name === CODE_MODE_API_TOOL) {
    const entry = hooks.logActivity('inspect_page_tools');
    try {
      const settled = await raceWithAbort(session.codeMode.registry.settle(), hooks.signal);
      if (settled === ABORTED || hooks.signal.aborted) return null;
      return { result: session.codeMode.declarations() };
    } finally {
      hooks.completeActivity(entry);
    }
  }

  if (call.name === CODE_MODE_EXECUTE_TOOL) {
    const code = call.args?.code;
    if (typeof code !== 'string') {
      return { error: '`code` must be a string.' };
    }

    const entry = hooks.logActivity('run_code');
    session.resetUntrustedTaint();
    try {
      const result = await raceWithAbort(session.codeMode.execute(code), hooks.signal);
      if (result === ABORTED || hooks.signal.aborted) {
        // Tear down the tab's session so an abandoned script cannot hold up
        // CodeMode's internal queue or keep running page calls on the next turn.
        disposeCodeModeSession(hooks.tabId);
        return null;
      }

      const formatted = formatResult(result, {
        declarations: session.codeMode.declarations({ compact: true }),
      });
      const limited = applyTokenLimit(formatted);
      const processed = session.wasTaintedByUntrusted()
        ? applySpotlighting(
            limited,
            { name: CODE_MODE_EXECUTE_TOOL, untrustedContentHint: true },
            getSpotlighting(hooks.onDevice)
          )
        : limited;

      return result.ok
        ? { result: processed }
        : { error: typeof processed === 'string' ? processed : String(processed) };
    } finally {
      session.flushApprovedActivities(hooks);
      hooks.completeActivity(entry);
    }
  }

  return {
    error: `Tool "${call.name}" is not available. In code mode, use ${CODE_MODE_EXECUTE_TOOL} to call page tools or ${CODE_MODE_API_TOOL} to inspect available tools.`,
  };
}

/** Disposes and forgets the code mode session for `tabId`, if one exists. */
export function disposeCodeModeSession(tabId: number): void {
  const session = sessions.get(tabId);
  if (!session) return;
  sessions.delete(tabId);
  session.dispose();
}

/** Disposes every active code mode session (for example when the side panel closes). */
export function disposeAllCodeModeSessions(): void {
  for (const tabId of [...sessions.keys()]) {
    disposeCodeModeSession(tabId);
  }
}
