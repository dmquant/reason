import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Kernel, Refused } from '../core/kernel.ts';
import { parseReply } from '../core/protocol.ts';
import { describe, nextAfter, parseCadence, stamp } from '../core/cadence.ts';
import { Auth } from '../core/auth.ts';
import { createServer } from '../core/server.ts';
import type { Hand } from '../core/hands.ts';

const TEMPLATE = { seats: [{ name: 'Chief of Staff', role: 'Routes', instructions: 'Help.' }, { name: 'Builder', role: 'Makes', instructions: 'Build.' }] };
const tmp = () => mkdtempSync(path.join(tmpdir(), 'rsn-test-'));

/** A hand whose replies the test scripts, and which records what it was asked. */
function scripted(replies: (string | Error)[], delayMs = 0): Hand & { prompts: string[]; active: number; maxActive: number } {
  const hand = {
    name: 'scripted', prompts: [] as string[], active: 0, maxActive: 0,
    async probe() { return { installed: true, version: 'test' }; },
    async run(prompt: string) {
      hand.prompts.push(prompt);
      hand.active++; hand.maxActive = Math.max(hand.maxActive, hand.active);
      await new Promise((r) => setTimeout(r, delayMs));
      hand.active--;
      const next = replies.shift() ?? 'ok';
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return hand;
}

async function setup(replies: (string | Error)[], delayMs = 0) {
  const home = tmp();
  const hand = scripted(replies, delayMs);
  const kernel = new Kernel({ home, hands: [hand] });
  const ann = kernel.addPerson('Ann', TEMPLATE);
  await kernel.start();
  const seats = [...kernel.state.seats.values()].filter((s) => s.person === ann.id);
  return { home, hand, kernel, ann, cos: seats[0], builder: seats[1] };
}

test('a message to a seat becomes a task and the seat answers in the thread', async () => {
  const { kernel, ann, cos, hand } = await setup(['Hello Ann.']);
  const r = kernel.post(ann.id, { text: 'Hi there', seat: cos.id });
  assert.equal(kernel.seatStatus(cos), 'working');
  await kernel.whenIdle();
  const v = kernel.view(ann.id);
  assert.deepEqual(v.threads[0].messages.map((m) => [m.from.kind, m.text, m.origin]), [['person', 'Hi there', 'person'], ['seat', 'Hello Ann.', 'model']]);
  assert.equal(v.tasks[0].state, 'done');
  assert.equal(v.tasks[0].hand, 'scripted');
  assert.equal(v.threads[0].id, r.thread);
  assert.match(hand.prompts[0], /You are Chief of Staff/);
  assert.match(hand.prompts[0], /\[Ann\] Hi there/);
  assert.equal(kernel.seatStatus(cos), 'idle');
});

test('state is rebuilt from the event log alone', async () => {
  const { kernel, ann, cos, home } = await setup(['One.']);
  kernel.post(ann.id, { text: 'First', seat: cos.id });
  await kernel.whenIdle();
  const before = JSON.stringify(kernel.view(ann.id).threads);
  kernel.close();
  const again = new Kernel({ home, hands: [scripted([])] });
  assert.equal(JSON.stringify(again.view(ann.id).threads), before);
});

test('the event log refuses edits and deletions', async () => {
  const { kernel } = await setup([]);
  assert.throws(() => kernel.log.rawExec("UPDATE events SET type = 'x'"), /append-only/);
  assert.throws(() => kernel.log.rawExec('DELETE FROM events'), /append-only/);
});

test('artifacts are saved as files with revisions and removed from the chat text', async () => {
  const { kernel, ann, builder, home } = await setup([
    'Here is the plan.\n<artifact title="Trip plan" kind="document">\n# Trip\n\n```\ncode\n```\n</artifact>',
    'Updated.\n<artifact title="trip plan">\n# Trip v2\n</artifact>',
  ]);
  const { thread } = kernel.post(ann.id, { text: 'Plan the trip', seat: builder.id });
  await kernel.whenIdle();
  kernel.post(ann.id, { thread, text: 'Revise it', seat: builder.id });
  await kernel.whenIdle();
  const v = kernel.view(ann.id);
  assert.equal(v.artifacts.length, 1);
  assert.equal(v.artifacts[0].rev, 2);
  assert.equal(v.artifacts[0].title, 'Trip plan');
  assert.equal(v.threads[0].messages[1].text, 'Here is the plan.');
  assert.deepEqual(v.threads[0].messages[1].artifacts, [v.artifacts[0].id]);
  assert.equal(kernel.readArtifact(ann.id, v.artifacts[0].id).body, '# Trip v2');
  assert.match(readFileSync(path.join(home, 'people', ann.id, 'artifacts', v.artifacts[0].id, 'r1.md'), 'utf8'), /```\ncode\n```/);
});

test('the second turn shows the seat the current artifact', async () => {
  const { kernel, ann, builder, hand } = await setup(['<artifact title="Notes">alpha-content</artifact>', 'ok']);
  const { thread } = kernel.post(ann.id, { text: 'Write notes', seat: builder.id });
  await kernel.whenIdle();
  kernel.post(ann.id, { thread, text: 'Change them', seat: builder.id });
  await kernel.whenIdle();
  assert.match(hand.prompts[1], /alpha-content/);
});

test('an approval request becomes a card that only its owner can decide, once', async () => {
  const { kernel, ann, cos } = await setup(['I need access.\n<approval title="Connect calendar" connects="Your calendar" access="Read events only" used-by="Chief of Staff" />']);
  const bob = kernel.addPerson('Bob', TEMPLATE);
  kernel.post(ann.id, { text: 'Connect my calendar', seat: cos.id });
  await kernel.whenIdle();
  const a = kernel.view(ann.id).approvals[0];
  assert.equal(a.state, 'ask');
  assert.equal(a.access, 'Read events only');
  assert.equal(kernel.seatStatus(cos), 'needs');
  assert.throws(() => kernel.decide(bob.id, a.id, 'grant'), Refused);
  kernel.decide(ann.id, a.id, 'grant');
  assert.equal(kernel.view(ann.id).approvals[0].state, 'granted');
  assert.throws(() => kernel.decide(ann.id, a.id, 'decline'), Refused);
  assert.match(kernel.view(ann.id).threads[0].messages.at(-1)!.text, /nothing has been connected/);
});

test('each seat works on one task at a time, and different seats work in parallel', async () => {
  const { kernel, ann, cos, builder, hand } = await setup(['a', 'b', 'c'], 40);
  kernel.post(ann.id, { text: 'one', seat: cos.id });
  kernel.post(ann.id, { text: 'two', seat: cos.id });
  assert.equal([...kernel.state.tasks.values()].filter((t) => t.state === 'running').length, 1);
  kernel.post(ann.id, { text: 'three', seat: builder.id });
  assert.equal([...kernel.state.tasks.values()].filter((t) => t.state === 'running').length, 2);
  await kernel.whenIdle();
  assert.equal(hand.maxActive, 2);
  assert.equal([...kernel.state.tasks.values()].filter((t) => t.state === 'done').length, 3);
});

test('a failing hand is reported in the thread and on the health page, not hidden', async () => {
  const { kernel, ann, cos } = await setup([new Error('model not supported')]);
  kernel.post(ann.id, { text: 'hello', seat: cos.id });
  await kernel.whenIdle();
  const v = kernel.view(ann.id);
  assert.equal(v.tasks[0].state, 'failed');
  assert.match(v.threads[0].messages.at(-1)!.text, /could not answer \(hand: scripted\): model not supported/);
  assert.equal(v.threads[0].messages.at(-1)!.from.kind, 'system');
  assert.equal(v.health.hands[0].lastRun, 'failed');
  assert.equal(v.health.tasks.failedLastDay, 1);
});

test('a task cut off by a restart is closed as failed when the system starts again', async () => {
  const { kernel, ann, cos, home } = await setup(['never'], 1500);
  kernel.post(ann.id, { text: 'slow', seat: cos.id });
  await new Promise((r) => setTimeout(r, 20));
  // Simulate a crash: a new kernel opens the same log while the task is still marked running.
  const again = new Kernel({ home, hands: [scripted([])] });
  await again.start();
  const v = again.view(ann.id);
  assert.equal(v.tasks[0].state, 'failed');
  assert.equal(v.tasks[0].error, 'Interrupted by a restart');
  assert.match(v.threads[0].messages.at(-1)!.text, /interrupted by a restart/);
});

test('people see only their own threads, seats and artifacts until something is shared into a room', async () => {
  const { kernel, ann, builder } = await setup(['<artifact title="Private notes">secret</artifact>']);
  const bob = kernel.addPerson('Bob', TEMPLATE);
  kernel.post(ann.id, { text: 'Write notes', seat: builder.id });
  await kernel.whenIdle();
  const aid = kernel.view(ann.id).artifacts[0].id;
  assert.equal(kernel.view(bob.id).threads.length, 0);
  assert.equal(kernel.view(bob.id).artifacts.length, 0);
  assert.equal(kernel.view(bob.id).seats.length, 2);
  assert.throws(() => kernel.readArtifact(bob.id, aid), Refused);
  assert.throws(() => kernel.post(bob.id, { thread: kernel.view(ann.id).threads[0].id, text: 'hi' }), Refused);
  assert.throws(() => kernel.post(bob.id, { text: 'hi', seat: builder.id }), Refused);
  const room = kernel.openRoom(ann.id, 'Family', [bob.id]);
  kernel.share(ann.id, aid, room.id);
  assert.equal(kernel.readArtifact(bob.id, aid).body, 'secret');
  assert.equal(kernel.view(bob.id).threads[0].title, 'Family');
  assert.throws(() => kernel.share(bob.id, aid, room.id), Refused);
  kernel.post(bob.id, { thread: room.id, text: 'Thanks' });
  assert.equal(kernel.view(ann.id).threads[0].messages.at(-1)!.name, 'Bob');
});

test('reply parsing ignores malformed blocks and keeps ordinary text', () => {
  const r = parseReply('Text <b>kept</b>.\n<artifact title="A" kind="page"><h1>x</h1></artifact>\n<approval connects="x"/>\n<artifact title="Empty"></artifact>');
  assert.equal(r.artifacts.length, 1);
  assert.equal(r.artifacts[0].kind, 'page');
  assert.equal(r.approvals.length, 0);
  assert.equal(r.text, 'Text <b>kept</b>.');
});

test('sign-in: first use sets the passphrase, later use must match, and the API is closed without it', async () => {
  const { kernel, ann, home } = await setup(['Hi.']);
  const auth = new Auth(path.join(home, 'auth.json'));
  const server = createServer(kernel, auth);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const json = { 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(base + '/api/state')).status, 401);
    const people = await (await fetch(base + '/api/people')).json();
    assert.deepEqual(people.people, [{ id: ann.id, name: 'Ann', claimed: false }]);
    assert.equal((await fetch(base + '/api/login', { method: 'POST', headers: json, body: JSON.stringify({ person: ann.id, passphrase: 'short' }) })).status, 401);
    const ok = await fetch(base + '/api/login', { method: 'POST', headers: json, body: JSON.stringify({ person: ann.id, passphrase: 'correct horse' }) });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await fetch(base + '/api/login', { method: 'POST', headers: json, body: JSON.stringify({ person: ann.id, passphrase: 'wrong horse!' }) })).status, 401);
    const state = await (await fetch(base + '/api/state', { headers: { cookie } })).json();
    assert.equal(state.me.name, 'Ann');
    assert.equal((await fetch(base + '/api/messages', { method: 'POST', headers: { ...json, cookie, origin: 'http://evil.example' }, body: JSON.stringify({ text: 'x' }) })).status, 403);
    const sent = await fetch(base + '/api/messages', { method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ text: 'Hello', seat: state.seats[0].id }) });
    assert.equal(sent.status, 200);
    await kernel.whenIdle();
    const after = await (await fetch(base + '/api/state', { headers: { cookie } })).json();
    assert.equal(after.threads[0].messages[1].text, 'Hi.');
    const page = await fetch(base + '/');
    assert.match(await page.text(), /<title>Reason<\/title>/);
    assert.equal((await fetch(base + '/api/logout', { method: 'POST', headers: { ...json, cookie }, body: '{}' })).status, 200);
    assert.equal((await fetch(base + '/api/state', { headers: { cookie } })).status, 401);
  } finally {
    server.close();
  }
});

