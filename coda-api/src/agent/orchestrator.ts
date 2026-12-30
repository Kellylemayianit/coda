import { applyOps, formatZodIssues, timelineEnd, type Analysis, type EDL, type Mode, type Op } from 'coda-edl';
import { LlmError, type ChatMessage, type LlmPort } from '../llm/types';
import { MASTER_SYSTEM, SHADOW_SYSTEM, ProposeEditArgs, VerdictSchema, describeTimeline, proposeEditTool, verdictFormat } from './prompt';

export type { Mode };
export interface CallInfo { purpose: 'master' | 'retry' | 'shadow'; route: string; provider?: string; callId?: string; tokens?: number }
export type AgentEvent =
  | { type: 'agent_status'; runId: string; text: string }
  | { type: 'agent_delta'; runId: string; text: string }
  | { type: 'agent_done'; runId: string; ok: boolean; reply: string; proposalId?: string; applied: boolean; code?: string; calls: CallInfo[] };
export interface ProposeOutcome { ok: boolean; proposalId?: string; applied: boolean; error?: { code: string; message: string } }

/** Everything the orchestrator needs from the outside world. Implemented by the Worker; faked in tests. */
export interface AgentHost {
  getEdl(): Promise<EDL>;
  getMode(): Promise<Mode>;
  /** Speech analysis per asset id (transcripts and dead air). Optional. */
  getAnalyses?(): Promise<Record<string, Analysis>>;
  propose(baseRev: number, ops: Op[], summary: string): Promise<ProposeOutcome>;
  /** Count one model call against the project's daily budget. False means the budget is used up. */
  spendCall(): Promise<boolean>;
  emit(ev: AgentEvent): void | Promise<void>;
}
export interface AgentConfig { routes: { master: string; retry: string; shadow: string }; maxRounds: number }
export interface RunInput { message: string; range: { start: number; end: number } | null; history?: { role: 'user' | 'assistant'; content: string }[] }
export interface AgentResult {
  ok: boolean; code?: string; reply: string; proposalId?: string; applied: boolean;
  calls: CallInfo[]; messages: ChatMessage[]; finalOps?: Op[]; rounds: number;
}

const destructive = (op: Op) => op.op === 'ripple_delete' || op.op === 'delete_clip';
const total = (u?: { prompt_tokens?: number; completion_tokens?: number }) => (u ? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0) : undefined);

