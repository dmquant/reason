import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { Kernel, Refused } from '../core/kernel.ts';
import { parseReply } from '../core/protocol.ts';
import { checkFolder, htmlToText, isPrivateAddress, runTool } from '../core/tools.ts';
import { Auth } from '../core/auth.ts';
import { createServer } from '../core/server.ts';
import type { Hand } from '../core/hands.ts';

const TEMPLATE = { seats: [{ name: 'Chief of Staff', role: 'Routes', instructions: 'Help.' }, { name: 'Research', role: 'Reads', instructions: 'Read.' }] };
const tmp = (p = 'rsn-test-') => realpathSync(mkdtempSync(path.join(tmpdir(), p)));

function scripted(replies: (string | ((prompt: string) => string))[], opts: { name?: string; sealed?: boolean; search?: boolean } = {}): Hand & { prompts: string[] } {
  const hand: any = {
    name: opts.name || 'scripted', sealed: opts.sealed !== false, prompts: [] as string[],
    async probe() { return { installed: true, version: 'test' }; },
    async run(prompt: string) {
      hand.prompts.push(prompt);
      const next = replies.length > 1 ? replies.shift()! : replies[0] ?? 'ok';
      return typeof next === 'function' ? next(prompt) : next;
    },
  };
  if (opts.search) hand.search = async (q: string) => `Result | https://example.com/ | about ${q}`;
  return hand;
}

async function setup(replies: (string | ((p: string) => string))[], opts: { allowPrivate?: boolean; hands?: Hand[]; search?: boolean } = {}) {
  const home = tmp();
  const hand = scripted(replies, { search: opts.search });
  const kernel = new Kernel({ home, hands: opts.hands || [hand], allowPrivate: opts.allowPrivate });
  const ann = kernel.addPerson('Ann', TEMPLATE);
  await kernel.start();
  const seats = [...kernel.state.seats.values()].filter((s) => s.person === ann.id);
  return { home, hand, kernel, ann, cos: seats[0], research: seats[1] };
}

/** A folder with a few files, a hidden file, and a link that points out of it. */
function sampleFolder() {
  const outside = tmp('rsn-outside-');
  writeFileSync(path.join(outside, 'secret.txt'), 'the secret');
  const dir = path.join(tmp('rsn-folder-'), 'Notes');
  mkdirSync(path.join(dir, 'sub'), { recursive: true });
  writeFileSync(path.join(dir, 'plan.md'), '# Plan\n\nShip the Alpha release in March.\n');
  writeFileSync(path.join(dir, 'sub', 'numbers.csv'), 'item,value\nalpha,42\n');
  writeFileSync(path.join(dir, '.env'), 'TOKEN=abc');
  writeFileSync(path.join(dir, 'photo.bin'), Buffer.from([1, 2, 0, 3]));
  symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'));
  symlinkSync(outside, path.join(dir, 'away'));
  return { dir, outside };
}

