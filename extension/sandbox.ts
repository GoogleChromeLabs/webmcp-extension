/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { serveSandboxFrame } from '@swissspidy/webmcp-codemode/sandbox-frame';

// Serves code mode scripts inside a fresh dedicated worker per execution.
// This page runs in the manifest's sandbox with a null origin, no extension
// APIs, and connect-src 'none' so untrusted model scripts cannot reach the
// network or browser storage.
serveSandboxFrame();
