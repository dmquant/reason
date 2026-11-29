// The HTTP face of the kernel: a small JSON API, a change stream, and the shell page.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Kernel, Refused } from './kernel.ts';
import { Auth } from './auth.ts';

const SHELL = path.join(import.meta.dirname, '..', 'shell', 'index.html');
const TEMPLATE = path.join(import.meta.dirname, '..', 'templates', 'workspaces', 'starter', 'workspace.json');
export const loadTemplate = async (templateName = 'starter') => {
  const file = path.join(import.meta.dirname, '..', 'templates', 'workspaces', templateName, 'workspace.json');
  return JSON.parse(await readFile(file, 'utf8'));
};

const SHELL_CSP = "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; frame-src 'self'; base-uri 'none'; form-action 'none'";
// Pages written by a model are untrusted: no scripts, no network, no access to the shell's origin.
const PAGE_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";

class HttpError extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }

function cookie(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
}

async function body(req: http.IncomingMessage): Promise<any> {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'Send JSON.');
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) throw new HttpError(413, 'Too large.'); }
  try { return JSON.parse(raw || '{}'); } catch { throw new HttpError(400, 'That is not valid JSON.'); }
}

export function createServer(kernel: Kernel, auth: Auth): http.Server {
  const streams = new Set<http.ServerResponse>();
  kernel.subscribe((e) => { for (const res of streams) res.write(`data: ${e.seq}\n\n`); });
  const beat = setInterval(() => { for (const res of streams) res.write(': keep-alive\n\n'); }, 25000);
  const failures = new Map<string, number>();

  const server = http.createServer(async (req, res) => {
    const send = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url || '/', 'http://x');
      const p = url.pathname;
      const method = req.method || 'GET';

      // A page on another site must not be able to act with this browser's session.
      if (method !== 'GET' && method !== 'HEAD') {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Cross-site requests are refused.');
      }

      if (method === 'GET' && (p === '/' || p === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': SHELL_CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
        return res.end(await readFile(SHELL));
      }
      if (method === 'GET' && p === '/api/ping') return send(200, { ok: true, name: 'reason' });
      if (method === 'GET' && p === '/api/people') {
        return send(200, { people: [...kernel.state.people.values()].map((x) => ({ id: x.id, name: x.name, claimed: auth.claimed(x.id) })) });
      }
      if (method === 'POST' && p === '/api/login') {
        const b = await body(req);
        const person = kernel.state.people.get(String(b.person || ''));
        if (!person) throw new HttpError(404, 'Unknown person.');
        const fails = failures.get(person.id) || 0;
        if (fails) await new Promise((r) => setTimeout(r, Math.min(8000, 250 * 2 ** fails)));
        const r = auth.login(person.id, String(b.passphrase || ''));
        if ('error' in r) { failures.set(person.id, fails + 1); throw new HttpError(401, r.error); }
        failures.delete(person.id);
        return send(200, { ok: true }, { 'set-cookie': `rsn_session=${r.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000` });
      }

      const token = cookie(req, 'rsn_session');
      const me = auth.personFor(token);
      if (!me || !kernel.state.people.has(me)) throw new HttpError(401, 'Sign in first.');

      if (method === 'POST' && p === '/api/logout') {
        auth.logout(token);
        return send(200, { ok: true }, { 'set-cookie': 'rsn_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
      }
      if (method === 'GET' && p === '/api/state') return send(200, kernel.view(me));
      if (method === 'GET' && p === '/api/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.write(`data: ${kernel.state.events}\n\n`);
        streams.add(res);
        req.on('close', () => streams.delete(res));
        return;
      }
      if (method === 'POST' && p === '/api/messages') {
        const b = await body(req);
        return send(200, kernel.post(me, { thread: b.thread || null, text: String(b.text || ''), seat: b.seat || null }));
      }
      if (method === 'POST' && p === '/api/rooms') {
        const b = await body(req);
        const t = kernel.openRoom(me, String(b.title || ''), Array.isArray(b.members) ? b.members.map(String) : []);
        return send(200, { thread: t.id });
      }
      if (method === 'POST' && p === '/api/people') {
        if (!kernel.state.people.get(me)!.owner) throw new HttpError(403, 'Only the owner of this deployment can add people.');
        const b = await body(req);
        const person = kernel.addPerson(String(b.name || ''), await loadTemplate(b.template || 'starter'), { kind: 'person', id: me });
        return send(200, { person: person.id });
      }
      let m: RegExpMatchArray | null;
      if (method === 'POST' && (m = p.match(/^\/api\/approvals\/([\w]+)$/))) {
        const b = await body(req);
        if (b.decision !== 'grant' && b.decision !== 'decline') throw new HttpError(400, 'Decision must be grant or decline.');
        kernel.decide(me, m[1], b.decision);
        return send(200, { ok: true });
      }
      if (method === 'POST' && (m = p.match(/^\/api\/seats\/([\w]+)\/hand$/))) {
        const b = await body(req);
        kernel.setHand(me, m[1], String(b.hand || 'auto'));
        return send(200, { ok: true });
      }
      if (method === 'POST' && p === '/api/memory') {
        const b = await body(req);
        return send(200, { memory: kernel.remember(me, String(b.text || ''), b.seat ? String(b.seat) : null).id });
      }
      if (method === 'POST' && (m = p.match(/^\/api\/memory\/([\w]+)\/forget$/))) {
        kernel.forget(me, m[1]);
        return send(200, { ok: true });
      }
      if (method === 'POST' && p === '/api/connections') {
        const b = await body(req);
        return send(200, { connection: kernel.connect(me, { kind: b.kind, path: b.path }).id });
      }
      if (method === 'POST' && (m = p.match(/^\/api\/connections\/([\w]+)\/remove$/))) {
        kernel.disconnect(me, m[1]);
        return send(200, { ok: true });
      }
      if (method === 'POST' && p === '/api/schedules') {
        return send(200, { schedule: kernel.schedule(me, await body(req)).id });
      }
      if (method === 'POST' && (m = p.match(/^\/api\/schedules\/([\w]+)\/state$/))) {
        const b = await body(req);
        if (b.state !== 'on' && b.state !== 'paused' && b.state !== 'removed') throw new HttpError(400, 'State must be on, paused or removed.');
        kernel.setScheduleState(me, m[1], b.state);
        return send(200, { ok: true });
      }
      if (method === 'POST' && (m = p.match(/^\/api\/schedules\/([\w]+)\/run$/))) {
        return send(200, { task: kernel.runNow(me, m[1]) });
      }
      if (method === 'POST' && (m = p.match(/^\/api\/artifacts\/([\w]+)\/share$/))) {
        const b = await body(req);
        kernel.share(me, m[1], String(b.thread || ''));
        return send(200, { ok: true });
      }
      if (method === 'POST' && (m = p.match(/^\/api\/artifacts\/([\w]+)\/restore$/))) {
        const b = await body(req);
        if (!Number.isInteger(b.rev) || b.rev < 1) throw new HttpError(400, 'Say which revision to restore.');
        return send(200, { rev: kernel.restore(me, m[1], b.rev) });
      }
      // ?rev=N reads an earlier revision. ?source=1 also returns a page's HTML as text, for comparing revisions;
      // it is JSON, so nothing in it is rendered by the browser.
      if (method === 'GET' && (m = p.match(/^\/api\/artifacts\/([\w]+)\/(content|raw)$/))) {
        const q = url.searchParams.get('rev');
        if (q !== null && !/^[1-9]\d{0,8}$/.test(q)) throw new HttpError(400, 'A revision is a whole number from 1.');
        const { artifact, revision, body: text } = kernel.readArtifact(me, m[1], q === null ? undefined : Number(q));
        if (m[2] === 'content') return send(200, { id: artifact.id, kind: revision.kind, rev: revision.rev, text: revision.kind === 'document' || url.searchParams.get('source') === '1' ? text : '' });
        if (revision.kind !== 'page') throw new HttpError(404, 'Only pages have a raw view.');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': PAGE_CSP, 'x-content-type-options': 'nosniff' });
        return res.end(text);
      }
      throw new HttpError(404, 'Not found.');
    } catch (err) {
      if (res.headersSent) return res.end();
      if (err instanceof HttpError) return send(err.status, { error: err.message });
      if (err instanceof Refused) return send(400, { error: err.message });
      console.error(err);
      return send(500, { error: 'Something went wrong on the server.' });
    }
  });
  server.on('close', () => { clearInterval(beat); for (const res of streams) res.end(); });
  return server;
}
