import { applyOps, type ApplyResult } from './engine';
import { diffEdl, type EdlDiff } from './diff';
import { Proposal, type EDL } from './schema';

export type ProposalPreview =
  | { ok: true; edl: EDL; diff: EdlDiff }
  | Extract<ApplyResult, { ok: false }>;

/** Dry-run an agent proposal against the current EDL. Never mutates; the UI renders `diff` in amber. */
export function previewProposal(current: EDL, proposal: Proposal, onlyOps?: number[]): ProposalPreview {
  const p = Proposal.parse(proposal);
  const ops = onlyOps ? p.ops.filter((_, i) => onlyOps.includes(i)) : p.ops;
  const r = applyOps(current, ops, { actor: 'agent', baseRev: p.baseRev });
  return r.ok ? { ok: true, edl: r.edl, diff: diffEdl(current, r.edl) } : r;
}

/**
 * Accept = apply for real. Same rules as preview: if a human changed a targeted clip after baseRev,
 * the proposal is rejected with CONFLICT and the agent re-plans from the new state.
 * "Accept selected" passes the chosen op indexes; ops that depend on skipped ones will fail cleanly.
 */
export function acceptProposal(current: EDL, proposal: Proposal, onlyOps?: number[]): ApplyResult {
  const p = Proposal.parse(proposal);
  const ops = onlyOps ? p.ops.filter((_, i) => onlyOps.includes(i)) : p.ops;
  return applyOps(current, ops, { actor: 'agent', baseRev: p.baseRev });
}
