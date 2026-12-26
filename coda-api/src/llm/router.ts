import { LlmError, type ChatRequest, type ChatResult, type LlmPort } from './types';

export interface Target { key: string; adapter: LlmPort; model: string; rpm?: number }
export interface Clock { now(): number }

/**
 * Maps a logical route (master, master_retry, shadow) to an ordered list of models.
 * Falls through on rate limits, server errors, unknown models and bad tool support, and remembers
 * which targets are cooling down. Once text has been streamed to the user it never switches model mid-answer.
 * Guard state lives in memory, so it is per Worker instance: best effort, which is fine for a demo.
 */
export class LlmRouter implements LlmPort {
  private cooldown = new Map<string, number>();
  private hits = new Map<string, number[]>();
  constructor(private routes: Record<string, Target[]>, private clock: Clock = { now: () => Date.now() }) {}

  private available(t: Target): boolean {
    const now = this.clock.now();
    if ((this.cooldown.get(t.key) ?? 0) > now) return false;
    if (t.rpm) {
      const recent = (this.hits.get(t.key) ?? []).filter((x) => now - x < 60_000);
      this.hits.set(t.key, recent);
      if (recent.length >= t.rpm) return false;
    }
    return true;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const targets = this.routes[req.route];
    if (!targets?.length) throw new LlmError(404, `no models configured for route "${req.route}"`);
    const errors: string[] = [];
    let ready = targets.filter((t) => this.available(t));
    if (!ready.length) ready = [targets.reduce((a, b) => ((this.cooldown.get(a.key) ?? 0) <= (this.cooldown.get(b.key) ?? 0) ? a : b))]; // everything is cooling: try the soonest anyway
    for (const t of ready) {
      let emitted = false;
      const onText = req.onText ? (d: string) => { emitted = true; req.onText!(d); } : undefined;
      try {
        if (t.rpm) this.hits.set(t.key, [...(this.hits.get(t.key) ?? []), this.clock.now()]);
        const res = await t.adapter.chat({ ...req, model: t.model, onText });
        return { ...res, callId: res.callId ?? `call_${crypto.randomUUID().slice(0, 8)}`, provider: res.provider ?? t.key };
      } catch (e) {
        const err = e instanceof LlmError ? e : new LlmError(0, e instanceof Error ? e.message : 'unknown error');
        errors.push(`${t.key}: ${err.message}`);
        if (emitted || !err.fallbackWorthy) throw new LlmError(err.status, errors.join(' | '));
        const secs = err.status === 429 ? err.retryAfterSec ?? 30 : err.status === 404 ? 600 : err.status === 400 ? 120 : 10;
        this.cooldown.set(t.key, this.clock.now() + secs * 1000);
      }
    }
    throw new LlmError(502, `all models failed for route "${req.route}": ${errors.join(' | ')}`);
  }
}
