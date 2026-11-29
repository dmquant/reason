// Artifacts: revision history, reading an earlier revision, restoring one, and what the web API lets a browser do with them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Kernel, Refused } from '../core/kernel.ts';
import { Auth } from '../core/auth.ts';
import { createServer } from '../core/server.ts';
import type { Hand } from '../core/hands.ts';

const TEMPLATE = { seats: [{ name: 'Chief of Staff', role: 'Routes', instructions: 'Help.' }, { name: 'Builder', role: 'Makes', instructions: 'Build.' }] };

function scripted(replies: string[]): Hand {
  return {
    name: 'scripted',
    async probe() { return { installed: true, version: 'test' }; },
    async run() { return replies.shift() ?? 'ok'; },
  };
}

/** Ann's Builder seat answers each message with the next scripted reply. */
async function setup(replies: string[]) {
  const home = mkdtempSync(path.join(tmpdir(), 'rsn-art-'));
  const kernel = new Kernel({ home, hands: [scripted(replies)] });
  const ann = kernel.addPerson('Ann', TEMPLATE);
  await kernel.start();
  const builder = [...kernel.state.seats.values()].filter((s) => s.person === ann.id)[1];
  const say = async (text: string) => { kernel.post(ann.id, { text, seat: builder.id }); await kernel.whenIdle(); };
  return { home, kernel, ann, builder, say };
}

const doc = (title: string, body: string) => `Done.\n<artifact title="${title}" kind="document">${body}</artifact>`;

test('every revision is kept and can be read back by number', async () => {
  const { kernel, ann, say } = await setup([doc('Plan', 'one'), doc('Plan', 'two'), doc('Plan', 'three')]);
  await say('a'); await say('b'); await say('c');
  const a = kernel.view(ann.id).artifacts[0];
  assert.equal(a.rev, 3);
  assert.deepEqual(a.revs.map((r) => r.rev), [1, 2, 3]);
  assert.deepEqual(a.revs.map((r) => [r.byName, r.hand, r.origin, r.restoredFrom]), Array(3).fill(['Builder', 'scripted', 'model', null]));
  assert.equal(new Set(a.revs.map((r) => r.sha256)).size, 3);
  assert.deepEqual([1, 2, 3].map((n) => kernel.readArtifact(ann.id, a.id, n).body), ['one', 'two', 'three']);
  assert.equal(kernel.readArtifact(ann.id, a.id).body, 'three');
  assert.equal(kernel.readArtifact(ann.id, a.id).revision.rev, 3);
});

test('a revision that does not exist is refused, whatever number is asked for', async () => {
  const { kernel, ann, say } = await setup([doc('Plan', 'one')]);
  await say('a');
  const id = kernel.view(ann.id).artifacts[0].id;
  for (const n of [0, 2, -1, 1.5, 99]) assert.throws(() => kernel.readArtifact(ann.id, id, n), Refused);
});

test('handing back identical content records no new revision', async () => {
  const { kernel, ann, say } = await setup([doc('Plan', 'same'), doc('Plan', 'same'), doc('Plan', 'changed')]);
  await say('a'); await say('b');
  let a = kernel.view(ann.id).artifacts[0];
  assert.equal(a.rev, 1);
  assert.equal(a.revs.length, 1);
  // the unchanged artifact is still attached to the reply, so the person can open it from there
  assert.deepEqual(kernel.view(ann.id).threads[0].messages.at(-1)!.artifacts, [a.id]);
  await say('c');
  a = kernel.view(ann.id).artifacts[0];
  assert.equal(a.rev, 2);
});

test('the same text as a different kind is a new revision, and each revision keeps its own kind', async () => {
  const { kernel, ann, say } = await setup([doc('Thing', '<h1>x</h1>'), 'Done.\n<artifact title="Thing" kind="page"><h1>x</h1></artifact>']);
  await say('a'); await say('b');
  const a = kernel.view(ann.id).artifacts[0];
  assert.deepEqual(a.revs.map((r) => r.kind), ['document', 'page']);
  assert.equal(kernel.readArtifact(ann.id, a.id, 1).revision.kind, 'document');
  assert.equal(a.kind, 'page');
});

