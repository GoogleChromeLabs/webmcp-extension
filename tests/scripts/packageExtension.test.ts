/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createBuildOptions, normalizeServerUrl, resolveServerUrl } from '../../scripts/buildConfig.ts';
import { createZipBuffer, packageExtension, parsePackageArgs, zipDirectory } from '../../scripts/package.ts';

interface ParsedZipEntry {
  name: string;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Buffer;
}

/**
 * Minimal ZIP reader using only `node:zlib` to independently verify local file
 * headers, central directory records, end-of-central-directory metadata, CRC32
 * checksums, and raw DEFLATE decompression.
 */
function readZipArchive(archive: Buffer): ParsedZipEntry[] {
  assert.ok(archive.length >= 22, 'archive must be at least 22 bytes for EOCD');
  const eocdOffset = archive.length - 22;
  assert.equal(archive.readUInt32LE(eocdOffset), 0x06054b50, 'EOCD signature mismatch');

  const entryCount = archive.readUInt16LE(eocdOffset + 8);
  const totalEntryCount = archive.readUInt16LE(eocdOffset + 10);
  assert.equal(entryCount, totalEntryCount, 'disk entry count must equal total entry count');

  const centralDirectorySize = archive.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = archive.readUInt32LE(eocdOffset + 16);
  assert.equal(
    centralDirectoryOffset + centralDirectorySize,
    eocdOffset,
    'central directory must end immediately before EOCD'
  );

  const entries: ParsedZipEntry[] = [];
  let cdCursor = centralDirectoryOffset;

  for (let i = 0; i < entryCount; i++) {
    assert.equal(archive.readUInt32LE(cdCursor), 0x02014b50, `central header ${i} signature mismatch`);
    const flags = archive.readUInt16LE(cdCursor + 8);
    assert.equal(flags & 0x0800, 0x0800, 'UTF-8 filename flag must be set');

    const compressionMethod = archive.readUInt16LE(cdCursor + 10);
    const crc32 = archive.readUInt32LE(cdCursor + 16);
    const compressedSize = archive.readUInt32LE(cdCursor + 20);
    const uncompressedSize = archive.readUInt32LE(cdCursor + 24);
    const nameLen = archive.readUInt16LE(cdCursor + 28);
    const extraLen = archive.readUInt16LE(cdCursor + 30);
    const commentLen = archive.readUInt16LE(cdCursor + 32);
    const localHeaderOffset = archive.readUInt32LE(cdCursor + 42);
    const name = archive.subarray(cdCursor + 46, cdCursor + 46 + nameLen).toString('utf8');

    // Verify matching local file header.
    assert.equal(archive.readUInt32LE(localHeaderOffset), 0x04034b50, `local header for ${name} signature mismatch`);
    assert.equal(archive.readUInt16LE(localHeaderOffset + 8), compressionMethod);
    assert.equal(archive.readUInt32LE(localHeaderOffset + 14), crc32);
    assert.equal(archive.readUInt32LE(localHeaderOffset + 18), compressedSize);
    assert.equal(archive.readUInt32LE(localHeaderOffset + 22), uncompressedSize);
    const localNameLen = archive.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = archive.readUInt16LE(localHeaderOffset + 28);
    const localName = archive.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen).toString('utf8');
    assert.equal(localName, name);

    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedPayload = archive.subarray(dataStart, dataStart + compressedSize);
    const data = compressionMethod === 8 ? zlib.inflateRawSync(compressedPayload) : Buffer.from(compressedPayload);

    assert.equal(data.length, uncompressedSize, `inflated length mismatch for ${name}`);
    assert.equal(zlib.crc32(data) >>> 0, crc32, `CRC32 mismatch for ${name}`);

    entries.push({ name, compressionMethod, crc32, compressedSize, uncompressedSize, data });
    cdCursor += 46 + nameLen + extraLen + commentLen;
  }

  assert.equal(cdCursor, eocdOffset, 'central directory cursor must reach EOCD');
  return entries;
}

