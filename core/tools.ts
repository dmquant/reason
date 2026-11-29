import { DynamicMcpRegistry } from './mcp.ts';
// What a seat can ask Reason to look up once its person has made a connection.
// Reason runs every request itself, so the limits here hold whatever the model writes:
// reading only, public web addresses only, and files only inside a connected folder.
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Refused } from './model.ts';
import type { Origin } from './model.ts';

export interface ToolCall { tool: string; args: Record<string, string> }
export interface ToolResult {
  ok: boolean;
  /** The one thing that was asked for: an address, a query, a file. Shown to the person. */
  arg: string;
  /** What the seat is shown. */
  text: string;
  /** A short line for the person: size, or why it failed. */
  note: string;
  /** Measured when Reason read it itself; model when a model relayed it (search). */
  origin: Origin;
  sha256: string | null;
}
export interface ToolContext {
  web: boolean;
  folders: { name: string; path: string }[];
  /** Asks a model hand that can search the web. Absent when no such hand is installed. */
  search?: (query: string) => Promise<string>;
  /** Tests only: let web.fetch reach this machine. */
  allowPrivate?: boolean;
}

const MAX_RESULT = 24000;      // characters of one result a seat is shown
const MAX_BYTES = 3_000_000;   // of a page or file
const FETCH_MS = 20000;
// Many sites answer an unknown client with a maintenance or block page, so pages are asked for the way a browser asks.
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15 Reason/0.1';

const fail = (arg: string, why: string): ToolResult => ({ ok: false, arg, text: `Failed: ${why}`, note: why, origin: 'measured', sha256: null });
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const size = (n: number) => (n < 1000 ? `${n} characters` : `${Math.round(n / 1000).toLocaleString()}k characters`);

/** Cut a long text into the window that starts at `from`, and say how to get the rest. */
function window(text: string, from: number, what: string): { text: string; cut: boolean } {
  const start = Math.max(0, Math.min(from || 0, text.length));
  const part = text.slice(start, start + MAX_RESULT);
  const end = start + part.length;
  if (end >= text.length) return { text: part, cut: false };
  return { text: `${part}\n[This is characters ${start}–${end} of ${text.length}. Ask again with from="${end}" for more of ${what}.]`, cut: true };
}

// ---- the web ----

const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');

/** True for this machine, the local network, Tailscale and other addresses that are not the public internet. */
export function isPrivateAddress(address: string): boolean {
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return PRIVATE.check(mapped[1], 'ipv4');
  const v = isIP(address);
  if (!v) return true;
  return PRIVATE.check(address, v === 4 ? 'ipv4' : 'ipv6');
}

interface Page { status: number; type: string; body: Buffer; url: string; charset: string }

function getOnce(url: URL, allowPrivate: boolean): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !allowPrivate && isPrivateAddress(host)) return reject(new Error('that address is on this machine or the local network, which a web connection does not cover'));
    // The check is made on the address the connection really uses, so a name cannot resolve one way for the check and another for the request.
    const lookup = (hostname: string, options: any, cb: any) => dnsLookup(hostname, { ...options, all: true }, (err, found) => {
      if (err) return cb(err);
      const list = found as { address: string; family: number }[];
      if (!list.length) return cb(new Error('the name did not resolve'));
      if (!allowPrivate && list.some((a) => isPrivateAddress(a.address))) return cb(new Error('that name points to this machine or the local network, which a web connection does not cover'));
      if (options && options.all) cb(null, list); else cb(null, list[0].address, list[0].family);
    });
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, {
      method: 'GET', lookup, agent: false,
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5', 'accept-encoding': 'gzip, deflate, br', 'accept-language': 'en' },
    }, (res) => {
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      const stream = enc === 'gzip' ? res.pipe(zlib.createGunzip()) : enc === 'deflate' ? res.pipe(zlib.createInflate()) : enc === 'br' ? res.pipe(zlib.createBrotliDecompress()) : res;
      const chunks: Buffer[] = []; let n = 0; let done = false;
      const finish = () => { if (done) return; done = true; resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }); };
      stream.on('data', (d: Buffer) => { n += d.length; if (n > MAX_BYTES) { finish(); req.destroy(); } else chunks.push(d); });
      stream.on('end', finish);
      stream.on('error', (e: Error) => { if (chunks.length) finish(); else reject(e); });
    });
    req.setTimeout(FETCH_MS, () => req.destroy(new Error(`no answer within ${FETCH_MS / 1000} s`)));
    req.on('error', (e) => reject(e));
    req.end();
  });
}

