import { applyOps, type ApplyResult } from './engine';
import { diffEdl, type EdlDiff } from './diff';
import { Proposal, type EDL } from './schema';

export type ProposalPreview =
  | { ok: true; edl: EDL; diff: EdlDiff }
  | Extract<ApplyResult, { ok: false }>;

/** Select either all proposal ops or the indexes requested by "accept selected". */
export function selectProposalOps(proposal: Proposal, onlyOps?: number[]) {
  return onlyOps ? proposal.ops.filter((_, i) => onlyOps.includes(i)) : proposal.ops;
}

/** Dry-run an agent proposal against the current EDL. Never mutates; the UI renders `diff` in amber. */
export function previewProposal(current: EDL, proposal: Proposal, onlyOps?: number[]): ProposalPreview {
  const p = Proposal.parse(proposal);
  const r = applyOps(current, selectProposalOps(p, onlyOps), { actor: 'agent', baseRev: p.baseRev });
  return r.ok ? { ok: true, edl: r.edl, diff: diffEdl(current, r.edl) } : r;
}

/**
 * Accept = apply for real. Same rules as preview: if a human changed a targeted clip after baseRev,
 * the proposal is rejected with CONFLICT and the agent re-plans from the new state.
 * "Accept selected" passes the chosen op indexes; ops that depend on skipped ones will fail cleanly.
 */
export function acceptProposal(current: EDL, proposal: Proposal, onlyOps?: number[]): ApplyResult {
  const p = Proposal.parse(proposal);
  return applyOps(current, selectProposalOps(p, onlyOps), { actor: 'agent', baseRev: p.baseRev });
}