// ---- memory ----

test('a note the person keeps is shown to seats in later threads, with where it came from', async () => {
  const { kernel, ann, cos, builder, hand } = await setup(['ok', 'ok', 'ok']);
  kernel.remember(ann.id, 'Ann prefers tables to long text');
  kernel.remember(ann.id, 'Use British spelling', builder.id);
  kernel.post(ann.id, { text: 'Hello', seat: cos.id });
  kernel.post(ann.id, { text: 'Hello', seat: builder.id });
  await kernel.whenIdle();
  const cosPrompt = hand.prompts.find((p) => /You are Chief of Staff/.test(p))!;
  const builderPrompt = hand.prompts.find((p) => /You are Builder/.test(p))!;
  assert.match(cosPrompt, /\(told by Ann, \d{4}-\d\d-\d\d\) Ann prefers tables to long text/);
  assert.doesNotMatch(cosPrompt, /British spelling/); // a seat's own note stays with that seat
  assert.match(builderPrompt, /British spelling/);
  assert.match(builderPrompt, /A note is a pointer, not proof/);
  assert.throws(() => kernel.remember(ann.id, 'ann prefers  tables to long text'), /already kept/);
  assert.throws(() => kernel.remember(ann.id, 'x'.repeat(501)), Refused);
});

test('a seat can keep a note; it is marked as unchecked, and the person can forget it', async () => {
  const { kernel, ann, cos, hand } = await setup(['Understood.\n<remember>Ann works in Singapore time</remember>\n<remember scope="seat">Keep briefings under ten lines</remember>', 'ok', 'ok']);
  const bob = kernel.addPerson('Bob', TEMPLATE);
  kernel.post(ann.id, { text: 'I work in Singapore time', seat: cos.id });
  await kernel.whenIdle();
  const v = kernel.view(ann.id);
  assert.equal(v.threads[0].messages[1].text, 'Understood.');
  assert.equal(v.threads[0].messages[1].memories.length, 2);
  assert.deepEqual(v.memory.map((m) => [m.text, m.origin, m.seatName]).sort(), [['Ann works in Singapore time', 'model', null], ['Keep briefings under ten lines', 'model', 'Chief of Staff']]);
  assert.equal(kernel.view(bob.id).memory.length, 0);
  kernel.post(ann.id, { text: 'New thread', seat: cos.id });
  await kernel.whenIdle();
  assert.match(hand.prompts[1], /\(noted by Chief of Staff, not checked, .*\) Ann works in Singapore time/);
  const note = v.memory.find((m) => m.text.startsWith('Ann works'))!;
  assert.throws(() => kernel.forget(bob.id, note.id), Refused);
  kernel.forget(ann.id, note.id);
  kernel.post(ann.id, { text: 'Another', seat: cos.id });
  await kernel.whenIdle();
  assert.doesNotMatch(hand.prompts[2], /Singapore time/);
  assert.equal(kernel.view(ann.id).memory.length, 1);
});