function site(handler: http.RequestListener): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(server.address() as any).port}`, close: () => server.close() }));
  });
}

test('lookup requests are read from a reply, and an SVG <use> inside a page is left alone', () => {
  const r = parseReply('<use tool="web.fetch" url="https://example.com/a?b=1&c=2"/>\n<use tool="files.read" folder="Notes" path="plan.md"></use>');
  assert.deepEqual(r.uses, [{ tool: 'web.fetch', args: { url: 'https://example.com/a?b=1&c=2' } }, { tool: 'files.read', args: { folder: 'Notes', path: 'plan.md' } }]);
  assert.equal(r.text, '');
  const page = parseReply('Done.\n<artifact title="P" kind="page"><svg><use href="#a"/></svg></artifact>');
  assert.equal(page.uses.length, 0);
  assert.match(page.artifacts[0].body, /<use href="#a"\/>/);
  const typed = parseReply('<approval kind="folder" path="~/notes" title="Connect notes" />\n<approval kind="web" />');
  assert.deepEqual(typed.approvals.map((a) => [a.kind, a.path, a.title]), [['folder', '~/notes', 'Connect notes'], ['web', null, 'Connect the web']]);
});

test('addresses on this machine, the local network and Tailscale count as private', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '192.168.0.12', '172.20.0.1', '169.254.169.254', '100.101.102.103', '0.0.0.0', '::1', 'fe80::1', 'fd12::1', '::ffff:192.168.0.1', 'not-an-ip']) assert.equal(isPrivateAddress(a), true, a);
  for (const a of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPrivateAddress(a), false, a);
});

test('a page is reduced to text with headings and links, and scripts removed', () => {
  const t = htmlToText('<html><head><title>T &amp; U</title><script>evil()</script></head><body><h1>Head</h1><p>One <a href="/x">link</a>.</p><ul><li>a</li><li>b</li></ul><script>more()</script></body></html>', 'https://example.com/dir/');
  assert.match(t, /^Title: T & U/);
  assert.match(t, /# Head/);
  assert.match(t, /One \[link\]\(https:\/\/example\.com\/x\)\./);
  assert.match(t, /- a\n- b/);
  assert.doesNotMatch(t, /evil|more\(\)/);
});

test('folders that would open too much are refused', () => {
  const data = tmp();
  const ok = tmp('rsn-ok-');
  assert.equal(checkFolder(ok, data), ok);
  for (const bad of ['', 'relative/path', '/', '~', homedir(), path.dirname(homedir()), '~/.ssh', '~/Library', '/etc', data, path.join(ok, 'missing')]) {
    assert.throws(() => checkFolder(bad, data), Refused, bad);
  }
  mkdirSync(path.join(ok, 'inner'));
  assert.throws(() => checkFolder(ok, path.join(ok, 'inner')), Refused); // a folder that contains Reason's data
});

test('files are read only inside a connected folder', async () => {
  const { dir } = sampleFolder();
  const ctx = { web: false, folders: [{ name: 'Notes', path: dir }] };
  const list = await runTool({ tool: 'files.list', args: {} }, ctx);
  assert.equal(list.ok, true);
  assert.match(list.text, /plan\.md/);
  assert.match(list.text, /sub\//);
  assert.doesNotMatch(list.text, /\.env|link\.txt|away/); // hidden files and links that lead out are not shown

  const read = await runTool({ tool: 'files.read', args: { folder: 'notes', path: 'plan.md' } }, ctx);
  assert.equal(read.ok, true);
  assert.match(read.text, /Alpha release in March/);
  assert.equal(read.origin, 'measured');
  assert.match(read.sha256!, /^[0-9a-f]{64}$/);

  const find = await runTool({ tool: 'files.find', args: { text: 'ALPHA' } }, ctx);
  assert.match(find.text, /plan\.md:3:/);
  assert.match(find.text, /sub\/numbers\.csv:2:/);
  assert.doesNotMatch(find.text, /secret/);

  for (const p of ['../', '../../etc/passwd', '/etc/passwd', 'link.txt', 'away/secret.txt', '.env', 'sub/../../x']) {
    const r = await runTool({ tool: 'files.read', args: { path: p } }, ctx);
    assert.equal(r.ok, false, p);
    assert.doesNotMatch(r.text, /the secret|TOKEN|root:/, p);
  }
  assert.match((await runTool({ tool: 'files.read', args: { path: 'photo.bin' } }, ctx)).note, /not a text file/);
  assert.equal((await runTool({ tool: 'files.read', args: { folder: 'Other', path: 'plan.md' } }, ctx)).ok, false);
  assert.equal((await runTool({ tool: 'web.fetch', args: { url: 'https://example.com/' } }, ctx)).ok, false); // web not connected
  assert.equal((await runTool({ tool: 'shell.run', args: { cmd: 'ls' } }, ctx)).ok, false);
});

test('with nothing connected a seat has no lookups, and a request for one does nothing', async () => {
  const { kernel, ann, cos, hand } = await setup(['<use tool="web.fetch" url="https://example.com/"/>']);
  kernel.post(ann.id, { text: 'Look it up', seat: cos.id });
  await kernel.whenIdle();
  assert.equal(hand.prompts.length, 1);
  assert.match(hand.prompts[0], /You have no tools, files or network/);
  assert.match(hand.prompts[0], /<approval kind="web"/);
  assert.match(hand.prompts[0], /<approval kind="folder"/);
  const msgs = kernel.view(ann.id).threads[0].messages;
  assert.match(msgs[1].text, /nothing I can use is connected/);
  assert.deepEqual(msgs[1].sources, []);
});

test('a seat reads a web page through Reason, and the lookup is recorded as a source', async () => {
  const web = await site((req, res) => {
    if (req.url === '/moved') { res.writeHead(302, { location: '/page' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>Rates</title></head><body><h1>Rates</h1><p>The rate is 3.5 per cent.</p></body></html>');
  });
  const { kernel, ann, cos, hand, home } = await setup([`<use tool="web.fetch" url="${web.url}/moved"/>`, 'The rate is 3.5 per cent, according to the page.'], { allowPrivate: true });
  kernel.connect(ann.id, { kind: 'web' });
  assert.throws(() => kernel.connect(ann.id, { kind: 'web' }), Refused);
  const r = kernel.post(ann.id, { text: 'What is the rate?', seat: cos.id });
  await kernel.whenIdle();
  web.close();
  assert.equal(hand.prompts.length, 2);
  assert.match(hand.prompts[0], /<use tool="web\.fetch"/);
  assert.doesNotMatch(hand.prompts[0], /web\.search/); // this hand cannot search
  assert.doesNotMatch(hand.prompts[0], /files\.list/);
  assert.match(hand.prompts[1], /Results of the lookups/);
  assert.match(hand.prompts[1], /The rate is 3\.5 per cent\./);
  assert.match(hand.prompts[1], /Final address after redirects/);
  const m = kernel.view(ann.id).threads[0].messages[1];
  assert.equal(m.text, 'The rate is 3.5 per cent, according to the page.');
  assert.deepEqual(m.sources.map((s) => [s.tool, s.ok, s.origin]), [['web.fetch', true, 'measured']]);
  const used = kernel.log.all().filter((e) => e.type === 'tool.used');
  assert.equal(used.length, 1);
  assert.equal(used[0].origin, 'measured');
  assert.match(used[0].data.sha256, /^[0-9a-f]{64}$/);
  assert.equal(kernel.state.tasks.get(r.task!)!.lookups, 1);
  kernel.close();
  const again = new Kernel({ home, hands: [] });
  assert.equal(again.view(ann.id).threads[0].messages[1].sources.length, 1);
  assert.equal(again.view(ann.id).connections.length, 1);
  again.close();
});

test('a web connection never reaches this machine or the local network', async () => {
  let hits = 0;
  const web = await site((_req, res) => { hits++; res.end('private page'); });
  const port = new URL(web.url).port;
  const asks = [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::1]:${port}/`, 'http://192.168.0.1/', 'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd', 'http://user:pw@example.com/'];
  const { kernel, ann, cos, hand } = await setup([asks.slice(0, 4).map((u) => `<use tool="web.fetch" url="${u}"/>`).join('\n'), asks.slice(4).map((u) => `<use tool="web.fetch" url="${u}"/>`).join('\n'), 'I could not read any of them.']);
  kernel.connect(ann.id, { kind: 'web' });
  kernel.post(ann.id, { text: 'Read my router page', seat: cos.id });
  await kernel.whenIdle();
  web.close();
  assert.equal(hits, 0);
  const m = kernel.view(ann.id).threads[0].messages[1];
  assert.equal(m.sources.length, asks.length);
  assert.ok(m.sources.every((s) => !s.ok), JSON.stringify(m.sources));
  assert.doesNotMatch(hand.prompts[2], /private page|root:/);
});

