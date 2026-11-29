// Model hands: the command-line model clients a seat can think with.
// A hand takes a prompt and returns text. Nothing else crosses this boundary:
// when a seat needs to read something, it asks in its reply and Reason does the reading (see tools.ts).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { openGate, sealAvailable, sealCommand, sealProfile } from './seal.ts';
import type { SealSpec } from './seal.ts';

export interface Hand {
  name: string;
  /** Is the client installed? Does not spend model quota. */
  probe(): Promise<{ installed: boolean; version: string | null }>;
  run(prompt: string, opts: { cwd: string; timeoutMs?: number }): Promise<string>;
  /**
   * True when the client cannot read this machine's files or reach the network on its own, either because its tools are
   * switched off (claude) or because it runs inside the operating system's sandbox (see seal.ts).
   * Only a sealed hand is given lookups, so text it reads on the web cannot talk it into reading a private file and sending it out.
   */
  sealed: boolean;
  /** Something the person should know about this hand, shown on the Seats page. */
  caveat?: string;
  /** Search the web through the client's own search, with every other tool off. */
  search?(query: string, opts: { cwd: string }): Promise<string>;
}

const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', path.join(homedir(), '.local/bin')];
function env(): NodeJS.ProcessEnv {
  const cur = (process.env.PATH || '').split(':');
  return { ...process.env, PATH: [...cur, ...EXTRA_PATH.filter((p) => !cur.includes(p))].join(':') };
}

/** Where a command is on this machine, or null. */
function whereis(cmd: string): string | null {
  for (const dir of (env().PATH || '').split(':')) if (dir && existsSync(path.join(dir, cmd))) return path.join(dir, cmd);
  return null;
}

function exec(cmd: string, args: string[], opts: { cwd?: string; stdin?: string; timeoutMs: number; env?: Record<string, string> }): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...env(), ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, opts.timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`timed out after ${Math.round(opts.timeoutMs / 1000)} s`));
      else resolve({ code: code ?? 1, out, err });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.stdin ?? '');
  });
}

/** The last meaningful line of a failed command, for showing to a person. */
function reason(r: { out: string; err: string; code: number }): string {
  const lines = (r.err + '\n' + r.out).split('\n').map((l) => l.trim()).filter(Boolean);
  const hit = [...lines].reverse().find((l) => /error|not supported|denied|unauthor|login|limit/i.test(l)) || lines[lines.length - 1] || `exit code ${r.code}`;
  const msg = hit.match(/"message"\s*:\s*"([^"]+)"/);
  return (msg ? msg[1] : hit).slice(0, 300);
}

interface CliSpec {
  name: string; cmd: string;
  /** Build the arguments. Return stdin text, and optionally a file the reply is written to. */
  build(prompt: string, scratch: string, sealed: boolean): { args: string[]; stdin?: string; outFile?: string };
  /** The client switches its own tools off completely. */
  sealed?: boolean;
  /** The client cannot do that, so it is run inside the sandbox where this machine has one. */
  seal?: SealSpec;
  caveat?: string;
  /** Arguments that run the client with web search as its only tool; the question goes in on stdin. */
  search?: string[];
}

function cliHand(spec: CliSpec): Hand {
  const boxed = !!spec.seal && sealAvailable();
  return {
    name: spec.name, sealed: !!spec.sealed || boxed, ...(spec.caveat ? { caveat: spec.caveat } : {}),
    ...(spec.search ? {
      async search(query: string, opts: { cwd: string }) {
        const ask = `Search the web for: ${query}\n\nReply with up to 8 results, one per line, in this form and with no other text:\ntitle | full address | one sentence on what the page says\nGive only addresses the search returned. Do not answer the question yourself.`;
        const r = await exec(spec.cmd, spec.search!, { cwd: opts.cwd, stdin: ask, timeoutMs: 120000 });
        if (r.code !== 0) throw new Error(reason(r));
        if (!r.out.trim()) throw new Error('the search returned nothing');
        return r.out.trim();
      },
    } : {}),
    async probe() {
      try {
        const r = await exec(spec.cmd, ['--version'], { timeoutMs: 15000 });
        return { installed: r.code === 0, version: r.code === 0 ? (r.out.trim().split('\n')[0] || null) : null };
      } catch { return { installed: false, version: null }; }
    },
    async run(prompt, opts) {
      const scratch = await mkdtemp(path.join(tmpdir(), 'rsn-hand-'));
      let gate: Awaited<ReturnType<typeof openGate>> | null = null;
      try {
        const b = spec.build(prompt, scratch, boxed);
        let run = { cmd: spec.cmd, args: b.args, env: {} as Record<string, string> }, cwd = opts.cwd;
        if (boxed) {
          const program = whereis(spec.cmd);
          if (!program) throw new Error(`${spec.cmd} is not installed`);
          gate = await openGate(spec.seal!.hosts);
          // The profile sits beside the scratch folder, where the client cannot rewrite it; the client works inside the scratch folder.
          const profile = scratch + '.sb';
          await writeFile(profile, sealProfile(spec.seal!, { program, scratch, port: gate.port }));
          run = sealCommand(profile, program, b.args, scratch, gate.port);
          cwd = path.join(scratch, 'work');
          await mkdir(cwd);
        }
        const r = await exec(run.cmd, run.args, { cwd, stdin: b.stdin, timeoutMs: opts.timeoutMs ?? 600000, env: run.env });
        if (r.code !== 0) throw new Error(reason(r) + (gate && gate.refused.length ? ` (refused: ${gate.refused.slice(0, 3).join(', ')})` : ''));
        const text = b.outFile ? await readFile(b.outFile, 'utf8').catch(() => '') : r.out;
        if (!text.trim()) throw new Error('the model returned an empty reply');
        return text.trim();
      } finally {
        gate?.close();
        await rm(scratch + '.sb', { force: true });
        await rm(scratch, { recursive: true, force: true });
      }
    },
  };
}