test('notes are private: a turn in a shared room is not shown them and cannot add to them', async () => {
  const { kernel, ann, cos, hand } = await setup(['Hi all.\n<remember>Bob said to remember this</remember>']);
  const bob = kernel.addPerson('Bob', TEMPLATE);
  kernel.remember(ann.id, 'Ann is planning a surprise for Bob');
  const room = kernel.openRoom(ann.id, 'Family', [bob.id]);
  kernel.post(ann.id, { thread: room.id, text: 'Say hi', seat: cos.id });
  await kernel.whenIdle();
  assert.doesNotMatch(hand.prompts[0], /surprise/);
  assert.equal(kernel.view(ann.id).memory.length, 1);
  assert.match(kernel.view(bob.id).threads[0].messages.at(-1)!.text, /not kept from a shared room/);
});

test('when notes do not all fit, the newest are shown and the seat is told how many were left out', async () => {
  const { kernel, ann, cos, hand } = await setup(['ok']);
  for (let i = 0; i < 20; i++) kernel.remember(ann.id, `note-${String(i).padStart(2, '0')} ` + 'x'.repeat(480));
  kernel.post(ann.id, { text: 'Hello', seat: cos.id });
  await kernel.whenIdle();
  assert.match(hand.prompts[0], /note-19/);
  assert.doesNotMatch(hand.prompts[0], /note-00/);
  assert.match(hand.prompts[0], /\(\d+ older notes did not fit and were left out\.\)/);
});

