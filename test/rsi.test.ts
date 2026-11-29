import test from 'node:test';
import assert from 'node:assert/strict';
import { RsiHarness } from '../core/rsi.ts';

test('RSI Harness: runs verification suite and parses test counts', async () => {
  const harness = new RsiHarness();
  const result = await harness.runVerification(['test/ros-workspace.test.ts']);
  assert.equal(result.passed, true);
  assert.equal(result.failedTests, 0);
  assert.equal(result.passedTests, 3);
  assert.equal(result.totalTests, 3);
  assert.ok(result.durationMs > 0);
});