async function get(address: string, allowPrivate: boolean): Promise<Page> {
  let url = new URL(address);
  const deadline = Date.now() + FETCH_MS * 2;
  for (let hop = 0; hop < 6; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('only http and https addresses can be read');
    if (url.username || url.password) throw new Error('addresses with a user name or password in them are refused');
    if (Date.now() > deadline) throw new Error('the page took too long');
    const r = await getOnce(url, allowPrivate);
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.location) { url = new URL(r.headers.location, url); continue; }
    const ct = String(r.headers['content-type'] || '');
    return { status: r.status, type: ct.split(';')[0].trim().toLowerCase(), charset: (ct.match(/charset=["']?([\w-]+)/i) || [])[1] || 'utf-8', body: r.body, url: url.href };
  }
  throw new Error('too many redirects');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', middot: '·' };
const unescape = (s: string) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) => {
  if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch { return ' '; } }
  return ENTITIES[e.toLowerCase()] ?? m;
});

/** Reduce a page to readable text with headings, list marks and links kept. */
export function htmlToText(html: string, base: string): string {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  let s = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|template|iframe|head)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, inner: string) => {
    const label = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!label) return ' ';
    try { const u = new URL(unescape(href), base); return /^https?:$/.test(u.protocol) && u.href.length < 300 ? `[${label}](${u.href})` : label; } catch { return label; }
  });
  s = s.replace(/<h([1-6])\b[^>]*>/gi, (_m, n: string) => `\n\n${'#'.repeat(Math.min(Number(n), 4))} `).replace(/<li\b[^>]*>/gi, '\n- ').replace(/<(td|th)\b[^>]*>/gi, ' | ')
    .replace(/<\/?(p|div|section|article|header|footer|main|aside|nav|ul|ol|table|tr|blockquote|pre|form|h[1-6]|br|hr|figure|figcaption|details|summary|dl|dt|dd)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  s = unescape(s).replace(/[ \t\f\v ]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return title ? `Title: ${unescape(title).replace(/\s+/g, ' ').trim()}\n\n${s}` : s;
}

async function webFetch(args: Record<string, string>, ctx: ToolContext): Promise<ToolResult> {
  const address = (args.url || '').trim();
  if (!address) return fail('', 'no address was given');
  if (address.length > 2000) return fail(address.slice(0, 80) + '…', 'the address is too long');
  let page: Page;
  try { new URL(address); page = await get(address, !!ctx.allowPrivate); }
  catch (err) { return fail(address, err instanceof Error ? (err.message === 'Invalid URL' ? 'that is not a web address' : err.message) : String(err)); }
  if (page.status >= 400) return fail(address, `the site answered ${page.status}`);
  const readable = page.type.startsWith('text/') || /json|xml|javascript|csv/.test(page.type) || !page.type;
  if (!readable) return fail(address, `it is a ${page.type} file, which cannot be read yet`);
  let raw: string;
  try { raw = new TextDecoder(page.charset).decode(page.body); } catch { raw = page.body.toString('utf8'); }
  const text = page.type === 'text/html' || (!page.type && /<html/i.test(raw)) ? htmlToText(raw, page.url) : raw;
  if (!text.trim()) return fail(address, 'the page has no readable text (it may need a browser to show anything)');
  const w = window(text, Number(args.from) || 0, 'this page');
  const moved = page.url !== address ? `Final address after redirects: ${page.url}\n` : '';
  return { ok: true, arg: address, text: moved + w.text, note: `${size(text.length)}${w.cut ? ', read in part' : ''}`, origin: 'measured', sha256: sha(page.body) };
}

async function webSearch(args: Record<string, string>, ctx: ToolContext): Promise<ToolResult> {
  const query = (args.query || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!query) return fail('', 'no search words were given');
  if (!ctx.search) return fail(query, 'no hand on this machine can search the web. Open a known address with web.fetch instead');
  try {
    const text = (await ctx.search(query)).slice(0, 8000);
    return { ok: true, arg: query, text: `${text}\n[These results were relayed by a model and are not checked. Open a page with web.fetch before relying on what it says.]`, note: 'results relayed by a model, not checked', origin: 'model', sha256: null };
  } catch (err) { return fail(query, `the search did not work: ${err instanceof Error ? err.message : err}`); }
}

// ---- folders ----

const SYSTEM_DIRS = ['/etc', '/private/etc', '/System', '/Library', '/usr', '/bin', '/sbin', '/dev', '/proc', '/sys', '/boot', '/root', '/var/db', '/private/var/db', '/var/root', '/private/var/root'];
const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const hidden = (rel: string) => rel.split(path.sep).some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..');

/** Check a folder a person wants to connect, and return its real path. */
export function checkFolder(input: string, dataHome: string): string {
  let p = (input || '').trim();
  if (!p) throw new Refused('Give the full path of a folder.');
  if (p === '~' || p.startsWith('~/')) p = path.join(homedir(), p.slice(1));
  if (!path.isAbsolute(p)) throw new Refused('Give the full path of the folder, starting with / or ~.');
  let real: string;
  try { real = realpathSync(p); } catch { throw new Refused(`There is no folder at ${p} on this machine.`); }
  if (!statSync(real).isDirectory()) throw new Refused(`${real} is a file, not a folder.`);
  const home = realpathSync(homedir());
  let data = dataHome; try { data = realpathSync(dataHome); } catch { /* not created yet */ }
  if (real === path.parse(real).root || inside(real, home)) throw new Refused('That would open your whole home folder or more. Connect one folder inside it instead.');
  if (inside(real, data) || inside(data, real)) throw new Refused("That folder holds Reason's own data and cannot be connected.");
  if (hidden(real) || inside(path.join(home, 'Library'), real)) throw new Refused('Hidden and system folders cannot be connected: they hold keys and settings.');
  if (SYSTEM_DIRS.some((d) => inside(d, real))) throw new Refused('System folders cannot be connected.');
  return real;
}

/** Resolve a path a seat gave inside a connected folder. Symlinks and ".." cannot lead out of it. */
function resolveIn(root: string, rel: string): string {
  const target = path.resolve(root, (rel || '.').replace(/^\/+/, ''));
  if (!inside(root, target)) throw new Error('that path is outside the connected folder');
  if (hidden(path.relative(root, target))) throw new Error('hidden files and folders are not readable');
  let real: string;
  try { real = realpathSync(target); } catch { throw new Error('there is nothing at that path'); }
  if (!inside(root, real)) throw new Error('that path leads outside the connected folder');
  if (hidden(path.relative(root, real))) throw new Error('hidden files and folders are not readable');
  return real;
}

function folderOf(args: Record<string, string>, ctx: ToolContext): { name: string; path: string } {
  if (!ctx.folders.length) throw new Error('no folder is connected');
  const name = (args.folder || '').trim().toLowerCase();
  const f = name ? ctx.folders.find((x) => x.name.toLowerCase() === name) : ctx.folders.length === 1 ? ctx.folders[0] : undefined;
  if (!f) throw new Error(`say which folder: ${ctx.folders.map((x) => `"${x.name}"`).join(', ')}`);
  return f;
}

function isText(buf: Buffer): boolean { return !buf.subarray(0, 8000).includes(0); }

function filesList(args: Record<string, string>, ctx: ToolContext): ToolResult {
  const f = folderOf(args, ctx);
  const dir = resolveIn(f.path, args.path || '.');
  const shown = `${f.name}/${path.relative(f.path, dir)}`.replace(/\/$/, '') || f.name;
  if (!statSync(dir).isDirectory()) throw new Error('that is a file; read it with files.read');
  const rows: string[] = []; let more = 0;
  for (const name of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
    if (name.startsWith('.')) continue;
    let st; try { st = statSync(path.join(dir, name)); resolveIn(f.path, path.relative(f.path, path.join(dir, name))); } catch { continue; }
    if (rows.length >= 300) { more++; continue; }
    rows.push(st.isDirectory() ? `${name}/` : `${name}  (${st.size.toLocaleString()} bytes, changed ${st.mtime.toISOString().slice(0, 10)})`);
  }
  const text = rows.length ? rows.join('\n') + (more ? `\n[${more} more entries not shown]` : '') : '(empty)';
  return { ok: true, arg: shown, text, note: `${rows.length + more} ${rows.length + more === 1 ? 'entry' : 'entries'}`, origin: 'measured', sha256: null };
}

function filesRead(args: Record<string, string>, ctx: ToolContext): ToolResult {
  const f = folderOf(args, ctx);
  if (!args.path) throw new Error('say which file with path="..."');
  const file = resolveIn(f.path, args.path);
  const shown = `${f.name}/${path.relative(f.path, file)}`;
  const st = statSync(file);
  if (st.isDirectory()) throw new Error('that is a folder; list it with files.list');
  if (st.size > MAX_BYTES) return fail(shown, `the file is ${(st.size / 1e6).toFixed(1)} MB, more than can be read (3 MB)`);
  const buf = readFileSync(file);
  if (!isText(buf)) return fail(shown, 'it is not a text file (PDF, Office and image files cannot be read yet)');
  const text = buf.toString('utf8');
  const w = window(text, Number(args.from) || 0, 'this file');
  return { ok: true, arg: shown, text: w.text || '(the file is empty)', note: `${size(text.length)}${w.cut ? ', read in part' : ''}, changed ${st.mtime.toISOString().slice(0, 10)}`, origin: 'measured', sha256: sha(buf) };
}

function filesFind(args: Record<string, string>, ctx: ToolContext): ToolResult {
  const f = folderOf(args, ctx);
  const needle = (args.text || '').toLowerCase();
  if (needle.length < 2) throw new Error('give at least two characters to look for with text="..."');
  const start = resolveIn(f.path, args.path || '.');
  const hits: string[] = []; let files = 0, stopped = false;
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || stopped) return;
    let names: string[]; try { names = readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      if (stopped) return;
      if (name.startsWith('.') || name === 'node_modules') continue;
      const full = path.join(dir, name); const rel = path.relative(f.path, full);
      let st; try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue; // never followed in a search
      if (st.isDirectory()) { walk(full, depth + 1); continue; }
      if (!st.isFile()) continue;
      if (++files > 5000) { stopped = true; return; }
      if (name.toLowerCase().includes(needle)) hits.push(`${rel}: (file name)`);
      if (st.size > 1_000_000) continue;
      let buf: Buffer; try { buf = readFileSync(full); } catch { continue; }
      if (!isText(buf)) continue;
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length && hits.length < 60; i++) if (lines[i].toLowerCase().includes(needle)) hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      if (hits.length >= 60) { stopped = true; return; }
    }
  };
  if (statSync(start).isDirectory()) walk(start, 0); else throw new Error('search a folder, not a file');
  const text = hits.length ? hits.join('\n') + (stopped ? '\n[The search stopped early; narrow it with path="..." or a longer text.]' : '') : `Nothing in ${files} files contains "${args.text}".`;
  return { ok: true, arg: `"${args.text}" in ${f.name}`, text, note: `${hits.length} ${hits.length === 1 ? 'match' : 'matches'} in ${Math.min(files, 5000)} files${stopped ? ', stopped early' : ''}`, origin: 'measured', sha256: null };
}