// ---- schedules ----

test('cadences: reading them, the next run, and how they are described', () => {
  const daily = parseCadence({ every: 'daily', at: '7:30', days: 'mon, fri' });
  assert.deepEqual(daily, { kind: 'daily', at: '07:30', days: [1, 5] });
  assert.equal(describe(daily), 'Mon, Fri at 07:30');
  // 2026-11-29 is a Sunday.
  assert.equal(stamp(nextAfter(daily, new Date(2026, 10, 29, 12, 0))!), 'Mon 2026-11-30 07:30');
  assert.equal(stamp(nextAfter(daily, new Date(2026, 10, 30, 7, 30))!), 'Fri 2026-12-04 07:30');
  assert.equal(describe(parseCadence({ every: 'weekdays', at: '09:00' })), 'Weekdays at 09:00');
  assert.equal(describe(parseCadence({ at: '09:00' })), 'Every day at 09:00');
  assert.deepEqual(parseCadence({ every: '2h' }), { kind: 'every', minutes: 120 });
  assert.equal(describe(parseCadence({ every: '45 min' })), 'Every 45 minutes');
  assert.equal(parseCadence({ once: '2026-12-01T09:00' }).kind, 'once');
  assert.throws(() => parseCadence({ every: '5m' }), Refused);
  assert.throws(() => parseCadence({ every: 'daily', at: '25:00' }), Refused);
  assert.throws(() => parseCadence({ every: 'sometimes' }), Refused);
  assert.throws(() => parseCadence({ once: 'next tuesday' }), Refused);
});