/** Built-in tools and connectors are switched off; the hand can only return text. */
export const claude = cliHand({
  name: 'claude', cmd: 'claude', sealed: true,
  search: ['-p', '--tools', 'WebSearch', '--allowedTools', 'WebSearch', '--strict-mcp-config', '--output-format', 'text'],
  build: (prompt) => ({ args: ['-p', '--tools', '', '--strict-mcp-config', '--output-format', 'text'], stdin: prompt }),
});

/**
 * codex keeps a shell and file tools that cannot be switched off, so on macOS it runs sealed (see seal.ts).
 * The person's own codex settings are ignored for these runs: they add connectors, plugins and a hosted web search, which are turned off.
 * Without the seal it runs in the client's own read-only mode, where it can still read files, so it is not counted as sealed.
 */
export const codex = cliHand({
  name: 'codex', cmd: 'codex',
  seal: { hosts: ['chatgpt.com', 'openai.com'], state: ['.codex'], exec: ['/usr/bin/env', process.execPath, whereis('node') || process.execPath] },
  build: (prompt, scratch) => {
    const outFile = path.join(scratch, 'reply.txt');
    return { args: ['exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--disable', 'apps', '--disable', 'plugins', '-c', 'web_search="disabled"', '-s', 'read-only', '-o', outFile, '-'], stdin: prompt, outFile };
  },
});

/** agy asks before using a tool, and a run with nobody to ask is refused; the rules below refuse its shell and connectors outright as well. */
const AGY_RULES = JSON.stringify({ permissions: { deny: ['command(*)', 'mcp(*)'] } });

/** agy has no switch for its tools either, so it is sealed the same way. Its helper process listens on loopback. */
export const agy = cliHand({
  name: 'agy', cmd: 'agy',
  seal: { hosts: ['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com', 'oauth2.googleapis.com', 'www.googleapis.com', 'play.googleapis.com'], state: ['.gemini'], exec: [path.join(homedir(), '.gemini/antigravity-cli/bin')], loopback: true },
  caveat: 'agy can search Google on its own. Those searches go only to Google, and are not listed under Sources.',
  build: (prompt, _scratch, sealed) => ({ args: [...(sealed ? [] : ['--sandbox', '--mode', 'plan']), '--settings', AGY_RULES, '-p', prompt] }),
});

/** A hand with no model behind it, for tests and for trying the system without an account. */
export const echo: Hand = {
  name: 'echo', sealed: true,
  async search(query) { return `Sample result | https://example.com/ | A canned result for "${query}" from the echo hand.`; },
  async probe() { return { installed: true, version: 'built in' }; },
  async run(prompt) {
    const last = (prompt.split('\n').filter((l) => l.startsWith('[')).pop() || '').replace(/^\[[^\]]*\]\s*/, '');
    // A few keywords exercise the reply protocol without a model.
    if (last.includes('/doc')) return 'Here is a sample document.\n<artifact title="Sample document" kind="document">\n# Sample document\n\nWritten by the echo hand, with no model behind it.\n\n| Item | Value |\n|---|---|\n| Rows | 2 |\n| Source | built in |\n</artifact>';
    if (last.includes('/page')) return 'Here is a sample page.\n<artifact title="Sample page" kind="page"><!doctype html><html><body style="font-family:sans-serif;padding:24px"><h1>Sample page</h1><p>Static HTML shown in a sandbox.</p></body></html></artifact>';
    if (prompt.includes('\nResults of the lookups')) return 'Here is what the lookup returned (echo hand, no model): see Sources under this message.';
    if (last.includes('/web')) return prompt.includes('tool="web.fetch"') ? '<use tool="web.fetch" url="https://example.com/"/>' : 'The web is not connected yet.\n<approval kind="web" title="Connect the web" />';
    if (last.includes('/files')) return prompt.includes('tool="files.list"') ? '<use tool="files.list" />' : 'No folder is connected. Add one on the Connections page.';
    if (last.includes('/approve')) return 'I need your approval first.\n<approval title="Connect sample" connects="A sample account" access="Read only" used-by="This seat" />';
    if (last.includes('/remember')) return 'Noted.\n<remember>The person tried the sample note</remember>';
    if (last.includes('/schedule')) return 'Here is a sample schedule for you to turn on.\n<schedule title="Sample check-in" every="daily" at="08:00">Say good morning and list what is still open in this thread.</schedule>';
    return `No model is connected (echo hand). You said: ${last}`;
  },
};

export const ALL_HANDS: Record<string, Hand> = { claude, codex, agy, echo };

/** RSN_HANDS=claude,codex chooses and orders hands. The default is every real client. */
export function configuredHands(): Hand[] {
  const names = (process.env.RSN_HANDS || 'claude,codex,agy').split(',').map((s) => s.trim()).filter(Boolean);
  return names.map((n) => ALL_HANDS[n]).filter(Boolean);
}
