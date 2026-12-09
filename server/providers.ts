/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createGoogleVertex } from '@ai-sdk/google-vertex';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';

import { getEnv, type DotEnv } from './security.ts';

const IMPLIED_PROVIDER = 'google';

interface ProviderOptions {
  apiKey?: string;
  baseURL?: string;
  env: DotEnv;
}

/** What every provider hands back: a model instance, never a gateway id string. */
export type ChatModel = Exclude<LanguageModel, string>;

interface ProviderSpec {
  /** Env names of the API key, in order of preference. */
  keys: string[];
  /** Env name of an optional base URL override. */
  baseUrl?: string;
  /** Model used when `MODEL` is unset. */
  defaultModel?: string;
  /** Custom configuration predicate for providers that do not use an API key. */
  isConfigured?: (env: DotEnv) => boolean;
  /** Requirement phrase used when this provider is requested without required configuration. */
  missingConfigMessage?: string;
  /** Optional provider-specific validation run before opening a model; returns a problem message if invalid. */
  validate?: (env: DotEnv) => string | null;
  open: (options: ProviderOptions) => (modelId: string) => ChatModel;
}

function normalizeOllamaUrl(rawUrl: string | undefined): string {
  if (!rawUrl) return 'http://127.0.0.1:11434/v1';
  let url = rawUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  return /\/v1$/i.test(url) ? url : `${url}/v1`;
}

const GOOGLE_DEFAULT_MODEL = 'google:gemini-3.6-flash';
const VERTEX_DEFAULT_MODEL = 'vertex:gemini-4-hydrogen';
const VERTEX_DEFAULT_LOCATION = 'global';
const VERTEX_PROJECT_KEYS = ['GOOGLE_VERTEX_PROJECT', 'GOOGLE_CLOUD_PROJECT'];
/** Matches `@ai-sdk/google-vertex`'s single DNS label requirement for `location`. */
const VERTEX_LOCATION_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

const PROVIDERS: Record<string, ProviderSpec> = {
  google: {
    keys: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
    baseUrl: 'GOOGLE_GENERATIVE_AI_BASE_URL',
    defaultModel: GOOGLE_DEFAULT_MODEL,
    open: ({ apiKey, baseURL }) => createGoogleGenerativeAI({ apiKey, baseURL }),
  },
  openai: {
    keys: ['OPENAI_API_KEY'],
    baseUrl: 'OPENAI_BASE_URL',
    defaultModel: 'openai:gpt-4o',
    open: ({ apiKey, baseURL }) => createOpenAI({ apiKey, baseURL }).chat,
  },
  anthropic: {
    keys: ['ANTHROPIC_API_KEY'],
    baseUrl: 'ANTHROPIC_BASE_URL',
    defaultModel: 'anthropic:claude-sonnet-4-5',
    open: ({ apiKey, baseURL }) => createAnthropic({ apiKey, baseURL }),
  },
  ollama: {
    keys: [],
    baseUrl: 'OLLAMA_HOST',
    open: ({ baseURL }) =>
      createOpenAI({ apiKey: 'ollama', baseURL: normalizeOllamaUrl(baseURL) }).chat,
  },
  vertex: {
    keys: [],
    defaultModel: VERTEX_DEFAULT_MODEL,
    isConfigured: (env) => Boolean(readEnv(env, VERTEX_PROJECT_KEYS)),
    missingConfigMessage: 'GOOGLE_VERTEX_PROJECT or GOOGLE_CLOUD_PROJECT must be set',
    validate: (env) => {
      const location = getEnv(env, 'GOOGLE_VERTEX_LOCATION');
      if (location && !VERTEX_LOCATION_PATTERN.test(location)) {
        return `GOOGLE_VERTEX_LOCATION="${location}" is invalid. Expected a GCP region such as "global" or "us-central1" (letters, digits, and hyphens).`;
      }
      return null;
    },
    open: ({ env }) =>
      createGoogleVertex({
        project: readEnv(env, VERTEX_PROJECT_KEYS) ?? undefined,
        location: getEnv(env, 'GOOGLE_VERTEX_LOCATION')?.toLowerCase() ?? VERTEX_DEFAULT_LOCATION,
      }),
  },
};

/**
 * @returns The first of `names` that is set.
 */
function readEnv(env: DotEnv, names: string[]): string | null {
  for (const name of names) {
    const value = getEnv(env, name);
    if (value) return value;
  }
  return null;
}