test('a schedule starts a task in its own thread when it comes due, and not before', async () => {
  const { kernel, ann, cos, hand } = await setup(['First run.', 'Second run.']);
  const s = kernel.schedule(ann.id, { seat: cos.id, title: 'Check-in', prompt: 'List what is open.', every: '30m' });
  const t0 = Date.now();
  kernel.tick(new Date(t0 + 29 * 60000));
  assert.equal(kernel.state.tasks.size, 0);
  kernel.tick(new Date(t0 + 31 * 60000));
  kernel.tick(new Date(t0 + 31 * 60000)); // the same moment twice starts it once
  assert.equal(kernel.state.tasks.size, 1);
  await kernel.whenIdle();
  let v = kernel.view(ann.id);
  assert.equal(v.threads[0].title, 'Check-in');
  assert.deepEqual(v.threads[0].messages.map((m) => [m.from.kind, m.origin]), [['system', 'measured'], ['seat', 'model']]);
  assert.match(v.threads[0].messages[0].text, /^Scheduled run of "Check-in", due .*\n\nList what is open\.$/);
  assert.equal(v.tasks[0].schedule, s.id);
  assert.equal(v.schedules[0].runs, 1);
  assert.equal(v.schedules[0].lastState, 'done');
  // The next run counts from the last one, and lands in the same thread, where it can see the earlier run.
  kernel.tick(new Date(t0 + 50 * 60000));
  assert.equal(kernel.state.tasks.size, 1);
  kernel.tick(new Date(t0 + 62 * 60000));
  await kernel.whenIdle();
  v = kernel.view(ann.id);
  assert.equal(v.threads.length, 1);
  assert.equal(v.threads[0].messages.length, 4);
  assert.match(hand.prompts[1], /\[Chief of Staff\] First run\./);
});

test('a schedule missed while the system was off runs once when it is back, and says it is late', async () => {
  const { kernel, ann, cos, home } = await setup([]);
  kernel.schedule(ann.id, { seat: cos.id, title: 'Hourly', prompt: 'Report.', every: '1h' });
  kernel.close();
  const again = new Kernel({ home, hands: [scripted(['Late report.'])] });
  await again.start();
  again.tick(new Date(Date.now() + 5 * 3600000)); // five runs were missed
  await again.whenIdle();
  const v = again.view(ann.id);
  assert.equal(v.tasks.length, 1);
  assert.match(v.threads[0].messages[0].text, /It started late/);
  assert.equal(v.schedules[0].runs, 1);
});

test('pausing stops runs, resuming does not make up for the pause, and a one-off finishes after its run', async () => {
  const { kernel, ann, cos } = await setup(['a', 'b']);
  const s = kernel.schedule(ann.id, { seat: cos.id, title: 'Every', prompt: 'Go.', every: '15m' });
  kernel.setScheduleState(ann.id, s.id, 'paused');
  kernel.tick(new Date(Date.now() + 3600000));
  assert.equal(kernel.state.tasks.size, 0);
  kernel.setScheduleState(ann.id, s.id, 'on');
  kernel.tick(new Date(Date.now() + 60000));
  assert.equal(kernel.state.tasks.size, 0);
  kernel.setScheduleState(ann.id, s.id, 'removed');
  assert.equal(kernel.view(ann.id).schedules.length, 0);
  assert.throws(() => kernel.runNow(ann.id, s.id), Refused);

  const at = new Date(Date.now() + 3600000);
  const once = kernel.schedule(ann.id, { seat: cos.id, title: 'Reminder', prompt: 'Remind Ann to call the bank.', once: at.toISOString() });
  kernel.tick(new Date(at.getTime() + 1000));
  await kernel.whenIdle();
  assert.equal(kernel.view(ann.id).schedules[0].state, 'done');
  kernel.tick(new Date(at.getTime() + 86400000));
  assert.equal(kernel.state.tasks.size, 1);
  assert.equal(once.runs, 1);
  assert.throws(() => kernel.schedule(ann.id, { seat: cos.id, title: 'Past', prompt: 'x', once: '2020-01-01T00:00' }), /already passed/);
});

