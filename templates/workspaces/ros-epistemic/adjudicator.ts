/**
 * Belnap 4-Valued Adjudicator for Reason ROS Epistemic Workspace.
 * 
 * In classical logic, contradictory claims trigger principle of explosion (ex falso quodlibet)
 * or deadlock when an engine requires 0 defeaters for truth while another engine requires a defeater.
 * In Nuel Belnap's 4-valued logic, truth values form a bilattice with four states:
 *   - 'T' (True): Supported by affirmative evidence, 0 falsifying evidence.
 *   - 'F' (False): Refuted by falsifying evidence, 0 affirmative evidence.
 *   - 'B' (Both): Contradictory evidence (both affirmative and falsifying evidence exist).
 *   - 'N' (Neither): Unexamined or insufficient evidence (no affirmative or falsifying evidence).
 */

export type BelnapValue = 'T' | 'F' | 'B' | 'N';

export interface EvidenceItem {
  id: string;
  source: string;
  polarity: 'support' | 'refute';
  confidence: number; // 0.0 to 1.0
  summary: string;
  timestamp?: string;
}

export interface EpistemicCondition {
  id: string;
  ticker?: string;
  metric?: string;
  statement: string;
  evidence: EvidenceItem[];
  confidenceThreshold?: number; // Minimum confidence to count, default 0.3
}

export interface AdjudicationResult {
  conditionId: string;
  belnap: BelnapValue;
  supportCount: number;
  refuteCount: number;
  netConfidence: number; // Weighted support - weighted refute
  interpretation: string;
  actionGuidance: string;
}

/**
 * Adjudicate a condition using Belnap 4-valued logic.
 */
export function adjudicateBelnap(condition: EpistemicCondition): AdjudicationResult {
  const threshold = condition.confidenceThreshold ?? 0.3;
  const validEvidence = condition.evidence.filter((e) => e.confidence >= threshold);

  const supports = validEvidence.filter((e) => e.polarity === 'support');
  const refutes = validEvidence.filter((e) => e.polarity === 'refute');

  const hasSupport = supports.length > 0;
  const hasRefute = refutes.length > 0;

  let belnap: BelnapValue;
  if (hasSupport && !hasRefute) {
    belnap = 'T';
  } else if (!hasSupport && hasRefute) {
    belnap = 'F';
  } else if (hasSupport && hasRefute) {
    belnap = 'B';
  } else {
    belnap = 'N';
  }

  const weightedSupport = supports.reduce((sum, e) => sum + e.confidence, 0);
  const weightedRefute = refutes.reduce((sum, e) => sum + e.confidence, 0);
  const netConfidence = Math.round((weightedSupport - weightedRefute) * 100) / 100;

  let interpretation: string;
  let actionGuidance: string;

  switch (belnap) {
    case 'T':
      interpretation = `Condition verified with ${supports.length} affirmative evidence item(s) and 0 counter-evidence.`;
      actionGuidance = 'Proceed with full conviction thesis sizing. Monitor for emergent defeaters.';
      break;
    case 'F':
      interpretation = `Condition refuted with ${refutes.length} falsifying evidence item(s).`;
      actionGuidance = 'Invalidate thesis. Invert position or stand down.';
      break;
    case 'B':
      interpretation = `Dialectical contradiction detected: ${supports.length} supporting vs ${refutes.length} refuting evidence.`;
      actionGuidance = 'Active epistemic tension. Do NOT deadlock: reduce risk profile, hedge tail risk, or decompose condition into finer sub-metrics.';
      break;
    case 'N':
      interpretation = 'Unexamined state: insufficient empirical evidence meeting confidence threshold.';
      actionGuidance = 'Preserve dry powder. Dispatch Analyst to gather primary ground truth.';
      break;
  }

  return {
    conditionId: condition.id,
    belnap,
    supportCount: supports.length,
    refuteCount: refutes.length,
    netConfidence,
    interpretation,
    actionGuidance,
  };
}

/**
 * Bilattice conjunction (Information meet / Truth meet)
 */
export function belnapAnd(a: BelnapValue, b: BelnapValue): BelnapValue {
  // Truth ordering: F < {N, B} < T
  if (a === 'F' || b === 'F') return 'F';
  if (a === 'T' && b === 'T') return 'T';
  if ((a === 'T' && b === 'N') || (a === 'N' && b === 'T') || (a === 'N' && b === 'N')) return 'N';
  if ((a === 'T' && b === 'B') || (a === 'B' && b === 'T') || (a === 'B' && b === 'B')) return 'B';
  return 'F'; // N and B in truth-meet is F
}

/**
 * Bilattice disjunction (Truth join)
 */
export function belnapOr(a: BelnapValue, b: BelnapValue): BelnapValue {
  if (a === 'T' || b === 'T') return 'T';
  if (a === 'F' && b === 'F') return 'F';
  if ((a === 'F' && b === 'N') || (a === 'N' && b === 'F') || (a === 'N' && b === 'N')) return 'N';
  if ((a === 'F' && b === 'B') || (a === 'B' && b === 'F') || (a === 'B' && b === 'B')) return 'B';
  return 'T'; // N and B in truth-join is T
}

/**
 * Belnap Negation (swaps T and F, preserves B and N)
 */
export function belnapNot(val: BelnapValue): BelnapValue {
  if (val === 'T') return 'F';
  if (val === 'F') return 'T';
  return val; // B stays B, N stays N
}