test('search goes through a hand that can search and is marked as relayed by a model', async () => {
  const { kernel, ann, cos, hand } = await setup(['<use tool="web.search" query="mas policy"/>', 'Found one result.'], { search: true });
  kernel.connect(ann.id, { kind: 'web' });
  kernel.post(ann.id, { text: 'Search', seat: cos.id });
  await kernel.whenIdle();
  assert.match(hand.prompts[0], /web\.search/);
  assert.match(hand.prompts[1], /about mas policy/);
  assert.match(hand.prompts[1], /relayed by a model and are not checked/);
  assert.equal(kernel.view(ann.id).threads[0].messages[1].sources[0].origin, 'model');
});

test('granting a web request connects the web and the seat carries on', async () => {
  const { kernel, ann, cos, hand } = await setup(['I need the web for that.\n<approval kind="web" title="Connect the web" connects="Everything" access="Full control" used-by="Me" />', 'Now I can look it up.']);
  const r = kernel.post(ann.id, { text: 'What happened today?', seat: cos.id });
  await kernel.whenIdle();
  let v = kernel.view(ann.id);
  const card = v.approvals[0];
  // The card says what Reason will connect, not what the model wrote.
  assert.equal(card.connects, 'The public web');
  assert.match(card.access, /^Read only/);
  assert.doesNotMatch(card.access + card.usedBy, /Full control|^Me$/);
  assert.equal(v.connections.length, 0);
  kernel.decide(ann.id, card.id, 'grant');
  await kernel.whenIdle();
  v = kernel.view(ann.id);
  assert.deepEqual(v.connections.map((c) => [c.kind, c.asked]), [['web', true]]);
  const msgs = v.threads.find((t) => t.id === r.thread)!.messages;
  assert.match(msgs[2].text, /You granted "Connect the web"/);
  assert.equal(msgs[3].text, 'Now I can look it up.');
  assert.match(hand.prompts[1], /<use tool="web\.fetch"/);
  assert.doesNotMatch(hand.prompts[1], /<approval kind="web"/); // already connected, so not offered again
  assert.throws(() => kernel.decide(ann.id, card.id, 'grant'), Refused);
});