test('revision history is rebuilt from the event log alone', async () => {
  const { kernel, ann, say, home } = await setup([doc('Plan', 'one'), doc('Plan', 'two')]);
  await say('a'); await say('b');
  const id = kernel.view(ann.id).artifacts[0].id;
  kernel.restore(ann.id, id, 1);
  const before = JSON.stringify(kernel.view(ann.id).artifacts);
  kernel.close();
  const again = new Kernel({ home, hands: [scripted([])] });
  assert.equal(JSON.stringify(again.view(ann.id).artifacts), before);
  assert.equal(again.readArtifact(ann.id, id, 2).body, 'two');
});

test('restoring an earlier revision adds a revision and removes none', async () => {
  const { kernel, ann, say, home } = await setup([doc('Plan', 'one'), doc('Plan', 'two')]);
  await say('a'); await say('b');
  const id = kernel.view(ann.id).artifacts[0].id;
  assert.equal(kernel.restore(ann.id, id, 1), 3);
  const a = kernel.view(ann.id).artifacts[0];
  assert.equal(a.rev, 3);
  assert.equal(a.byName, 'Ann');
  assert.equal(a.hand, null);
  assert.deepEqual(a.revs.map((r) => [r.rev, r.origin, r.restoredFrom]), [[1, 'model', null], [2, 'model', null], [3, 'person', 1]]);
  assert.equal(a.revs[2].sha256, a.revs[0].sha256);
  assert.deepEqual([1, 2, 3].map((n) => kernel.readArtifact(ann.id, id, n).body), ['one', 'two', 'one']);
  assert.deepEqual(readdirSync(path.join(home, 'people', ann.id, 'artifacts', id)).sort(), ['r1.md', 'r2.md', 'r3.md']);
  assert.throws(() => kernel.restore(ann.id, id, 3), /already the current/);
  assert.throws(() => kernel.restore(ann.id, id, 9), /no revision 9/);
});

test('after a restore the seat is shown the restored content and revises from there', async () => {
  const { kernel, ann, say, home } = await setup([doc('Plan', 'one'), doc('Plan', 'two'), doc('Plan', 'four')]);
  await say('a'); await say('b');
  const id = kernel.view(ann.id).artifacts[0].id;
  kernel.restore(ann.id, id, 1);
  await say('c');
  assert.equal(kernel.view(ann.id).artifacts[0].rev, 4);
  assert.equal(readFileSync(path.join(home, 'people', ann.id, 'artifacts', id, 'r4.md'), 'utf8'), 'four');
});

test('only the owner can restore, and earlier revisions follow the same sharing rule as the current one', async () => {
  const { kernel, ann, say } = await setup([doc('Plan', 'one'), doc('Plan', 'two')]);
  await say('a'); await say('b');
  const bob = kernel.addPerson('Bob', TEMPLATE);
  const id = kernel.view(ann.id).artifacts[0].id;
  assert.throws(() => kernel.readArtifact(bob.id, id, 1), Refused);
  assert.throws(() => kernel.restore(bob.id, id, 1), Refused);
  const room = kernel.openRoom(ann.id, 'Together', [bob.id]);
  kernel.share(ann.id, id, room.id);
  assert.equal(kernel.readArtifact(bob.id, id, 1).body, 'one');
  assert.equal(kernel.view(bob.id).artifacts[0].revs.length, 2);
  assert.throws(() => kernel.restore(bob.id, id, 1), /your own/);
  assert.equal(kernel.view(ann.id).artifacts[0].rev, 2);
});

