// Sealing a model client that cannot be trusted to switch its own tools off.
// The client runs inside the macOS sandbox: it can read its own login and settings and a scratch folder, nothing else under
// /Users; it can write only there; it can start only its own programs; and its only way out to the network is a gate on this
// machine that passes connections to the model provider's own hosts and refuses every other.
// The limits are the operating system's, so they hold whatever the model is talked into and whichever version of the client is installed.
import { existsSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

const SANDBOX = '/usr/bin/sandbox-exec';

/** Can this machine seal a client? macOS only today. RSN_NO_SEAL=1 turns it off. */
export function sealAvailable(): boolean {
  return process.platform === 'darwin' && existsSync(SANDBOX) && process.env.RSN_NO_SEAL !== '1';
}

export interface SealSpec {
  /** Hosts the client may reach: the name itself or any name under it, port 443 only. */
  hosts: string[];
  /** Folders under the home folder the client keeps its login and state in. Read and write. */
  state: string[];
  /** Programs the client may start, besides itself. A folder allows everything in it. */
  exec: string[];
  /** The client talks to its own helper over this machine's loopback, so that is left open. */
  loopback?: boolean;
}

export interface Gate { port: number; refused: string[]; close(): void }

/** A proxy on loopback that passes HTTPS connections to the listed hosts and refuses the rest. */
export function openGate(hosts: string[]): Promise<Gate> {
  const ok = (h: string) => hosts.some((a) => h === a || h.endsWith('.' + a));
  const refused: string[] = [];
  const open = new Set<net.Socket>();
  const server = http.createServer((req, res) => { refused.push(req.url || '?'); res.writeHead(403).end(); });
  server.on('connect', (req, sock: net.Socket) => {
    const m = (req.url || '').match(/^([^:]+):(\d+)$/);
    const host = m ? m[1].toLowerCase() : '';
    if (!m || m[2] !== '443' || net.isIP(host) || !ok(host)) {
      if (!refused.includes(req.url || '?')) refused.push(req.url || '?');
      sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const up = net.connect(443, host, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.pipe(sock); sock.pipe(up); });
    for (const s of [sock, up]) { open.add(s); s.on('close', () => open.delete(s)); }
    up.on('error', () => sock.destroy());
    sock.on('error', () => up.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      port: (server.address() as net.AddressInfo).port, refused,
      close() { server.close(); for (const s of open) s.destroy(); },
    }));
  });
}

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const q = (p: string) => `"${p.replace(/[\\"]/g, '\\$&')}"`;

/** Every folder above a path, so the client can walk down to what it is allowed without seeing what else is there. */
function above(p: string): string[] {
  const out: string[] = [];
  for (let d = path.dirname(p); d !== path.dirname(d); d = path.dirname(d)) out.push(d);
  return out;
}

/** The sandbox rules for one run. Later rules win over earlier ones. */
export function sealProfile(spec: SealSpec, o: { program: string; scratch: string; port: number }): string {
  const home = real(homedir());
  const program = real(o.program), scratch = real(o.scratch);
  const state = spec.state.map((s) => real(path.join(home, s)));
  const exec = [program, ...spec.exec.map(real)];
  // A client installed through npm is a script beside its real program; allow the folder that holds both.
  const pkg = program.match(/^(.*\/node_modules\/(?:@[^/]+|[^/]+))\//);
  if (pkg) exec.push(pkg[1]);
  const readable = [scratch, ...state, ...exec.filter((p) => p.startsWith(home + '/'))];
  const walk = [...new Set([home, ...readable.flatMap(above)])];
  const sub = (list: string[]) => list.map((p) => `(subpath ${q(p)})`).join(' ');
  const lit = (list: string[]) => list.map((p) => `(literal ${q(p)})`).join(' ');
  const lines = [
    '(version 1)',
    '(allow default)',
    // Reading: nothing that belongs to a person or another program.
    `(deny file-read* ${sub(['/Users', '/Volumes', '/private/tmp', '/private/var/folders', '/private/var/root', '/opt/homebrew/var', '/usr/local/var'])})`,
    `(allow file-read-metadata ${lit(['/Users', '/private/tmp', '/private/var/folders', ...walk])})`,
    // The system's certificate check looks at these on the way; they hold names, not contents.
    `(allow file-read* ${lit([home, path.join(home, 'Library'), path.join(home, '.CFUserTextEncoding'), ...above(program).filter((d) => d.startsWith(home + '/'))])})`,
    `(allow file-read* ${sub(readable)})`,
    // Writing: its own state and the scratch folder.
    '(deny file-write* (subpath "/"))',
    `(allow file-write* ${sub([scratch, ...state])} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`,
    // Starting programs: only its own, so it has no shell.
    '(deny process-exec*)',
    `(allow process-exec* ${exec.map((p) => `(${isDir(p) ? 'subpath' : 'literal'} ${q(p)})`).join(' ')})`,
    // Network: the gate, and nothing else.
    '(deny network*)',
    `(allow network-outbound (remote tcp "localhost:${o.port}"))`,
  ];
  if (spec.loopback) lines.push('(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))', '(allow network-outbound (remote ip "localhost:*"))');
  return lines.join('\n') + '\n';
}

/** What to run, and with which settings, so the command goes through the sandbox and the gate. */
export function sealCommand(profileFile: string, program: string, args: string[], scratch: string, port: number): { cmd: string; args: string[]; env: Record<string, string> } {
  const proxy = `http://127.0.0.1:${port}`;
  return {
    cmd: SANDBOX, args: ['-f', profileFile, program, ...args],
    env: { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, all_proxy: proxy, NO_PROXY: '', no_proxy: '', TMPDIR: real(scratch) },
  };
}
