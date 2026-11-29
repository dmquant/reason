// Auto-start: keep `rsn serve` running across reboots and crashes. macOS (launchd) only so far.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { Refused } from './model.ts';

const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', path.join(homedir(), '.local/bin')];
const xml = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));

function checkLabel(label: string): string {
  if (process.platform !== 'darwin') throw new Refused('Auto-start is only built for macOS so far. On other systems, run `rsn serve` from your own service manager.');
  if (!/^[\w.-]+$/.test(label)) throw new Refused('A service label may only contain letters, digits, dots and dashes.');
  return path.join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
}
const domain = () => `gui/${process.getuid!()}`;
const launchctl = (...args: string[]) => execFileSync('launchctl', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();

/** A stable path to node: the one on PATH (a link that survives upgrades) rather than the versioned file this process runs from. */
function nodePath(dirs: string[]): string {
  for (const d of dirs) if (existsSync(path.join(d, 'node'))) return path.join(d, 'node');
  return process.execPath;
}

export function installService(opts: { home: string; host: string; port: number; label: string }): { plist: string; log: string } {
  const plist = checkLabel(opts.label);
  const cur = (process.env.PATH || '').split(':').filter(Boolean);
  const dirs = [...cur, ...EXTRA_PATH.filter((p) => !cur.includes(p))];
  const root = path.join(import.meta.dirname, '..');
  const log = path.join(opts.home, 'serve.log');
  const env: Record<string, string> = { PATH: dirs.join(':'), RSN_HOME: opts.home };
  if (process.env.RSN_HANDS) env.RSN_HANDS = process.env.RSN_HANDS;
  const args = [nodePath(dirs), path.join(root, 'bin', 'rsn.mjs'), 'serve', '--host', opts.host, '--port', String(opts.port)];
  const str = (s: string) => `<string>${xml(s)}</string>`;
  mkdirSync(path.dirname(plist), { recursive: true });
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(opts.label)}
  <key>ProgramArguments</key>
  <array>${args.map(str).join('')}</array>
  <key>WorkingDirectory</key>${str(root)}
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(env).map(([k, v]) => `<key>${xml(k)}</key>${str(v)}`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key>${str(log)}
  <key>StandardErrorPath</key>${str(log)}
</dict>
</plist>
`);
  try { launchctl('bootout', `${domain()}/${opts.label}`); } catch { /* it was not loaded */ }
  try { launchctl('bootstrap', domain(), plist); }
  catch (err: any) { throw new Refused(`The service file was written to ${plist}, but launchd would not load it: ${String(err.stderr || err.message).trim()}`); }
  return { plist, log };
}

export function removeService(label: string): boolean {
  const plist = checkLabel(label);
  try { launchctl('bootout', `${domain()}/${label}`); } catch { /* it was not loaded */ }
  const had = existsSync(plist);
  rmSync(plist, { force: true });
  return had;
}

/** Is the service loaded, and with which process? Null when launchd does not know it. */
export function serviceStatus(label: string): { pid: number | null } | null {
  checkLabel(label);
  try {
    const out = launchctl('print', `${domain()}/${label}`);
    const pid = out.match(/^\s*pid = (\d+)/m);
    return { pid: pid ? Number(pid[1]) : null };
  } catch { return null; }
}