test('declining connects nothing, and a request Reason cannot connect is only recorded', async () => {
  const { kernel, ann, cos } = await setup(['<approval kind="web" />\n<approval title="Connect calendar" connects="Calendar" access="Read" used-by="Me" />']);
  kernel.post(ann.id, { text: 'Hi', seat: cos.id });
  await kernel.whenIdle();
  const [web, cal] = kernel.view(ann.id).approvals;
  kernel.decide(ann.id, web.id, 'decline');
  kernel.decide(ann.id, cal.id, 'grant');
  await kernel.whenIdle();
  const v = kernel.view(ann.id);
  assert.equal(v.connections.length, 0);
  assert.match(v.threads[0].messages.at(-1)!.text, /nothing has been connected/);
});

test('a folder is connected by its owner, read by a seat, and gone once disconnected', async () => {
  const { dir } = sampleFolder();
  const { kernel, ann, cos, hand } = await setup(['<use tool="files.find" folder="Notes" text="release"/>\n<use tool="files.read" folder="Notes" path="../../etc/passwd"/>', 'The plan says March (Notes/plan.md).', 'No folder now.']);
  const c = kernel.connect(ann.id, { kind: 'folder', path: dir });
  assert.equal(c.name, 'Notes');
  assert.throws(() => kernel.connect(ann.id, { kind: 'folder', path: dir }), /already connected/);
  assert.throws(() => kernel.connect(ann.id, { kind: 'folder', path: homedir() }), Refused);
  assert.throws(() => kernel.connect(ann.id, { kind: 'calendar' }), Refused);
  kernel.post(ann.id, { text: 'When is the release?', seat: cos.id });
  await kernel.whenIdle();
  assert.match(hand.prompts[0], /connected folders: "Notes"/);
  assert.match(hand.prompts[1], /plan\.md:3: Ship the Alpha release in March\./);
  const m = kernel.view(ann.id).threads[0].messages[1];
  assert.deepEqual(m.sources.map((s) => s.ok), [true, false]);
  kernel.disconnect(ann.id, c.id);
  assert.throws(() => kernel.disconnect(ann.id, c.id), Refused);
  kernel.post(ann.id, { text: 'Again?', seat: cos.id });
  await kernel.whenIdle();
  assert.match(hand.prompts[2], /You have no tools, files or network/);
});

test('only the owner can connect folders, and a seat cannot ask for one that is refused', async () => {
  const { dir } = sampleFolder();
  const { kernel, ann, cos } = await setup(['<approval kind="folder" path="~/.ssh" title="Connect keys" />', `<approval kind="folder" path="${dir}" title="Connect notes" />`]);
  const bob = kernel.addPerson('Bob', TEMPLATE);
  const bobSeat = [...kernel.state.seats.values()].find((s) => s.person === bob.id)!;
  assert.throws(() => kernel.connect(bob.id, { kind: 'folder', path: dir }), /Only the owner/);
  kernel.connect(bob.id, { kind: 'web' }); // the web is each person's own choice
  kernel.post(ann.id, { text: 'Read my keys', seat: cos.id });
  await kernel.whenIdle();
  let v = kernel.view(ann.id);
  assert.equal(v.approvals.length, 0);
  assert.match(v.threads[0].messages.at(-1)!.text, /could not be offered: Hidden and system folders/);
  kernel.post(bob.id, { text: 'Read the notes', seat: bobSeat.id });
  await kernel.whenIdle();
  const vb = kernel.view(bob.id);
  assert.equal(vb.approvals.length, 0);
  assert.match(vb.threads[0].messages.at(-1)!.text, /Only the owner/);
  // One person's connections are not another's.
  assert.equal(kernel.view(ann.id).connections.length, 0);
  assert.throws(() => kernel.disconnect(ann.id, vb.connections[0].id), Refused);
});

test('connections are not used in a shared room', async () => {
  const { dir } = sampleFolder();
  const { kernel, ann, cos, hand } = await setup(['<use tool="files.read" folder="Notes" path="plan.md"/>']);
  const bob = kernel.addPerson('Bob', TEMPLATE);
  kernel.connect(ann.id, { kind: 'folder', path: dir });
  kernel.connect(ann.id, { kind: 'web' });
  const room = kernel.openRoom(ann.id, 'Shared', [bob.id]);
  kernel.post(ann.id, { thread: room.id, text: 'Read my plan to Bob', seat: cos.id });
  await kernel.whenIdle();
  assert.equal(hand.prompts.length, 1);
  assert.doesNotMatch(hand.prompts[0], /<use tool=/);
  assert.match(hand.prompts[0], /connections are private to a workspace/);
  const m = kernel.view(bob.id).threads[0].messages.at(-1)!;
  assert.doesNotMatch(m.text, /Alpha/);
  assert.deepEqual(m.sources, []);
});