export async function runAgent(
  deps: { llm: LlmPort; host: AgentHost; config: AgentConfig; runId: string },
  input: RunInput,
): Promise<AgentResult> {
  const { llm, host, config, runId } = deps;
  const calls: CallInfo[] = [];
  const messages: ChatMessage[] = [];
  const status = (text: string) => host.emit({ type: 'agent_status', runId, text });
  let rounds = 0;

  const finish = async (r: Omit<AgentResult, 'calls' | 'messages' | 'rounds' | 'applied'> & { applied?: boolean }): Promise<AgentResult> => {
    const out: AgentResult = { applied: false, ...r, calls, messages, rounds };
    await host.emit({ type: 'agent_done', runId, ok: out.ok, reply: out.reply, proposalId: out.proposalId, applied: out.applied, code: out.code, calls });
    return out;
  };

  const mode = await host.getMode();
  if (mode === 'manual') return finish({ ok: false, code: 'MODE_MANUAL', reply: 'The agent is off in Manual mode. Switch to Co-pilot or Autopilot to use it.' });

  let edl = await host.getEdl();
  let ctxRev = edl.rev;
  const analyses = (await host.getAnalyses?.()) ?? {};
  messages.push(
    { role: 'system', content: MASTER_SYSTEM },
    ...(input.history ?? []).slice(-6).map((h) => ({ role: h.role, content: h.content }) as ChatMessage),
    { role: 'user', content: `${describeTimeline(edl, input.range, mode, analyses)}\n\nRequest: ${input.message}` },
  );
  const tool = proposeEditTool();
  let lastProblem = 'no usable edit was produced';

  for (let round = 1; round <= config.maxRounds; round++) {
    rounds = round;
    if (!(await host.spendCall())) return finish({ ok: false, code: 'BUDGET', reply: "This project has used today's agent budget. It resets tomorrow." });
    const route = round === 1 ? config.routes.master : config.routes.retry;
    await status(round === 1 ? 'Reading the timeline and planning...' : 'Revising the edit...');

    let res;
    try {
      res = await llm.chat({ route, messages, tools: [tool], toolChoice: 'auto', stream: true, onText: (d) => void host.emit({ type: 'agent_delta', runId, text: d }) });
    } catch (e) {
      const m = e instanceof LlmError ? e.message : e instanceof Error ? e.message : 'unknown error';
      return finish({ ok: false, code: 'LLM_ERROR', reply: `The model service failed. ${m}` });
    }
    calls.push({ purpose: round === 1 ? 'master' : 'retry', route, provider: res.provider, callId: res.callId, tokens: total(res.usage) });

    const tc = res.toolCalls.find((c) => c.function.name === 'propose_edit');
    if (!tc) {
      if (res.toolCalls.length > 0) {
        const names = res.toolCalls.map((c) => c.function.name || '(unnamed)').join(', ');
        messages.push({ role: 'assistant', content: res.text || null, tool_calls: res.toolCalls });
        lastProblem = `unknown tool call (${names})`;
        messages.push({ role: 'tool', tool_call_id: res.toolCalls[0]!.id, content: `Unknown tool (${names}). Only propose_edit is available; call propose_edit or reply in plain text.` });
        continue;
      }
      return finish({ ok: true, reply: res.text.trim() || 'I could not find anything to change.' });
    }

    messages.push({ role: 'assistant', content: res.text || null, tool_calls: [tc] });
    const bounce = (why: string) => { lastProblem = why; messages.push({ role: 'tool', tool_call_id: tc.id, content: why }); };

    let parsed: ReturnType<typeof ProposeEditArgs.safeParse>;
    try { parsed = ProposeEditArgs.safeParse(JSON.parse(tc.function.arguments)); }
    catch { bounce('The arguments were not valid JSON. Call propose_edit again with valid JSON.'); continue; }
    if (!parsed.success) {
      bounce(`Invalid arguments: ${formatZodIssues(parsed.error.issues, 'args')}`);
      continue;
    }
    const { summary, ops } = parsed.data;

    // The user may have edited while the model was thinking: refresh instead of proposing against stale data.
    edl = await host.getEdl();
    if (edl.rev !== ctxRev) {
      ctxRev = edl.rev;
      bounce(`The timeline changed while you were working (now revision ${edl.rev}). Re-plan against the current state:\n${describeTimeline(edl, input.range, mode, analyses)}`);
      continue;
    }

    const dry = applyOps(edl, ops, { actor: 'agent', baseRev: edl.rev });
    if (!dry.ok) { bounce(`The editor rejected the edit: ${dry.error.code} at operation ${dry.error.opIndex}: ${dry.error.message}`); continue; }

    let concerns: string[] = [];
    if (mode === 'autopilot' || ops.some(destructive)) {
      await status('Checking the edit...');
      const v = await review({ llm, host, config, runId, calls }, input.message, edl, dry.edl, ops);
      if (v.budgetExhausted) {
        return finish({ ok: false, code: 'BUDGET', reply: "This project has used today's agent budget. It resets tomorrow." });
      }
      if (v.failed) {
        if (mode === 'autopilot') return finish({ ok: false, code: 'SHADOW_UNAVAILABLE', reply: 'I could not get the safety check, so nothing was applied.' });
      } else if (!v.approve) {
        if (round < config.maxRounds) { bounce(`A reviewer raised concerns: ${v.concerns.join('; ') || 'unspecified'}. Revise the edit or explain in text why it is right.`); continue; }
        if (mode === 'autopilot') return finish({ ok: false, code: 'SHADOW_REJECTED', reply: `I held this edit back: ${v.concerns.join('; ') || 'the reviewer did not approve it'}.` });
        concerns = v.concerns;
      }
    }

    const outcome = await host.propose(edl.rev, ops, concerns.length ? `${summary} (reviewer concerns: ${concerns.join('; ')})` : summary);
    if (!outcome.ok) { bounce(`The edit could not be submitted: ${outcome.error?.code}: ${outcome.error?.message}`); continue; }
    const reply = outcome.applied ? `Done: ${summary}` : `Proposed: ${summary}. Review it below and accept or reject.`;
    return finish({ ok: true, reply: res.text.trim() ? `${res.text.trim()}\n\n${reply}` : reply, proposalId: outcome.proposalId, applied: outcome.applied, finalOps: ops });
  }
  return finish({ ok: false, code: 'EXHAUSTED', reply: `I could not produce a valid edit after ${config.maxRounds} attempts. Last problem: ${lastProblem}` });
}

async function review(
  d: { llm: LlmPort; host: AgentHost; config: AgentConfig; runId: string; calls: CallInfo[] },
  request: string, before: EDL, after: EDL, ops: Op[],
): Promise<{ approve: boolean; concerns: string[]; failed: boolean; budgetExhausted?: boolean }> {
  if (!(await d.host.spendCall())) return { approve: false, concerns: [], failed: true, budgetExhausted: true };
  const fps = before.fps.num / before.fps.den;
  const delta = timelineEnd(after) - timelineEnd(before);
  const content = [
    `User request: ${request}`,
    `Timeline before:\n${describeTimeline(before, null, 'review')}`,
    `Proposed operations (JSON):\n${JSON.stringify(ops)}`,
    `Effect: runtime changes by ${delta} frames (${(delta / fps).toFixed(1)}s).`,
  ].join('\n\n');
  try {
    const res = await d.llm.chat({
      route: d.config.routes.shadow, responseFormat: verdictFormat, temperature: 0,
      messages: [{ role: 'system', content: SHADOW_SYSTEM }, { role: 'user', content }],
    });
    d.calls.push({ purpose: 'shadow', route: d.config.routes.shadow, provider: res.provider, callId: res.callId, tokens: total(res.usage) });
    const json = JSON.parse(res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    const v = VerdictSchema.safeParse(json);
    return v.success ? { ...v.data, failed: false } : { approve: false, concerns: [], failed: true };
  } catch {
    return { approve: false, concerns: [], failed: true };
  }
}