test('buildConfig - resolveServerUrl defaults to localhost with PORT and normalizes WEBMCP_SERVER_URL', () => {
  assert.equal(resolveServerUrl({}, {}), 'http://localhost:3000');
  assert.equal(resolveServerUrl({ PORT: '4123' }, {}), 'http://localhost:4123');
  assert.equal(resolveServerUrl({ PORT: '4123' }, { PORT: '8080' }), 'http://localhost:8080');

  assert.equal(
    resolveServerUrl({ WEBMCP_SERVER_URL: 'https://dot-env.example.run.app/' }, {}),
    'https://dot-env.example.run.app'
  );
  assert.equal(
    resolveServerUrl(
      { WEBMCP_SERVER_URL: 'https://dot-env.example.run.app/' },
      { WEBMCP_SERVER_URL: '  https://override.example.run.app///  ' }
    ),
    'https://override.example.run.app'
  );
  assert.equal(
    resolveServerUrl({}, { WEBMCP_SERVER_URL: 'https://example.run.app/api-prefix/' }),
    'https://example.run.app/api-prefix'
  );
  assert.equal(resolveServerUrl({ PORT: '4000' }, { WEBMCP_SERVER_URL: '   ' }), 'http://localhost:4000');
  assert.equal(normalizeServerUrl('https://example.com///'), 'https://example.com');

  assert.throws(
    () => resolveServerUrl({}, { WEBMCP_SERVER_URL: 'example.run.app' }),
    /Invalid WEBMCP_SERVER_URL/
  );
  assert.throws(
    () => resolveServerUrl({}, { WEBMCP_SERVER_URL: 'localhost:3000' }),
    /protocol must be http: or https:/
  );
  assert.throws(
    () => resolveServerUrl({}, { WEBMCP_SERVER_URL: 'ftp://example.com' }),
    /protocol must be http: or https:/
  );
  assert.throws(
    () => resolveServerUrl({}, { WEBMCP_SERVER_URL: '///' }),
    /Invalid WEBMCP_SERVER_URL/
  );
});

test('buildConfig - createBuildOptions injects normalized WEBMCP_SERVER_URL and preserves WEBMCP_AUTH_TOKEN', () => {
  const options = createBuildOptions({
    rootDir: '/repo',
    outDir: '/repo/dist',
    authToken: 'secret-token-123',
    serverUrl: 'https://remote.example.run.app///',
  });
  const sidepanel = options.find(({ outfile }) => outfile?.endsWith('index.js'));

  assert.ok(sidepanel?.define, 'sidepanel bundle should define build-time env replacements');
  assert.equal(sidepanel.define['process.env.WEBMCP_SERVER_URL'], JSON.stringify('https://remote.example.run.app'));
  assert.equal(sidepanel.define['process.env.WEBMCP_AUTH_TOKEN'], JSON.stringify('secret-token-123'));
});

test('package - parsePackageArgs resolves default and --out paths and rejects invalid flags', () => {
  const rootDir = path.resolve('/project');
  const cwd = path.resolve('/workspace');

  assert.equal(
    parsePackageArgs([], rootDir, cwd).outPath,
    path.join(rootDir, 'dist-zip', 'webmcp-extension.zip')
  );
  assert.equal(
    parsePackageArgs(['--out', '  artifacts/custom.zip  '], rootDir, cwd).outPath,
    path.resolve(cwd, 'artifacts/custom.zip')
  );
  assert.equal(
    parsePackageArgs(['--out=  artifacts/inline.zip  '], rootDir, cwd).outPath,
    path.resolve(cwd, 'artifacts/inline.zip')
  );

  assert.throws(() => parsePackageArgs(['--out'], rootDir, cwd), /Missing value for --out/);
  assert.throws(() => parsePackageArgs(['--out='], rootDir, cwd), /Missing value for --out/);
  assert.throws(() => parsePackageArgs(['--unknown'], rootDir, cwd), /Unknown argument/);
});