/** The requests a seat may make with these connections, for its instructions. */
export function describeTools(ctx: ToolContext): string[] {
  const out: string[] = [];
  if (ctx.web) {
    if (ctx.search) out.push('<use tool="web.search" query="words to search for"/>  (results come through another model and are not checked: open a page before relying on it)');
    out.push('<use tool="web.fetch" url="https://full.address/of/a/page"/>  (the readable text of one public page)');
  }
  if (ctx.folders.length) {
    const names = ctx.folders.map((f) => `"${f.name}"`).join(', ');
    out.push(`<use tool="files.list" folder="Name" path="sub/folder"/>  (connected folders: ${names}; leave out path for the top)`);
    out.push('<use tool="files.find" folder="Name" text="words to look for"/>  (file names and lines of text files that contain it)');
    out.push('<use tool="files.read" folder="Name" path="sub/folder/file.md"/>  (a text file)');
  }
    for (const toolDesc of DynamicMcpRegistry.get().describeAllTools()) {
    out.push(toolDesc);
  }
  return out;
}

export async function runTool(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
  const arg = call.args.url || call.args.query || [call.args.folder, call.args.path || call.args.text].filter(Boolean).join('/') || '';
  try {
    if (call.tool === 'web.fetch' || call.tool === 'web.search') {
      if (!ctx.web) return fail(arg, 'the web is not connected in this workspace');
      return call.tool === 'web.fetch' ? await webFetch(call.args, ctx) : await webSearch(call.args, ctx);
    }
    if (call.tool === 'files.list') return filesList(call.args, ctx);
    if (call.tool === 'files.read') return filesRead(call.args, ctx);
    if (call.tool === 'files.find') return filesFind(call.args, ctx);
    if (call.tool.startsWith('mcp.')) {
      const mcpRes = await DynamicMcpRegistry.get().execute(call.tool, call.args);
      if (mcpRes) return mcpRes;
    }
    return fail(arg, `there is no tool called ${call.tool}`);
  } catch (err) {
    return fail(arg, err instanceof Error ? err.message : String(err));
  }
}