test('a hand that can read the machine on its own is not given connections, and auto prefers one that can use them', async () => {
  const open = scripted(['<use tool="web.fetch" url="https://example.com/"/>'], { name: 'open', sealed: false });
  const sealed = scripted(['Sealed answer.'], { name: 'sealed' });
  const { kernel, ann, cos, research } = await setup([], { hands: [open, sealed] });
  kernel.post(ann.id, { text: 'Before', seat: cos.id });
  await kernel.whenIdle();
  assert.equal(open.prompts.length, 1); // nothing connected: the first hand is used as before
  kernel.connect(ann.id, { kind: 'web' });
  kernel.post(ann.id, { text: 'After', seat: cos.id });
  await kernel.whenIdle();
  assert.equal(sealed.prompts.length, 1);
  assert.match(sealed.prompts[0], /<use tool="web\.fetch"/);
  kernel.setHand(ann.id, research.id, 'open');
  kernel.post(ann.id, { text: 'Pinned', seat: research.id });
  await kernel.whenIdle();
  assert.equal(open.prompts.length, 2);
  assert.doesNotMatch(open.prompts[1], /<use tool=/);
  assert.match(open.prompts[1], /open hand you are thinking with can read this machine's files on its own/);
  assert.equal(kernel.log.all().filter((e) => e.type === 'tool.used').length, 0);
  assert.deepEqual(kernel.view(ann.id).health.hands.map((h) => [h.name, h.sealed]), [['open', false], ['sealed', true]]);
});

test('a seat that keeps asking is stopped after a fixed number of rounds', async () => {
  const { dir } = sampleFolder();
  const many = Array.from({ length: 9 }, () => '<use tool="files.list" folder="Notes"/>').join('\n');
  const { kernel, ann, cos, hand } = await setup([many]);
  kernel.connect(ann.id, { kind: 'folder', path: dir });
  kernel.post(ann.id, { text: 'Loop', seat: cos.id });
  await kernel.whenIdle();
  assert.equal(hand.prompts.length, 6); // the first ask, then five rounds of results
  assert.match(hand.prompts[5], /No more lookups can be made/);
  const m = kernel.view(ann.id).threads[0].messages[1];
  assert.equal(m.sources.length, 20); // four a round, five rounds
  assert.match(m.text, /used every lookup this turn allows/);
  assert.equal(kernel.view(ann.id).tasks[0].state, 'done');
});

test('a scheduled run uses the connections too', async () => {
  const { dir } = sampleFolder();
  const { kernel, ann, cos, hand } = await setup(['<use tool="files.read" folder="Notes" path="plan.md"/>', 'Still March.']);
  kernel.connect(ann.id, { kind: 'folder', path: dir });
  const s = kernel.schedule(ann.id, { seat: cos.id, title: 'Check plan', prompt: 'Read the plan and say when the release is.', every: '1h' });
  kernel.runNow(ann.id, s.id);
  await kernel.whenIdle();
  assert.match(hand.prompts[1], /Alpha release in March/);
  assert.equal(kernel.view(ann.id).threads[0].messages.at(-1)!.sources.length, 1);
});

test('connections over HTTP need a session and follow the same rules', async () => {
  const { kernel, ann, home } = await setup(['ok']);
  const auth = new Auth(path.join(home, 'auth.json'));
  const server = createServer(kernel, auth);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (p: string, b: unknown, cookie = '') => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(b) });
  assert.equal((await post('/api/connections', { kind: 'web' })).status, 401);
  const login = await post('/api/login', { person: ann.id, passphrase: 'correct horse battery' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const made = await post('/api/connections', { kind: 'web' }, cookie);
  assert.equal(made.status, 200);
  const { connection } = await made.json() as any;
  const bad = await post('/api/connections', { kind: 'folder', path: '~/.ssh' }, cookie);
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as any).error, /Hidden and system folders/);
  const state = await (await fetch(base + '/api/state', { headers: { cookie } })).json() as any;
  assert.deepEqual(state.connections.map((c: any) => c.kind), ['web']);
  assert.equal((await post(`/api/connections/${connection}/remove`, {}, cookie)).status, 200);
  assert.equal(kernel.view(ann.id).connections.length, 0);
  server.close();
});