test('package - createZipBuffer rejects path traversal and malformed entry paths', () => {
  const payload = Buffer.from('x', 'utf8');
  for (const invalidPath of ['../escape.txt', 'nested/../escape.txt', '..', './dot.txt', '/abs.txt', 'a\\b.txt', 'a//b.txt']) {
    assert.throws(
      () => createZipBuffer([{ name: invalidPath, data: payload }]),
      /Invalid zip entry path/,
      `expected "${invalidPath}" to be rejected`
    );
  }

  const archive = createZipBuffer([{ name: 'foo..bar.txt', data: payload }]);
  const entries = readZipArchive(archive);
  assert.deepEqual(entries.map((entry) => entry.name), ['foo..bar.txt']);
});

test('package - zipDirectory writes valid deflated zip with forward-slash paths and verified CRC32', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'webmcp-zip-unit-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const sourceDir = path.join(tempRoot, 'src');
  const outPath = path.join(tempRoot, 'nested', 'output', 'archive.zip');
  fs.mkdirSync(path.join(sourceDir, 'sidepanel'), { recursive: true });
  fs.mkdirSync(path.join(sourceDir, 'icons', 'nested'), { recursive: true });

  const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
  const expectedFiles = new Map<string, Buffer>([
    ['empty.txt', Buffer.alloc(0)],
    ['icons/nested/icon.bin', binaryPayload],
    ['manifest.json', Buffer.from('{"manifest_version":3,"name":"Test"}\n', 'utf8')],
    ['sidepanel/index.html', Buffer.from('<!doctype html><title>WebMCP</title>', 'utf8')],
  ]);

  for (const [relativePath, content] of expectedFiles) {
    fs.writeFileSync(path.join(sourceDir, ...relativePath.split('/')), content);
  }

  zipDirectory(sourceDir, outPath);
  const archive = fs.readFileSync(outPath);
  const entries = readZipArchive(archive);

  assert.deepEqual(
    entries.map((entry) => entry.name),
    [...expectedFiles.keys()].sort()
  );

  for (const entry of entries) {
    assert.equal(entry.name.includes('\\'), false, `entry path must use forward slashes: ${entry.name}`);
    assert.equal(entry.name.startsWith('/'), false, `entry path must be relative: ${entry.name}`);
    assert.equal(entry.compressionMethod, 8, `entry must be DEFLATE compressed: ${entry.name}`);
    assert.deepEqual(entry.data, expectedFiles.get(entry.name));
  }
});

test('package - packageExtension builds and packs the extension with overridden WEBMCP_SERVER_URL', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'webmcp-package-e2e-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const outDir = path.join(tempRoot, 'dist');
  const outPath = path.join(tempRoot, 'out', 'webmcp-extension.zip');

  await packageExtension({
    rootDir: process.cwd(),
    outDir,
    outPath,
    authToken: 'unit-package-token',
    serverUrl: 'https://cloud-run.example.run.app///',
  });

  const archive = fs.readFileSync(outPath);
  const entries = readZipArchive(archive);
  const byName = new Map(entries.map((entry) => [entry.name, entry.data]));

  for (const requiredFile of [
    'manifest.json',
    'background.js',
    'content.js',
    'sidepanel/index.html',
    'sidepanel/index.js',
    'sidepanel/index.css',
  ]) {
    assert.ok(byName.has(requiredFile), `packaged zip missing ${requiredFile}`);
  }
  assert.ok(
    entries.some((entry) => entry.name.startsWith('icons/')),
    'packaged zip should include icons/'
  );

  const sidepanelBundle = byName.get('sidepanel/index.js')!.toString('utf8');
  assert.ok(
    sidepanelBundle.includes('https://cloud-run.example.run.app'),
    'sidepanel bundle should contain normalized WEBMCP_SERVER_URL'
  );
  assert.equal(
    sidepanelBundle.includes('https://cloud-run.example.run.app/'),
    false,
    'sidepanel bundle should strip trailing slashes from WEBMCP_SERVER_URL'
  );
  assert.ok(
    sidepanelBundle.includes('unit-package-token'),
    'sidepanel bundle should preserve WEBMCP_AUTH_TOKEN injection'
  );
});
