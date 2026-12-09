/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { ensureAuthToken, loadDotEnv } from '../server/security.ts';
import { buildExtension, resolveServerUrl } from './buildConfig.ts';

const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_DIRECTORY_HEADER_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP_VERSION_NEEDED = 20;
const ZIP_VERSION_MADE_BY = (3 << 8) | ZIP_VERSION_NEEDED;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_COMPRESSION_DEFLATE = 8;
const UNIX_REGULAR_FILE_ATTRS = (0o100644 << 16) >>> 0;
const MAX_ZIP32_ENTRIES = 0xffff;
const MAX_ZIP32_UINT32 = 0xffffffff;

export interface ZipEntryInput {
  /** Forward-slash relative path inside the zip archive. */
  name: string;
  /** Raw uncompressed file bytes. */
  data: Buffer;
  /** Last-modified timestamp encoded into MS-DOS date/time fields. */
  mtime?: Date;
}

export interface PackageArgs {
  /** Destination path for the generated `.zip` archive. */
  outPath: string;
}

export interface PackageExtensionOptions {
  /** Project root containing `extension/`. */
  rootDir: string;
  /** Directory where the unpacked extension is built before zipping. */
  outDir: string;
  /** Destination path for the generated `.zip` archive. */
  outPath: string;
  /** Value injected as `process.env.WEBMCP_AUTH_TOKEN`. */
  authToken: string;
  /** Value injected as `process.env.WEBMCP_SERVER_URL`. */
  serverUrl: string;
}

/**
 * Parses CLI arguments for `scripts/package.ts`.
 *
 * Defaults to `<rootDir>/dist-zip/webmcp-extension.zip`, overridable via
 * `--out <path>` or `--out=<path>`.
 */
export function parsePackageArgs(
  argv: readonly string[],
  rootDir: string,
  cwd: string = process.cwd()
): PackageArgs {
  let outPath = path.join(rootDir, 'dist-zip', 'webmcp-extension.zip');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') {
      const value = argv[i + 1]?.trim();
      if (!value) {
        throw new Error('Missing value for --out');
      }
      outPath = path.resolve(cwd, value);
      i++;
    } else if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length).trim();
      if (!value) {
        throw new Error('Missing value for --out');
      }
      outPath = path.resolve(cwd, value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { outPath };
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  return {
    dosTime: (hours << 11) | (minutes << 5) | seconds,
    dosDate: ((year - 1980) << 9) | (month << 5) | day,
  };
}

/**
 * Recursively collects regular files under `sourceDir` with forward-slash
 * relative paths sorted deterministically by code-unit order.
 */
export function collectZipEntries(sourceDir: string): ZipEntryInput[] {
  const entries: ZipEntryInput[] = [];

  function walk(currentDir: string): void {
    for (const dirent of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, dirent.name);
      if (dirent.isDirectory()) {
        walk(fullPath);
      } else if (dirent.isFile()) {
        const relativePath = path.relative(sourceDir, fullPath).split(path.sep).join('/');
        entries.push({
          name: relativePath,
          data: fs.readFileSync(fullPath),
          mtime: fs.statSync(fullPath).mtime,
        });
      }
    }
  }

  walk(sourceDir);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return entries;
}

/**
 * Builds a standard ZIP archive buffer using Node's built-in `node:zlib`
 * (`zlib.crc32` and `zlib.deflateRawSync`) with zero external dependencies.
 */
export function createZipBuffer(entries: readonly ZipEntryInput[]): Buffer {
  if (entries.length > MAX_ZIP32_ENTRIES) {
    throw new Error(`ZIP archive cannot exceed ${MAX_ZIP32_ENTRIES} entries`);
  }

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const segments = entry.name.split('/');
    if (
      !entry.name ||
      entry.name.includes('\\') ||
      segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      throw new Error(`Invalid zip entry path: "${entry.name}"`);
    }

    const nameBuf = Buffer.from(entry.name, 'utf8');
    if (nameBuf.length > 0xffff) {
      throw new Error(`Zip entry path exceeds maximum length: "${entry.name}"`);
    }

    const compressed = zlib.deflateRawSync(entry.data);
    if (entry.data.length > MAX_ZIP32_UINT32 || compressed.length > MAX_ZIP32_UINT32) {
      throw new Error(`Zip entry exceeds ZIP32 size limit: "${entry.name}"`);
    }

    const crc = zlib.crc32(entry.data) >>> 0;
    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? new Date(Date.UTC(1980, 0, 1)));

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIGNATURE, 0);
    localHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 4);
    localHeader.writeUInt16LE(ZIP_FLAG_UTF8, 6);
    localHeader.writeUInt16LE(ZIP_COMPRESSION_DEFLATE, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIRECTORY_HEADER_SIGNATURE, 0);
    centralHeader.writeUInt16LE(ZIP_VERSION_MADE_BY, 4);
    centralHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 6);
    centralHeader.writeUInt16LE(ZIP_FLAG_UTF8, 8);
    centralHeader.writeUInt16LE(ZIP_COMPRESSION_DEFLATE, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(UNIX_REGULAR_FILE_ATTRS, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
    if (offset > MAX_ZIP32_UINT32) {
      throw new Error('ZIP archive exceeds ZIP32 offset limit');
    }
  }

  const centralDirectorySize = centralParts.reduce((sum, part) => sum + part.length, 0);
  if (centralDirectorySize > MAX_ZIP32_UINT32) {
    throw new Error('ZIP central directory exceeds ZIP32 size limit');
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectorySize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * Packs all files in `sourceDir` into a zip archive written to `outPath`.
 */
export function zipDirectory(sourceDir: string, outPath: string): Buffer {
  const entries = collectZipEntries(sourceDir);
  const archive = createZipBuffer(entries);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, archive);
  return archive;
}

/**
 * Builds the unpacked extension into `outDir` and writes the packaged zip
 * archive to `outPath`.
 */
export async function packageExtension({
  rootDir,
  outDir,
  outPath,
  authToken,
  serverUrl,
}: PackageExtensionOptions): Promise<Buffer> {
  await buildExtension({ rootDir, outDir, authToken, serverUrl });
  return zipDirectory(outDir, outPath);
}

function isDirectEntry(argv1: string | undefined, metaUrl: string): boolean {
  if (!argv1 || path.basename(argv1) !== 'package.ts') return false;
  const resolvedArgv = path.resolve(argv1);
  const resolvedSelf = fileURLToPath(metaUrl);
  return process.platform === 'win32'
    ? resolvedArgv.toLowerCase() === resolvedSelf.toLowerCase()
    : resolvedArgv === resolvedSelf;
}

if (isDirectEntry(process.argv[1], import.meta.url)) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(scriptDir, '..');
  const envPath = path.join(rootDir, '.env');
  const { outPath } = parsePackageArgs(process.argv.slice(2), rootDir);

  const env = loadDotEnv(envPath);
  const authToken = ensureAuthToken(env, envPath);
  const serverUrl = resolveServerUrl(env);
  const distDir = path.join(rootDir, 'dist');

  await packageExtension({ rootDir, outDir: distDir, outPath, authToken, serverUrl });
  console.log(`📦 Packaged extension to ${outPath} (server: ${serverUrl}).`);
}