export interface ModelSpec {
  providerId: string;
  modelId: string;
}

/**
 * Splits `openai:gpt-4o` into `{ providerId, modelId }`. A bare model name
 * defaults to `google` so older `.env` files continue to work.
 */
export function parseModelSpec(spec: unknown): ModelSpec | null {
  if (typeof spec !== 'string' || !spec.trim()) return null;
  const trimmed = spec.trim();
  const separator = trimmed.indexOf(':');
  const providerId =
    separator === -1 ? IMPLIED_PROVIDER : trimmed.slice(0, separator).trim().toLowerCase();
  const modelId = separator === -1 ? trimmed : trimmed.slice(separator + 1).trim();

  if (!modelId || !Object.hasOwn(PROVIDERS, providerId)) return null;
  return { providerId, modelId };
}

export interface ProviderConfig {
  /** Providers that have what they need to run. */
  configured: string[];
  /** The `MODEL` value, or the default. */
  requestedSpec: string;
  spec: ModelSpec | null;
  /** Why no model could be made, if so. */
  problem: string | null;
  model: ChatModel | null;
}

/**
 * Reads provider credentials and model choice from `env` / `process.env`
 * and instantiates the active language model.
 *
 * @param env Values loaded from `.env`.
 */
export function loadProviders(env: DotEnv = {}): ProviderConfig {
  const configured = Object.entries(PROVIDERS)
    .filter(([, p]) => (p.isConfigured ? p.isConfigured(env) : Boolean(readEnv(env, p.keys))))
    .map(([id]) => id);

  const defaultSpec = PROVIDERS[configured[0]]?.defaultModel ?? GOOGLE_DEFAULT_MODEL;

  const explicitModel = getEnv(env, 'MODEL');
  const requested = explicitModel || defaultSpec;
  const parsed = parseModelSpec(requested);

  if (
    parsed &&
    PROVIDERS[parsed.providerId]?.keys.length === 0 &&
    !PROVIDERS[parsed.providerId]?.isConfigured &&
    !configured.includes(parsed.providerId)
  ) {
    configured.push(parsed.providerId);
  }

  let problem: string | null = null;
  if (!parsed) {
    problem = `MODEL="${requested}" is not understood. Use provider:model, such as openai:gpt-4o, anthropic:claude-sonnet-4-5, google:gemini-3.6-flash, vertex:gemini-4-hydrogen or ollama:llama3.2 (known providers: ${Object.keys(PROVIDERS).join(', ')})`;
  } else if (!configured.includes(parsed.providerId) && (configured.length > 0 || explicitModel)) {
    const provider = PROVIDERS[parsed.providerId];
    const configuredSuffix = configured.length > 0 ? ` (configured: ${configured.join(', ')})` : '';
    problem = provider.missingConfigMessage
      ? `MODEL asks for "${parsed.providerId}" but ${provider.missingConfigMessage}${configuredSuffix}`
      : `MODEL asks for "${parsed.providerId}" but ${provider.keys[0]} is not set in .env${configuredSuffix}`;
  } else if (configured.length === 0) {
    problem =
      'No model API key found. Set GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY in .env, set GOOGLE_VERTEX_PROJECT or GOOGLE_CLOUD_PROJECT for MODEL=vertex:<model>, or use MODEL=ollama:<model> to run locally';
  }

  if (!problem && parsed) {
    problem = PROVIDERS[parsed.providerId].validate?.(env) ?? null;
  }

  let model: ChatModel | null = null;
  if (!problem && parsed) {
    const provider = PROVIDERS[parsed.providerId];
    const apiKey = readEnv(env, provider.keys);
    const baseURL = provider.baseUrl ? getEnv(env, provider.baseUrl) || undefined : undefined;
    try {
      model = provider.open({ apiKey: apiKey ?? undefined, baseURL, env })(parsed.modelId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      problem = `Could not initialize "${parsed.providerId}" provider: ${detail}`;
    }
  }

  return {
    configured,
    requestedSpec: requested,
    spec: parsed,
    problem,
    model,
  };
}

/**
 * @returns The model in `provider:model` form.
 */
export function describeModel(config: ProviderConfig): string {
  return config.spec ? `${config.spec.providerId}:${config.spec.modelId}` : config.requestedSpec;
}