test('a revision file is written whole: no partial or temporary file is left beside it', async () => {
  const { kernel, ann, say, home } = await setup([doc('Plan', 'x'.repeat(200_000)), doc('Plan', 'y')]);
  await say('a'); await say('b');
  const id = kernel.view(ann.id).artifacts[0].id;
  const dir = path.join(home, 'people', ann.id, 'artifacts', id);
  assert.deepEqual(readdirSync(dir).sort(), ['r1.md', 'r2.md']);
  assert.equal(readFileSync(path.join(dir, 'r1.md'), 'utf8').length, 200_000);
});

test('web API: earlier revisions, page source for comparing, restore, and refusals', async () => {
  const page = (b: string) => `Done.\n<artifact title="Site" kind="page"><!doctype html><h1>${b}</h1></artifact>`;
  const { kernel, ann, say, home } = await setup([doc('Plan', 'one'), doc('Plan', 'two'), page('first'), page('second')]);
  await say('a'); await say('b'); await say('c'); await say('d');
  const auth = new Auth(path.join(home, 'auth.json'));
  const server = createServer(kernel, auth);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ person: ann.id, passphrase: 'correct horse' }) });
    const headers = { 'content-type': 'application/json', cookie: login.headers.get('set-cookie')!.split(';')[0] };
    const get = (p: string) => fetch(base + p, { headers });
    const state = await (await get('/api/state')).json();
    const plan = state.artifacts.find((a: any) => a.title === 'Plan'), site = state.artifacts.find((a: any) => a.title === 'Site');
    assert.deepEqual(plan.revs.map((r: any) => r.rev), [1, 2]);

    assert.deepEqual(await (await get(`/api/artifacts/${plan.id}/content`)).json(), { id: plan.id, kind: 'document', rev: 2, text: 'two' });
    assert.deepEqual(await (await get(`/api/artifacts/${plan.id}/content?rev=1`)).json(), { id: plan.id, kind: 'document', rev: 1, text: 'one' });
    for (const bad of ['0', '3', 'x', '-1', '1.5', '1e1', '../r1']) assert.equal((await get(`/api/artifacts/${plan.id}/content?rev=${encodeURIComponent(bad)}`)).status, 400, bad);
    assert.equal((await fetch(base + `/api/artifacts/${plan.id}/content?rev=1`)).status, 401);

    // a page's HTML is only ever sent as text when asked for by name, and the rendered view stays sandboxed
    assert.equal((await (await get(`/api/artifacts/${site.id}/content?rev=1`)).json()).text, '');
    assert.match((await (await get(`/api/artifacts/${site.id}/content?rev=1&source=1`)).json()).text, /<h1>first<\/h1>/);
    const raw = await get(`/api/artifacts/${site.id}/raw?rev=1`);
    assert.match(await raw.text(), /<h1>first<\/h1>/);
    assert.match(raw.headers.get('content-security-policy')!, /^sandbox;/);
    assert.match(await (await get(`/api/artifacts/${site.id}/raw`)).text(), /<h1>second<\/h1>/);
    assert.equal((await get(`/api/artifacts/${plan.id}/raw?rev=1`)).status, 404);

    const post = (p: string, b: unknown, extra = {}) => fetch(base + p, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(b) });
    assert.equal((await post(`/api/artifacts/${plan.id}/restore`, { rev: 1 }, { origin: 'http://evil.example' })).status, 403);
    for (const bad of [{}, { rev: '1' }, { rev: 0 }, { rev: 1.5 }, { rev: 2 }, { rev: 7 }]) assert.equal((await post(`/api/artifacts/${plan.id}/restore`, bad)).status, 400, JSON.stringify(bad));
    const done = await post(`/api/artifacts/${plan.id}/restore`, { rev: 1 });
    assert.deepEqual(await done.json(), { rev: 3 });
    assert.deepEqual(await (await get(`/api/artifacts/${plan.id}/content`)).json(), { id: plan.id, kind: 'document', rev: 3, text: 'one' });
  } finally {
    server.close();
  }
});
