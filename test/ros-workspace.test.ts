import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  adjudicateBelnap,
  belnapAnd,
  belnapOr,
  belnapNot,
  type EpistemicCondition,
} from '../templates/workspaces/ros-epistemic/adjudicator.ts';

test('ROS Epistemic workspace template structure', async () => {
  const file = path.join(import.meta.dirname, '..', 'templates', 'workspaces', 'ros-epistemic', 'workspace.json');
  const raw = await readFile(file, 'utf8');
  const ws = JSON.parse(raw);

  assert.equal(ws.name, 'ROS Epistemic');
  assert.equal(ws.seats.length, 4);

  const seatNames = ws.seats.map((s: any) => s.name);
  assert.deepEqual(seatNames, ['Analyst', 'Ontology', 'Epistates', 'Trade']);
});

test('Belnap Adjudication: 4-valued states {T, F, B, N}', () => {
  // Case 1: Pure True
  const condTrue: EpistemicCondition = {
    id: 'cond-nvda-rev',
    ticker: 'NVDA',
    statement: 'Datacenter revenue exceeds $35B in Q3',
    evidence: [
      { id: 'ev1', source: 'SEC 10-Q', polarity: 'support', confidence: 0.95, summary: 'Datacenter revenue reported at $36.2B' },
      { id: 'ev2', source: 'CFO Commentary', polarity: 'support', confidence: 0.85, summary: 'Reiterated compute strength' },
    ],
  };
  const resTrue = adjudicateBelnap(condTrue);
  assert.equal(resTrue.belnap, 'T');
  assert.equal(resTrue.supportCount, 2);
  assert.equal(resTrue.refuteCount, 0);

  // Case 2: Pure False
  const condFalse: EpistemicCondition = {
    id: 'cond-tsla-margins',
    ticker: 'TSLA',
    statement: 'Auto gross margin excluding regulatory credits exceeds 20%',
    evidence: [
      { id: 'ev3', source: 'SEC 10-Q', polarity: 'refute', confidence: 0.9, summary: 'Auto gross margin ex-credits was 14.6%' },
    ],
  };
  const resFalse = adjudicateBelnap(condFalse);
  assert.equal(resFalse.belnap, 'F');
  assert.equal(resFalse.supportCount, 0);
  assert.equal(resFalse.refuteCount, 1);

  // Case 3: Both (Dialectical tension / Contradictory evidence)
  const condBoth: EpistemicCondition = {
    id: 'cond-aapl-china',
    ticker: 'AAPL',
    statement: 'China demand stabilizes in Q4',
    evidence: [
      { id: 'ev4', source: 'Canalys Shipment Data', polarity: 'support', confidence: 0.8, summary: 'iPhone 16 launch volume up 20% in first 3 weeks' },
      { id: 'ev5', source: 'Supply Chain Component Order Cuts', polarity: 'refute', confidence: 0.75, summary: 'Foxconn early line shift indicating weaker late-cycle run' },
    ],
  };
  const resBoth = adjudicateBelnap(condBoth);
  assert.equal(resBoth.belnap, 'B');
  assert.equal(resBoth.supportCount, 1);
  assert.equal(resBoth.refuteCount, 1);
  assert.match(resBoth.interpretation, /Dialectical contradiction detected/);

  // Case 4: Neither (Unexamined state / Sub-threshold evidence)
  const condNeither: EpistemicCondition = {
    id: 'cond-msft-quantum',
    ticker: 'MSFT',
    statement: 'Majorana 1 chip ready for commercial scale by 2026',
    evidence: [
      { id: 'ev6', source: 'Anonymous forum rumor', polarity: 'support', confidence: 0.15, summary: 'Low confidence rumor' },
    ],
  };
  const resNeither = adjudicateBelnap(condNeither);
  assert.equal(resNeither.belnap, 'N');
  assert.equal(resNeither.supportCount, 0);
  assert.equal(resNeither.refuteCount, 0);
});

test('Belnap Logic Algebra: Conjunction, Disjunction, Negation', () => {
  // Negation
  assert.equal(belnapNot('T'), 'F');
  assert.equal(belnapNot('F'), 'T');
  assert.equal(belnapNot('B'), 'B');
  assert.equal(belnapNot('N'), 'N');

  // Conjunction (And)
  assert.equal(belnapAnd('T', 'T'), 'T');
  assert.equal(belnapAnd('T', 'F'), 'F');
  assert.equal(belnapAnd('T', 'B'), 'B');
  assert.equal(belnapAnd('T', 'N'), 'N');
  assert.equal(belnapAnd('F', 'B'), 'F');

  // Disjunction (Or)
  assert.equal(belnapOr('T', 'F'), 'T');
  assert.equal(belnapOr('F', 'F'), 'F');
  assert.equal(belnapOr('F', 'B'), 'B');
  assert.equal(belnapOr('F', 'N'), 'N');
});