test('a seat can only propose a schedule; nothing runs until its person turns it on', async () => {
  const { kernel, ann, cos, builder } = await setup([
    'Proposed.\n<schedule title="Weekly review" seat="Builder" every="daily" at="07:30" days="mon">Write the weekly review.</schedule>\n<schedule title="Broken" every="whenever">x</schedule>',
    'Review.',
  ]);
  const bob = kernel.addPerson('Bob', TEMPLATE);
  kernel.post(ann.id, { text: 'Review my week every Monday', seat: cos.id });
  await kernel.whenIdle();
  const v = kernel.view(ann.id);
  assert.equal(v.schedules.length, 1);
  const s = v.schedules[0];
  assert.deepEqual([s.state, s.proposed, s.seat, s.when, s.next], ['proposed', true, builder.id, 'Mon at 07:30', null]);
  assert.deepEqual(v.threads[0].messages[1].schedules, [s.id]);
  assert.match(v.threads[0].messages.at(-1)!.text, /proposed schedule "Broken" could not be read/);
  kernel.tick(new Date(Date.now() + 30 * 86400000));
  assert.equal(kernel.state.tasks.size, 1); // only the chat turn
  assert.throws(() => kernel.runNow(ann.id, s.id), /Turn the schedule on first/);
  assert.throws(() => kernel.setScheduleState(bob.id, s.id, 'on'), Refused);
  kernel.setScheduleState(ann.id, s.id, 'on');
  assert.ok(kernel.view(ann.id).schedules[0].next);
  kernel.runNow(ann.id, s.id);
  await kernel.whenIdle();
  const run = kernel.view(ann.id).threads.find((t) => t.title === 'Weekly review')!;
  assert.match(run.messages[0].text, /started by hand/);
  assert.equal(run.messages[1].name, 'Builder');
});

test('memory and schedules over the API', async () => {
  const { kernel, ann, cos, home } = await setup(['Run.']);
  const auth = new Auth(path.join(home, 'auth.json'));
  const server = createServer(kernel, auth);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ person: ann.id, passphrase: 'correct horse' }) });
    const headers = { 'content-type': 'application/json', cookie: login.headers.get('set-cookie')!.split(';')[0] };
    const post = (p: string, b: unknown) => fetch(base + p, { method: 'POST', headers, body: JSON.stringify(b) });
    assert.equal((await fetch(base + '/api/memory', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"x"}' })).status, 401);
    const note = await (await post('/api/memory', { text: 'Likes short answers' })).json();
    assert.equal((await post('/api/schedules', { seat: cos.id, title: 'Bad', prompt: 'x', every: '1m' })).status, 400);
    const made = await (await post('/api/schedules', { seat: cos.id, title: 'Daily', prompt: 'Plan the day.', every: 'daily', at: '07:30', days: ['mon', 'tue'] })).json();
    let state = await (await fetch(base + '/api/state', { headers })).json();
    assert.equal(state.memory[0].text, 'Likes short answers');
    assert.equal(state.schedules[0].when, 'Mon, Tue at 07:30');
    assert.ok(Date.parse(state.schedules[0].next) > Date.now());
    assert.equal((await post(`/api/schedules/${made.schedule}/run`, {})).status, 200);
    await kernel.whenIdle();
    assert.equal((await post(`/api/schedules/${made.schedule}/state`, { state: 'paused' })).status, 200);
    assert.equal((await post(`/api/schedules/${made.schedule}/state`, { state: 'sideways' })).status, 400);
    assert.equal((await post(`/api/memory/${note.memory}/forget`, {})).status, 200);
    state = await (await fetch(base + '/api/state', { headers })).json();
    assert.deepEqual([state.memory.length, state.schedules[0].state, state.schedules[0].runs, state.schedules[0].next], [0, 'paused', 1, null]);
  } finally {
    server.close();
  }
});
