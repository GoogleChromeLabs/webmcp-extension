/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Augments the global scope with `ToolSource` until `webmcp-types` declares it.
// See https://chromium-review.googlesource.com/c/chromium/src/+/8840027

interface GetToolsOptions {
  fromOrigins?: string[];
  signal?: AbortSignal;
}

interface ToolSourceEventMap {
  change: Event;
}

interface ToolSource extends EventTarget {
  readonly source: Window;
  readonly tools: readonly WebMCP.Tool[];
  onchange: ((this: ToolSource, ev: Event) => unknown) | null;

  addEventListener<K extends keyof ToolSourceEventMap>(
    type: K,
    listener: (this: ToolSource, ev: ToolSourceEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ): void;
  removeEventListener<K extends keyof ToolSourceEventMap>(
    type: K,
    listener: (this: ToolSource, ev: ToolSourceEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions
  ): void;
}

declare var ToolSource: {
  prototype: ToolSource;
  new (source: Window, options?: GetToolsOptions): ToolSource;
};
