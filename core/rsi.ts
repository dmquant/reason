// RSI (Recursive Self-Improvement) Ephemeral Branch Sandbox & Test Harness.
// Allows Reason seats (or autonomous workflows) to propose, test, and package features
// in isolated git branches (rsi/*). If automated verification (npm test) passes, an
// Approval Card is prepared for human one-click merge into main.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const exec = promisify(execFile);

export interface RsiProposal {
  featureName: string;
  description: string;
  baseBranch?: string; // defaults to 'main'
  seatOrigin?: string;
}

export interface RsiTestResult {
  passed: boolean;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  durationMs: number;
  output: string;
  error?: string;
}

export interface RsiExecutionResult {
  branchName: string;
  testResult: RsiTestResult;
  diffSummary: string;
  readyForApproval: boolean;
  approvalCardPayload?: {
    type: 'rsi-merge';
    branch: string;
    target: string;
    summary: string;
    testStats: string;
  };
}

export class RsiHarness {
  private repoDir: string;

  constructor(repoDir?: string) {
    this.repoDir = repoDir || path.resolve(import.meta.dirname, '..');
  }

  private async git(...args: string[]): Promise<{ stdout: string; stderr: string }> {
    return exec('git', args, { cwd: this.repoDir });
  }

  /**
   * Run automated test harness in current or isolated branch
   */
  async runVerification(testFiles?: string[]): Promise<RsiTestResult> {
    const start = Date.now();
    const args = ['--test', '--disable-warning=ExperimentalWarning', ...(testFiles && testFiles.length ? testFiles : ['test/*.test.ts'])];
    try {
      const { stdout, stderr } = await exec('node', args, {
        cwd: this.repoDir,
        env: (() => {
        const cleanEnv = { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH}` };
        delete cleanEnv.NODE_TEST_CONTEXT;
        delete cleanEnv.NODE_TEST_REPORTER;
        return cleanEnv;
      })(),
      });
      const output = `${stdout}\n${stderr}`;
      const durationMs = Date.now() - start;

      // Parse test counts from TAP/node test output
      const passMatch = output.match(/ℹ pass (\d+)/);
      const failMatch = output.match(/ℹ fail (\d+)/);
      const totalMatch = output.match(/ℹ tests (\d+)/);

      const passedTests = passMatch ? parseInt(passMatch[1], 10) : 0;
      const failedTests = failMatch ? parseInt(failMatch[1], 10) : 0;
      const totalTests = totalMatch ? parseInt(totalMatch[1], 10) : passedTests + failedTests;

      return {
        passed: failedTests === 0,
        totalTests,
        passedTests,
        failedTests,
        durationMs,
        output,
      };
    } catch (err: any) {
      const durationMs = Date.now() - start;
      return {
        passed: false,
        totalTests: 0,
        passedTests: 0,
        failedTests: 1,
        durationMs,
        output: err.stdout || '',
        error: err.stderr || err.message,
      };
    }
  }

  /**
   * Create an ephemeral branch for a proposed feature
   */
  async createBranch(proposal: RsiProposal): Promise<string> {
    const slug = proposal.featureName.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 32);
    const branchName = `rsi/${slug}-${Date.now().toString(36)}`;
    const base = proposal.baseBranch || 'main';

    await this.git('checkout', '-b', branchName, base);
    return branchName;
  }

  /**
   * Inspect diff against base branch and prepare approval card if tests pass
   */
  async evaluateBranch(branchName: string, baseBranch = 'main'): Promise<RsiExecutionResult> {
    const testResult = await this.runVerification();
    const { stdout: diffSummary } = await this.git('diff', '--stat', `${baseBranch}...${branchName}`);

    const readyForApproval = testResult.passed;
    let approvalCardPayload;

    if (readyForApproval) {
      approvalCardPayload = {
        type: 'rsi-merge' as const,
        branch: branchName,
        target: baseBranch,
        summary: diffSummary.trim(),
        testStats: `${testResult.passedTests}/${testResult.totalTests} tests passed in ${testResult.durationMs}ms`,
      };
    }

    return {
      branchName,
      testResult,
      diffSummary,
      readyForApproval,
      approvalCardPayload,
    };
  }

  /**
   * Merge branch into target upon operator 1-click approval
   */
  async mergeApproved(branchName: string, targetBranch = 'main'): Promise<{ ok: boolean; commitSha?: string; error?: string }> {
    try {
      await this.git('checkout', targetBranch);
      await this.git('merge', '--no-ff', '-m', `Merge autonomous feature ${branchName}`, branchName);
      const { stdout: commitSha } = await this.git('rev-parse', 'HEAD');
      return { ok: true, commitSha: commitSha.trim() };
    } catch (err: any) {
      return { ok: false, error: err.message };
    }
  }
}
