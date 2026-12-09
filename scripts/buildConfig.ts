/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import esbuild, { type BuildOptions } from 'esbuild';
import type { DotEnv } from '../server/security.ts';

/**
 * How the extension is built. Shared by `scripts/build.ts`,
 * `scripts/package.ts`, and the Chrome smoke test harness, so packaged and
 * smoke-tested extensions are built identically to `npm run build`.
 *
 * Output layout (`outDir`):
 *
 *   manifest.json, icons/     copied from extension/
 *   background.js             service worker (ES module)
 *   content.js                content script (classic script)
 *   sidepanel/index.html      copied from extension/sidepanel/
 *   sidepanel/index.js, .css  side panel bundle
 */

export interface ContentScriptBuildConfig {
  /** Project root. */
  rootDir: string;
  /** Directory the bundle is written into. */
  outDir: string;
}

export interface ExtensionBuildConfig extends ContentScriptBuildConfig {
  /** Value injected as `process.env.WEBMCP_AUTH_TOKEN`. */
  authToken: string;
  /** Value injected as `process.env.WEBMCP_SERVER_URL`. */
  serverUrl: string;
  /**
   * The `npm run dev` reload server. When set, `extension/devReload.ts` is
   * added to the service worker with this as `process.env.WEBMCP_RELOAD_URL`,
   * and `extension/sidepanel/devBuildErrors.ts` to the side panel.
   */
  reloadUrl?: string;
}

/**
 * Trims surrounding whitespace, strips trailing slashes, and validates that a
 * server base URL uses an explicit `http:` or `https:` protocol so `/api/...`
 * paths join cleanly and misconfigured builds fail early.
 */
export function normalizeServerUrl(url: string): string {
  const normalized = url.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Invalid WEBMCP_SERVER_URL "${url}": expected a valid http:// or https:// URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid WEBMCP_SERVER_URL "${url}": protocol must be http: or https:`);
  }
  return normalized;
}

/**
 * Resolves the companion server base URL for an extension build.
 *
 * Reads `WEBMCP_SERVER_URL` from `processEnv` (winning over `.env`) when set,
 * falling back to `http://localhost:${PORT || '3000'}`, with trailing slashes
 * stripped.
 */
export function resolveServerUrl(
  env: DotEnv,
  processEnv: NodeJS.ProcessEnv = process.env
): string {
  const read = (name: string): string | null => {
    for (const raw of [processEnv[name], env[name]]) {
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
    }
    return null;
  };

  const configured = read('WEBMCP_SERVER_URL');
  if (configured) {
    return normalizeServerUrl(configured);
  }

  const port = read('PORT') || '3000';
  return `http://localhost:${port}`;
}

/**
 * The esbuild options for the content script. Content scripts cannot be ES
 * modules, so it is bundled as a classic script (IIFE).
 */
export function createContentScriptBuildOptions({ rootDir, outDir }: ContentScriptBuildConfig): BuildOptions {
  return {
    entryPoints: [path.join(rootDir, 'extension/content.ts')],
    bundle: true,
    format: 'iife',
    outfile: path.join(outDir, 'content.js'),
  };
}

/**
 * The esbuild options for every bundle of the extension.
 */
export function createBuildOptions({ rootDir, outDir, authToken, serverUrl, reloadUrl }: ExtensionBuildConfig): BuildOptions[] {
  const normalizedServerUrl = normalizeServerUrl(serverUrl);
  return [
    {
      entryPoints: [path.join(rootDir, 'extension/sidepanel/index.tsx')],
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      loader: { '.woff2': 'file' },
      outfile: path.join(outDir, 'sidepanel/index.js'),
      define: {
        'process.env.WEBMCP_AUTH_TOKEN': JSON.stringify(authToken),
        'process.env.WEBMCP_SERVER_URL': JSON.stringify(normalizedServerUrl),
      },
      ...(reloadUrl && { inject: [path.join(rootDir, 'extension/sidepanel/devBuildErrors.ts')] }),
    },
    {
      entryPoints: [path.join(rootDir, 'extension/background.ts')],
      bundle: true,
      format: 'esm',
      outfile: path.join(outDir, 'background.js'),
      ...(reloadUrl && {
        inject: [path.join(rootDir, 'extension/devReload.ts')],
        define: { 'process.env.WEBMCP_RELOAD_URL': JSON.stringify(reloadUrl) },
      }),
    },
    createContentScriptBuildOptions({ rootDir, outDir }),
  ];
}

/**
 * The files esbuild does not produce, as `[source, destination]` pairs. They
 * are copied as they are.
 */
export function staticFiles(rootDir: string, outDir: string): Array<[string, string]> {
  const extensionDir = path.join(rootDir, 'extension');
  return [
    [path.join(extensionDir, 'manifest.json'), path.join(outDir, 'manifest.json')],
    [path.join(extensionDir, 'icons'), path.join(outDir, 'icons')],
    [path.join(extensionDir, 'sidepanel/index.html'), path.join(outDir, 'sidepanel/index.html')],
  ];
}

/**
 * Copies the files esbuild does not produce into `outDir`.
 */
export function copyStaticFiles(rootDir: string, outDir: string): void {
  for (const [source, destination] of staticFiles(rootDir, outDir)) {
    fs.cpSync(source, destination, { recursive: true });
  }
}

/**
 * Performs a clean one-shot extension build into `outDir`.
 */
export async function buildExtension({
  rootDir,
  outDir,
  authToken,
  serverUrl,
}: Omit<ExtensionBuildConfig, 'reloadUrl'>): Promise<void> {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  copyStaticFiles(rootDir, outDir);
  const buildOptions = createBuildOptions({ rootDir, outDir, authToken, serverUrl });
  await Promise.all(buildOptions.map((options) => esbuild.build(options)));
}
