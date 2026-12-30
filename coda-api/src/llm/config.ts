import { z } from 'zod';
import { OpenAIAdapter, type Fetcher } from './openai';
import { WorkersAiAdapter, type AiBinding } from './workersai';
import { LlmRouter, type Target } from './router';

const WorkersAiTarget = z.object({ type: z.literal('workers-ai'), model: z.string().min(1), toolFormat: z.enum(['openai', 'flat']).optional(), stream: z.boolean().optional(), rpm: z.number().int().positive().optional() });
const OpenAiTarget = z.object({ type: z.literal('openai'), model: z.string().min(1), baseUrl: z.string().url(), keyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/), label: z.string().optional(), rpm: z.number().int().positive().optional() });
export const RouteTargets = z.array(z.discriminatedUnion('type', [WorkersAiTarget, OpenAiTarget])).min(1).max(6);
export const RoutesConfig = z.record(z.string(), RouteTargets);
export type RoutesConfig = z.infer<typeof RoutesConfig>;

/**
 * Defaults: three different model families on Workers AI, so the editor, the retry and the reviewer do not share blind spots.
 * Model ids come from Cloudflare's catalogue; if one is unavailable on your plan the router just moves to the next.
 * Override everything with the LLM_ROUTES variable (JSON).
 */
export const DEFAULT_ROUTES: RoutesConfig = {
  master: [{ type: 'workers-ai', model: '@cf/openai/gpt-oss-120b' }, { type: 'workers-ai', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' }],
  master_retry: [{ type: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' }, { type: 'workers-ai', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' }],
  shadow: [{ type: 'workers-ai', model: '@cf/google/gemma-4-26b-a4b-it' }, { type: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' }],
};

export interface LlmEnv { AI?: AiBinding; LLM_ROUTES?: string; [k: string]: unknown }

export function loadRoutes(raw?: string): RoutesConfig {
  if (!raw) return DEFAULT_ROUTES;
  const parsed = RoutesConfig.parse(JSON.parse(raw));
  return { ...DEFAULT_ROUTES, ...parsed };
}

let cachedKey: string | null = null;
let cachedRouter: LlmRouter | null = null;
let cachedAi: AiBinding | undefined;

function routerCacheKey(env: LlmEnv): string {
  const cfg = loadRoutes(env.LLM_ROUTES);
  const parts: string[] = [env.LLM_ROUTES ?? '', env.AI ? 'ai:1' : 'ai:0'];
  for (const list of Object.values(cfg)) {
    for (const t of list) {
      if (t.type === 'openai') {
        const v = env[t.keyEnv];
        parts.push(`${t.keyEnv}:${typeof v === 'string' && v ? v.length : 0}`);
      }
    }
  }
  return parts.join('|');
}

/**
 * Returns a module-scoped router cached per Worker isolate so cooldowns and RPM limits persist across requests.
 * Rebuilds automatically if route config, AI binding identity, or key presence changes.
 */
export function getRouter(env: LlmEnv, fetcher?: Fetcher): LlmRouter | null {
  if (fetcher) return buildRouter(env, fetcher);
  const key = routerCacheKey(env);
  if (key === cachedKey && env.AI === cachedAi) return cachedRouter;
  const router = buildRouter(env);
  cachedKey = key;
  cachedAi = env.AI;
  cachedRouter = router;
  return router;
}

/** Builds the router. Returns null when no usable model exists (no AI binding and no keyed OpenAI-compatible target). */
export function buildRouter(env: LlmEnv, fetcher: Fetcher = { fetch: (u, i) => fetch(u, i) }): LlmRouter | null {
  const cfg = loadRoutes(env.LLM_ROUTES);
  const routes: Record<string, Target[]> = {};
  let usable = 0;
  for (const [name, list] of Object.entries(cfg)) {
    routes[name] = [];
    for (const t of list) {
      if (t.type === 'workers-ai') {
        if (!env.AI) continue;
        routes[name]!.push({ key: `workers-ai:${t.model}`, model: t.model, rpm: t.rpm, adapter: new WorkersAiAdapter(env.AI, { toolFormat: t.toolFormat, stream: t.stream }) });
      } else {
        const key = env[t.keyEnv];
        if (typeof key !== 'string' || !key) continue;
        const label = t.label ?? new URL(t.baseUrl).hostname;
        routes[name]!.push({ key: `${label}:${t.model}`, model: t.model, rpm: t.rpm, adapter: new OpenAIAdapter(fetcher, key, t.baseUrl, label) });
      }
    }
    usable += routes[name]!.length;
  }
  return usable ? new LlmRouter(routes) : null;
}
