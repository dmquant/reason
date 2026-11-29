// The kernel: commands in, events out. State is whatever the event log says it is.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { EventLog } from './store.ts';
import { emptyState, reduce, Refused } from './model.ts';
import type { Actor, Approval, Artifact, Connection, Event, Memory, Origin, Person, Revision, Schedule, Seat, Source, State, Task, Thread } from './model.ts';
import { describe, nextAfter, parseCadence, stamp } from './cadence.ts';
import { buildPrompt, parseReply } from './protocol.ts';
import type { Hand } from './hands.ts';
import { checkFolder, describeTools, runTool } from './tools.ts';
import type { ToolCall, ToolContext, ToolResult } from './tools.ts';

const id = (prefix: string) => `${prefix}_${randomBytes(6).toString('hex')}`;
const SYSTEM: Actor = { kind: 'system' };

export { Refused };

const MAX_NOTE = 500;          // characters in one note
const MAX_NOTES = 300;         // notes kept per person
const NOTES_IN_PROMPT = 6000;  // characters of notes a seat is shown
const MAX_SCHEDULES = 50;      // schedules per person
const MAX_FOLDERS = 20;        // folders connected per person
const MAX_ROUNDS = 5;          // times a seat may ask for lookups in one turn
const MAX_USES = 4;            // lookups in one round
const LOOKUP_CHARS = 150000;   // characters of lookup results a seat is shown in one turn
const TICK_MS = 15000;
const LATE_MS = 5 * 60000;

interface HandStatus { name: string; sealed: boolean; caveat: string | null; search: boolean; installed: boolean; version: string | null; lastRun: 'ok' | 'failed' | null; lastError: string | null; lastRunAt: string | null }

export class Kernel {
  readonly home: string;
  readonly log: EventLog;
  readonly state: State = emptyState();
  readonly startedAt = new Date().toISOString();
  private hands: Hand[];
  private handStatus = new Map<string, HandStatus>();
  private running = new Map<string, string>(); // seat id -> task id: one lane per seat
  private listeners = new Set<(e: Event) => void>();
  private idle: (() => void)[] = [];
  private started = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  private allowPrivate: boolean;

  /** allowPrivate is for tests only: it lets a web lookup reach this machine. */
  constructor(opts: { home: string; hands: Hand[]; allowPrivate?: boolean }) {
    this.home = opts.home;
    this.allowPrivate = !!opts.allowPrivate;
    this.hands = opts.hands;
    mkdirSync(this.home, { recursive: true, mode: 0o700 }); // private to the account that runs it
    this.log = new EventLog(path.join(this.home, 'events.db'));
    for (const e of this.log.all()) reduce(this.state, e);
    for (const h of this.hands) this.handStatus.set(h.name, { name: h.name, sealed: h.sealed, caveat: h.caveat || null, search: !!h.search, installed: false, version: null, lastRun: null, lastError: null, lastRunAt: null });
  }

  /** Check the hands, close tasks a restart cut off, and start working through the queue. */
  async start(): Promise<void> {
    await this.probeHands();
    for (const t of this.state.tasks.values()) {
      if (t.state === 'running') {
        this.emit('task.finished', SYSTEM, 'measured', { id: t.id, ok: false, error: 'Interrupted by a restart' });
        this.note(t.thread, `${this.state.seats.get(t.seat)?.name ?? 'The seat'} was interrupted by a restart before it answered. Send the message again to retry.`);
      }
    }
    this.started = true;
    this.pump();
    this.tick(); // runs that came due while the system was off
    this.timer = setInterval(() => { try { this.tick(); } catch (err) { console.error(err); } }, TICK_MS);
    this.timer.unref();
  }

  async probeHands(): Promise<void> {
    await Promise.all(this.hands.map(async (h) => {
      const p = await h.probe();
      const st = this.handStatus.get(h.name)!;
      st.installed = p.installed; st.version = p.version;
    }));
  }

  close(): void { if (this.timer) clearInterval(this.timer); this.started = false; this.log.close(); }
  subscribe(fn: (e: Event) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  /** Resolves when no task is queued or running. */
  whenIdle(): Promise<void> {
    if (!this.busy()) return Promise.resolve();
    return new Promise((r) => this.idle.push(r));
  }
  private busy(): boolean {
    for (const t of this.state.tasks.values()) if (t.state === 'queued' || t.state === 'running') return true;
    return false;
  }

  private emit(type: string, actor: Actor, origin: Origin, data: unknown): Event {
    const e = this.log.append(type, actor, origin, data);
    reduce(this.state, e);
    for (const fn of this.listeners) { try { fn(e); } catch { /* a listener must not break the kernel */ } }
    return e;
  }

  private note(thread: string, text: string): void {
    this.emit('message.posted', SYSTEM, 'measured', { id: id('m'), thread, name: 'Reason', text });
  }

  // ---- people and seats ----

  addPerson(name: string, template: { seats: { name: string; role: string; instructions: string }[] }, by: Actor = SYSTEM): Person {
    name = name.trim();
    if (!name) throw new Refused('A person needs a name.');
    if ([...this.state.people.values()].some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new Refused(`There is already a person called ${name}.`);
    const pid = id('p');
    this.emit('person.added', by, by.kind === 'person' ? 'person' : 'measured', { id: pid, name, owner: this.state.people.size === 0 });
    for (const s of template.seats) {
      this.emit('seat.added', SYSTEM, 'measured', { id: id('s'), person: pid, name: s.name, role: s.role, instructions: s.instructions, hand: 'auto' });
    }
    return this.state.people.get(pid)!;
  }

  setHand(person: string, seatId: string, hand: string): void {
    const seat = this.ownSeat(person, seatId);
    if (hand !== 'auto' && !this.handStatus.has(hand)) throw new Refused(`There is no hand called ${hand}.`);
    this.emit('seat.hand_set', { kind: 'person', id: person }, 'person', { id: seat.id, hand });
  }

  private ownSeat(person: string, seatId: string): Seat {
    const seat = this.state.seats.get(seatId);
    if (!seat || seat.person !== person) throw new Refused('That seat is not in your workspace.');
    return seat;
  }

  // ---- threads and messages ----

  canSee(person: string, t: Thread): boolean { return t.owner === person || t.members.includes(person); }

  private thread(person: string, threadId: string): Thread {
    const t = this.state.threads.get(threadId);
    if (!t || !this.canSee(person, t)) throw new Refused('That thread does not exist or is not shared with you.');
    return t;
  }

  openRoom(person: string, title: string, members: string[]): Thread {
    title = title.trim().slice(0, 80);
    if (!title) throw new Refused('A room needs a name.');
    const all = [...new Set([person, ...members])];
    for (const m of all) if (!this.state.people.has(m)) throw new Refused('One of those people does not exist.');
    const tid = id('t');
    this.emit('thread.opened', { kind: 'person', id: person }, 'person', { id: tid, kind: 'room', owner: person, title, members: all });
    return this.state.threads.get(tid)!;
  }

  /** Post a message. With no thread, a new one is opened. With a seat, that seat is asked to answer. */
  post(person: string, input: { thread?: string | null; text: string; seat?: string | null }): { thread: string; task: string | null } {
    const text = (input.text || '').trim();
    if (!text) throw new Refused('The message is empty.');
    if (text.length > 20000) throw new Refused('The message is too long (20,000 characters at most).');
    const me = this.state.people.get(person);
    if (!me) throw new Refused('Unknown person.');
    const seat = input.seat ? this.ownSeat(person, input.seat) : null;
    const actor: Actor = { kind: 'person', id: person };
    let tid = input.thread || null;
    if (tid) this.thread(person, tid);
    else {
      tid = id('t');
      const title = text.split('\n')[0].slice(0, 60) + (text.split('\n')[0].length > 60 ? '…' : '');
      this.emit('thread.opened', actor, 'person', { id: tid, kind: 'own', owner: person, title, members: [person] });
    }
    this.emit('message.posted', actor, 'person', { id: id('m'), thread: tid, name: me.name, text, to: seat?.id });
    let taskId: string | null = null;
    if (seat) {
      taskId = id('k');
      this.emit('task.queued', actor, 'person', { id: taskId, person, seat: seat.id, thread: tid, title: this.state.threads.get(tid)!.title });
      this.pump();
    }
    return { thread: tid, task: taskId };
  }

  // ---- approvals and sharing ----

  decide(person: string, approvalId: string, decision: 'grant' | 'decline'): void {
    const a = this.state.approvals.get(approvalId);
    if (!a || a.person !== person) throw new Refused('That request is not yours to decide.');
    if (a.state !== 'ask') throw new Refused('That request has already been decided.');
    const me: Actor = { kind: 'person', id: person };
    if (decision === 'grant' && a.kind) {
      const v = this.vet(person, a.kind, a.path); // refuses before anything is recorded
      this.emit('approval.decided', me, 'person', { id: approvalId, decision });
      this.emit('connection.made', me, 'person', { id: id('x'), person, ...v, approval: a.id });
      const seat = this.state.seats.get(a.seat);
      const what = v.kind === 'web' ? 'Your seats can now search the web and read public pages' : `Your seats can now read the text files in ${v.path}`;
      this.emit('message.posted', SYSTEM, 'measured', { id: id('m'), thread: a.thread, name: 'Reason', to: seat?.id,
        text: `You granted "${a.title}". ${what}. It is read-only and is not used in rooms; remove it any time on the Connections page.${seat ? ` ${seat.name} is carrying on with what you asked.` : ''}` });
      if (seat) {
        this.emit('task.queued', SYSTEM, 'measured', { id: id('k'), person, seat: seat.id, thread: a.thread, title: this.state.threads.get(a.thread)?.title || a.title });
        this.pump();
      }
      return;
    }
    this.emit('approval.decided', me, 'person', { id: approvalId, decision });
    this.note(a.thread, decision === 'grant'
      ? `Your approval of "${a.title}" is recorded. Reason can only connect the web and folders so far, so nothing has been connected.`
      : `You declined "${a.title}". Nothing was connected.`);
  }

  // ---- connections: read-only access a person gives their seats ----

  private connectionsOf(person: string): Connection[] {
    return [...this.state.connections.values()].filter((c) => c.person === person && c.state === 'on').sort((a, b) => a.seq - b.seq);
  }

  /** Check what a connection would open, without making it. */
  private vet(person: string, kind: unknown, folder: unknown): { kind: 'web' | 'folder'; path: string | null; name: string } {
    const me = this.state.people.get(person);
    if (!me) throw new Refused('Unknown person.');
    const mine = this.connectionsOf(person);
    if (kind === 'web') {
      if (mine.some((c) => c.kind === 'web')) throw new Refused('The web is already connected.');
      return { kind: 'web', path: null, name: 'Web' };
    }
    if (kind !== 'folder') throw new Refused('Reason can connect the web or a folder. Other connections are not built yet.');
    if (!me.owner) throw new Refused("Only the owner of this deployment can connect folders, because every person here shares this machine's files.");
    const real = checkFolder(String(folder ?? ''), this.home);
    if (mine.some((c) => c.path === real)) throw new Refused('That folder is already connected.');
    if (mine.filter((c) => c.kind === 'folder').length >= MAX_FOLDERS) throw new Refused(`This workspace already has ${MAX_FOLDERS} folders connected. Remove some before adding more.`);
    const base = path.basename(real).replace(/["<>]/g, '') || 'Folder';
    let name = base;
    for (let n = 2; name.toLowerCase() === 'web' || mine.some((c) => c.name.toLowerCase() === name.toLowerCase()); n++) name = `${base} ${n}`;
    return { kind: 'folder', path: real, name };
  }

  connect(person: string, input: { kind?: unknown; path?: unknown }): Connection {
    const v = this.vet(person, input.kind, input.path);
    const cid = id('x');
    this.emit('connection.made', { kind: 'person', id: person }, 'person', { id: cid, person, ...v, approval: null });
    return this.state.connections.get(cid)!;
  }

  disconnect(person: string, connectionId: string): void {
    const c = this.state.connections.get(connectionId);
    if (!c || c.person !== person || c.state !== 'on') throw new Refused('That connection is not in your workspace.');
    this.emit('connection.removed', { kind: 'person', id: person }, 'person', { id: c.id });
  }

  /** What a typed request would connect, in Reason's words rather than the model's, so the card cannot misdescribe it. */
  private ask(seat: Seat, a: { title: string; kind: 'web' | 'folder'; path: string | null }): Pick<Approval, 'title' | 'connects' | 'access' | 'usedBy' | 'kind' | 'path'> {
    const v = this.vet(seat.person, a.kind, a.path);
    const usedBy = 'All your seats, in your own threads and schedules. Never in rooms';
    return v.kind === 'web'
      ? { title: a.title, kind: 'web', path: null, connects: 'The public web', access: 'Read only: search, and read public pages. No sign-in, no posting, and nothing on this machine or its network', usedBy }
      : { title: a.title, kind: 'folder', path: v.path, connects: `The folder ${v.path} on ${hostname()}`, access: 'Read only: list, search and read the text files in it. Hidden files are left out', usedBy };
  }

  private toolContext(conns: Connection[], cwd: string): ToolContext {
    const searcher = this.hands.find((h) => h.search && this.handStatus.get(h.name)!.installed);
    return {
      web: conns.some((c) => c.kind === 'web'),
      folders: conns.filter((c) => c.kind === 'folder' && c.path).map((c) => ({ name: c.name, path: c.path! })),
      search: searcher ? (q) => searcher.search!(q, { cwd }) : undefined,
      allowPrivate: this.allowPrivate,
    };
  }

  share(person: string, artifactId: string, threadId: string): void {
    const a = this.state.artifacts.get(artifactId);
    if (!a || a.person !== person) throw new Refused('You can only share your own artifacts.');
    const t = this.thread(person, threadId);
    if (t.kind !== 'room') throw new Refused('Artifacts are shared into rooms.');
    const me = this.state.people.get(person)!;
    this.emit('artifact.shared', { kind: 'person', id: person }, 'person', { id: a.id, thread: t.id });
    this.emit('message.posted', { kind: 'person', id: person }, 'person', { id: id('m'), thread: t.id, name: me.name, text: `Shared "${a.title}".`, artifacts: [a.id] });
  }

  canSeeArtifact(person: string, a: Artifact): boolean {
    if (a.person === person) return true;
    return a.sharedWith.some((tid) => { const t = this.state.threads.get(tid); return !!t && this.canSee(person, t); });
  }

  /** The current revision, or an earlier one by number. The file read is always one the event log named. */
  readArtifact(person: string, artifactId: string, rev?: number): { artifact: Artifact; revision: Revision; body: string } {
    const a = this.state.artifacts.get(artifactId);
    if (!a || !this.canSeeArtifact(person, a)) throw new Refused('That artifact does not exist or is not shared with you.');
    const revision = a.revs.find((r) => r.rev === (rev ?? a.rev));
    if (!revision) throw new Refused(`"${a.title}" has no revision ${rev}.`);
    return { artifact: a, revision, body: readFileSync(path.join(this.home, revision.file), 'utf8') };
  }

  /** Write a revision's file whole or not at all: a crash mid-write must not leave half a revision behind. */
  private writeRevision(person: string, aid: string, rev: number, kind: 'document' | 'page', body: string): { rel: string; sha256: string } {
    const rel = path.join('people', person, 'artifacts', aid, `r${rev}.${kind === 'page' ? 'html' : 'md'}`);
    const abs = path.join(this.home, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs + '.tmp', body);
    renameSync(abs + '.tmp', abs);
    return { rel, sha256: createHash('sha256').update(body).digest('hex') };
  }

  /** A person makes an earlier revision current again. History is kept: this adds a revision, it removes none. */
  restore(person: string, artifactId: string, rev: number): number {
    const a = this.state.artifacts.get(artifactId);
    if (!a || a.person !== person) throw new Refused('You can only restore your own artifacts.');
    const from = a.revs.find((r) => r.rev === rev);
    if (!from) throw new Refused(`"${a.title}" has no revision ${rev}.`);
    if (from.rev === a.rev) throw new Refused(`Revision ${rev} is already the current one.`);
    const body = readFileSync(path.join(this.home, from.file), 'utf8');
    const next = a.rev + 1;
    const { rel, sha256 } = this.writeRevision(a.person, a.id, next, from.kind, body);
    this.emit('artifact.saved', { kind: 'person', id: person }, 'person', {
      id: a.id, person: a.person, title: a.title, kind: from.kind, rev: next, file: rel, sha256,
      byName: this.state.people.get(person)!.name, hand: null, thread: a.thread, restoredFrom: from.rev,
    });
    return next;
  }

  private saveArtifact(seat: Seat, task: Task, hand: string, art: { title: string; kind: 'document' | 'page'; body: string }): string {
    const existing = [...this.state.artifacts.values()].find((a) => a.person === seat.person && a.title.toLowerCase() === art.title.toLowerCase());
    const aid = existing ? existing.id : id('a');
    // A seat that hands back the same content has not revised anything: no new revision is recorded.
    if (existing && existing.kind === art.kind && existing.sha256 === createHash('sha256').update(art.body).digest('hex')) return aid;
    const rev = existing ? existing.rev + 1 : 1;
    const { rel, sha256 } = this.writeRevision(seat.person, aid, rev, art.kind, art.body);
    this.emit('artifact.saved', { kind: 'seat', id: seat.id }, 'model', {
      id: aid, person: seat.person, title: existing ? existing.title : art.title, kind: art.kind, rev, file: rel,
      sha256, byName: seat.name, hand, thread: task.thread, task: task.id,
    });
    return aid;
  }

  // ---- memory: notes kept across threads ----

  private notesOf(person: string): Memory[] {
    return [...this.state.memory.values()].filter((m) => m.person === person && m.state === 'kept');
  }

  /** Keep a note. Returns null when the same note is already kept. */
  private keep(person: string, seat: string | null, text: string, by: Actor, byName: string, thread: string | null): string | null {
    const same = (a: string) => a.toLowerCase().replace(/\s+/g, ' ').trim();
    const notes = this.notesOf(person);
    if (notes.some((m) => same(m.text) === same(text))) return null;
    if (notes.length >= MAX_NOTES) throw new Refused(`This workspace already keeps ${MAX_NOTES} notes. Forget some before adding more.`);
    const mid = id('n');
    this.emit('memory.kept', by, by.kind === 'person' ? 'person' : 'model', { id: mid, person, seat, text, byName, thread });
    return mid;
  }

  remember(person: string, text: string, seatId: string | null = null): Memory {
    text = (text || '').replace(/\s+/g, ' ').trim();
    if (!text) throw new Refused('The note is empty.');
    if (text.length > MAX_NOTE) throw new Refused(`A note is one or two sentences (${MAX_NOTE} characters at most).`);
    const me = this.state.people.get(person);
    if (!me) throw new Refused('Unknown person.');
    const seat = seatId ? this.ownSeat(person, seatId) : null;
    const mid = this.keep(person, seat ? seat.id : null, text, { kind: 'person', id: person }, me.name, null);
    if (!mid) throw new Refused('That note is already kept.');
    return this.state.memory.get(mid)!;
  }

  forget(person: string, memoryId: string): void {
    const m = this.state.memory.get(memoryId);
    if (!m || m.person !== person || m.state !== 'kept') throw new Refused('That note is not in your workspace.');
    this.emit('memory.forgotten', { kind: 'person', id: person }, 'person', { id: memoryId });
  }

  /** The notes a seat is shown: the workspace's and its own, newest kept when they do not all fit. */
  private notesFor(seat: Seat): { notes: Memory[]; leftOut: number } {
    const all = this.notesOf(seat.person).filter((m) => !m.seat || m.seat === seat.id).sort((a, b) => a.seq - b.seq);
    let used = 0, from = all.length;
    while (from > 0 && used + all[from - 1].text.length <= NOTES_IN_PROMPT) used += all[--from].text.length;
    return { notes: all.slice(from), leftOut: from };
  }

  // ---- schedules: work that starts by the clock ----

  private ownSchedule(person: string, scheduleId: string): Schedule {
    const x = this.state.schedules.get(scheduleId);
    if (!x || x.person !== person || x.state === 'removed') throw new Refused('That schedule is not in your workspace.');
    return x;
  }

  private addSchedule(seat: Seat, by: Actor, state: 'on' | 'proposed', input: { title?: unknown; prompt?: unknown; every?: unknown; at?: unknown; days?: unknown; once?: unknown }): Schedule {
    const title = String(input.title ?? '').trim().slice(0, 80);
    const prompt = String(input.prompt ?? '').trim();
    if (!title) throw new Refused('A schedule needs a name.');
    if (!prompt) throw new Refused('Say what the seat should do at each run.');
    if (prompt.length > 4000) throw new Refused('The instructions are too long (4,000 characters at most).');
    const cadence = parseCadence(input);
    if (cadence.kind === 'once' && Date.parse(cadence.at) <= Date.now()) throw new Refused('That time has already passed.');
    const mine = [...this.state.schedules.values()].filter((x) => x.person === seat.person && x.state !== 'removed');
    if (mine.length >= MAX_SCHEDULES) throw new Refused(`This workspace already has ${MAX_SCHEDULES} schedules. Remove some before adding more.`);
    const sid = id('c');
    this.emit('schedule.set', by, by.kind === 'person' ? 'person' : 'model', { id: sid, person: seat.person, seat: seat.id, title, prompt, cadence, state });
    return this.state.schedules.get(sid)!;
  }

  schedule(person: string, input: { seat?: unknown; title?: unknown; prompt?: unknown; every?: unknown; at?: unknown; days?: unknown; once?: unknown }): Schedule {
    return this.addSchedule(this.ownSeat(person, String(input.seat ?? '')), { kind: 'person', id: person }, 'on', input);
  }

  /** Turn on, pause or remove. Turning on a proposal is the person's approval of it. */
  setScheduleState(person: string, scheduleId: string, state: 'on' | 'paused' | 'removed'): void {
    const x = this.ownSchedule(person, scheduleId);
    const allowed = state === 'removed' || (state === 'on' && (x.state === 'proposed' || x.state === 'paused')) || (state === 'paused' && x.state === 'on');
    if (!allowed) throw new Refused(`A schedule that is ${x.state} cannot be set to ${state}.`);
    if (state === 'on' && x.cadence.kind === 'once' && Date.parse(x.cadence.at) <= Date.now()) throw new Refused('Its time has already passed. Remove it and make a new one.');
    this.emit('schedule.state', { kind: 'person', id: person }, 'person', { id: x.id, state });
  }

  runNow(person: string, scheduleId: string): string {
    const x = this.ownSchedule(person, scheduleId);
    if (x.state === 'proposed') throw new Refused('Turn the schedule on first.');
    if (this.active(x)) throw new Refused('Its last run has not finished yet.');
    return this.fire(x, new Date(), true);
  }

  private active(x: Schedule): boolean {
    const t = x.lastTask ? this.state.tasks.get(x.lastTask) : null;
    return !!t && (t.state === 'queued' || t.state === 'running');
  }

  /** Start every schedule that has come due. A schedule that was missed runs once, not once per miss. */
  tick(now: Date = new Date()): void {
    if (!this.started) return;
    for (const x of [...this.state.schedules.values()]) {
      if (x.state !== 'on' || this.active(x)) continue;
      const due = nextAfter(x.cadence, new Date(x.base));
      if (due && due.getTime() <= now.getTime()) this.fire(x, now, false);
    }
  }

  private fire(x: Schedule, now: Date, manual: boolean): string {
    let tid = x.thread;
    if (!tid || !this.state.threads.has(tid)) {
      tid = id('t');
      this.emit('thread.opened', SYSTEM, 'measured', { id: tid, kind: 'own', owner: x.person, title: x.title, members: [x.person] });
    }
    const due = nextAfter(x.cadence, new Date(x.base));
    const head = manual || !due ? `Run of "${x.title}", started by hand.`
      : `Scheduled run of "${x.title}", due ${stamp(due)}.${now.getTime() - due.getTime() > LATE_MS ? ` It started late, at ${stamp(now)}, because Reason was not running or the seat was busy.` : ''}`;
    this.emit('message.posted', SYSTEM, 'measured', { id: id('m'), thread: tid, name: 'Schedule', text: `${head}\n\n${x.prompt}`, to: x.seat });
    const taskId = id('k');
    this.emit('task.queued', SYSTEM, 'measured', { id: taskId, person: x.person, seat: x.seat, thread: tid, title: x.title, schedule: x.id });
    this.emit('schedule.fired', SYSTEM, 'measured', { id: x.id, task: taskId, thread: tid, at: now.toISOString(), manual });
    this.pump();
    return taskId;
  }

  // ---- the task engine: one lane per seat ----

  private pump(): void {
    if (!this.started) return;
    for (const t of this.state.tasks.values()) {
      if (t.state !== 'queued' || this.running.has(t.seat)) continue;
      this.running.set(t.seat, t.id);
      void this.run(t);
    }
    if (!this.busy()) for (const r of this.idle.splice(0)) r();
  }

  private pickHand(seat: Seat): Hand | string {
    const installed = this.hands.filter((h) => this.handStatus.get(h.name)!.installed);
    // Only a sealed hand can use connections, so a workspace that has some prefers one.
    const usable = this.connectionsOf(seat.person).length ? [...installed.filter((h) => h.sealed), ...installed.filter((h) => !h.sealed)] : installed;
    if (seat.hand !== 'auto') {
      return usable.find((h) => h.name === seat.hand) || `The ${seat.hand} hand is not installed on this machine.`;
    }
    // Prefer a hand whose last run did not fail.
    return usable.find((h) => this.handStatus.get(h.name)!.lastRun !== 'failed') || usable[0] || 'No model hand is installed on this machine.';
  }

  private async run(task: Task): Promise<void> {
    const seat = this.state.seats.get(task.seat)!;
    const person = this.state.people.get(task.person)!;
    const thread = this.state.threads.get(task.thread)!;
    let handName: string | null = null;
    try {
      const hand = this.pickHand(seat);
      if (typeof hand === 'string') throw new Error(hand);
      handName = hand.name;
      this.emit('task.started', SYSTEM, 'measured', { id: task.id, hand: hand.name, machine: hostname() });
      const history = this.state.messages.get(task.thread) || [];
      const attachedIds = [...new Set(history.flatMap((m) => m.artifacts))].slice(-3);
      const attached = attachedIds.map((aid) => this.state.artifacts.get(aid)).filter((a): a is Artifact => !!a && a.person === seat.person)
        .map((artifact) => ({ artifact, body: readFileSync(path.join(this.home, artifact.file), 'utf8') }));
      const ownTitles = [...this.state.artifacts.values()].filter((a) => a.person === seat.person).map((a) => a.title);
      const room = thread.kind === 'room';
      // A workspace's notes are private to it, so a turn in a shared room is not shown them.
      const { notes, leftOut } = room ? { notes: [], leftOut: 0 } : this.notesFor(seat);
      const otherSeats = [...this.state.seats.values()].filter((x) => x.person === seat.person && x.id !== seat.id).map((x) => x.name);
      const now = `${stamp(new Date())} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
      const cwd = path.join(this.home, 'people', seat.person, 'scratch');
      mkdirSync(cwd, { recursive: true });
      // Connections are private to a workspace, so a turn in a shared room does not use them.
      const conns = room ? [] : this.connectionsOf(seat.person);
      const ctx = conns.length && hand.sealed ? this.toolContext(conns, cwd) : null;
      const tools = ctx ? describeTools(ctx) : [];
      const toolsOff = conns.length && !hand.sealed ? `this workspace has connections, but the ${hand.name} hand you are thinking with can read this machine's files on its own, so it is not given them; if they are needed, tell the person to set this seat to another hand on the Seats page` : undefined;
      const lookups: { call: ToolCall; result: ToolResult }[] = [];
      let budget = LOOKUP_CHARS;
      let reply = parseReply('');
      for (let round = 0; ; round++) {
        const prompt = buildPrompt({ seat, person, room, history, attached, ownTitles, memory: notes, memoryLeftOut: leftOut, now, otherSeats,
          tools, toolsOff, canAskFolder: person.owner, connected: conns.map((c) => c.kind), lookups, roundsLeft: MAX_ROUNDS - round });
        reply = parseReply(await hand.run(prompt, { cwd }));
        if (!ctx || !reply.uses.length || round >= MAX_ROUNDS) break;
        for (const call of reply.uses.slice(0, MAX_USES)) {
          const t0 = Date.now();
          const result = await runTool(call, ctx);
          if (result.text.length > budget) result.text = result.text.slice(0, budget) + '\n[Cut here: this turn has read as much as fits.]';
          budget = Math.max(0, budget - result.text.length);
          this.emit('tool.used', { kind: 'seat', id: seat.id }, 'measured', { task: task.id, tool: call.tool, arg: result.arg.slice(0, 300), ok: result.ok, note: result.note.slice(0, 300), origin: result.origin, sha256: result.sha256, ms: Date.now() - t0 });
          lookups.push({ call, result });
        }
      }
      const sources: Source[] = lookups.map((l) => ({ tool: l.call.tool, arg: l.result.arg.slice(0, 300), ok: l.result.ok, note: l.result.note.slice(0, 300), origin: l.result.origin }));
      const st = this.handStatus.get(hand.name)!;
      st.lastRun = 'ok'; st.lastError = null; st.lastRunAt = new Date().toISOString();
      const artifacts = reply.artifacts.map((a) => this.saveArtifact(seat, task, hand.name, a));
      const memories: string[] = [], schedules: string[] = [], problems: string[] = [];
      const approvals: string[] = [];
      for (const a of reply.approvals) {
        try {
          if (room && a.kind) throw new Refused('connections are not made from a shared room.');
          const data = a.kind ? this.ask(seat, { title: a.title, kind: a.kind, path: a.path }) : a;
          const gid = id('g');
          this.emit('approval.requested', { kind: 'seat', id: seat.id }, 'model', { id: gid, person: seat.person, seat: seat.id, thread: task.thread, ...data });
          approvals.push(gid);
        } catch (err) { problems.push(`${seat.name} asked for "${a.title}", which could not be offered: ${err instanceof Error ? err.message : err}`); }
      }
      if (room) {
        if (reply.memories.length || reply.schedules.length) problems.push('Notes and schedules are not kept from a shared room.');
      } else {
        const me: Actor = { kind: 'seat', id: seat.id };
        for (const m of reply.memories) {
          try { const mid = this.keep(seat.person, m.scope === 'seat' ? seat.id : null, m.text.slice(0, MAX_NOTE), me, seat.name, task.thread); if (mid) memories.push(mid); }
          catch (err) { problems.push(`A note was not kept: ${err instanceof Error ? err.message : err}`); }
        }
        for (const x of reply.schedules) {
          try {
            const target = x.seat ? [...this.state.seats.values()].find((y) => y.person === seat.person && y.name.toLowerCase() === x.seat.toLowerCase()) : seat;
            if (!target) throw new Refused(`there is no seat called ${x.seat}.`);
            schedules.push(this.addSchedule(target, me, 'proposed', x).id);
          } catch (err) { problems.push(`The proposed schedule "${x.title}" could not be read: ${err instanceof Error ? err.message : err}`); }
        }
      }
      const text = reply.text || (artifacts.length ? 'The work is in the artifact.' : approvals.length ? 'I need your approval first.' : schedules.length ? 'I have proposed a schedule.' : memories.length ? 'Noted.'
        : reply.uses.length ? (ctx ? 'I used every lookup this turn allows without reaching an answer. What I read is listed under Sources; ask again to carry on.' : 'I tried to look something up, but nothing I can use is connected.') : '');
      this.emit('message.posted', { kind: 'seat', id: seat.id }, 'model', { id: id('m'), thread: task.thread, name: room ? `${person.name}'s ${seat.name}` : seat.name, text, task: task.id, artifacts, approvals, memories, schedules, sources });
      for (const p of problems) this.note(task.thread, p);
      this.emit('task.finished', SYSTEM, 'measured', { id: task.id, ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (handName) { const st = this.handStatus.get(handName)!; st.lastRun = 'failed'; st.lastError = msg; st.lastRunAt = new Date().toISOString(); }
      this.emit('task.finished', SYSTEM, 'measured', { id: task.id, ok: false, error: msg });
      this.note(task.thread, `${seat.name} could not answer${handName ? ` (hand: ${handName})` : ''}: ${msg}`);
    } finally {
      this.running.delete(task.seat);
      this.pump();
    }
  }

  // ---- views ----

  seatStatus(seat: Seat): 'needs' | 'working' | 'queued' | 'idle' {
    for (const a of this.state.approvals.values()) if (a.seat === seat.id && a.state === 'ask') return 'needs';
    let queued = false;
    for (const t of this.state.tasks.values()) {
      if (t.seat !== seat.id) continue;
      if (t.state === 'running') return 'working';
      if (t.state === 'queued') queued = true;
    }
    return queued ? 'queued' : 'idle';
  }

  health() {
    const dayAgo = Date.now() - 86400000;
    const tasks = [...this.state.tasks.values()];
    let dbBytes = 0;
    try { dbBytes = statSync(path.join(this.home, 'events.db')).size; } catch { /* not yet written */ }
    return {
      machine: hostname(), startedAt: this.startedAt, events: this.state.events, dbBytes,
      hands: [...this.handStatus.values()].map((h) => ({ ...h, busy: tasks.filter((t) => t.state === 'running' && t.hand === h.name).length })),
      tasks: {
        running: tasks.filter((t) => t.state === 'running').length,
        queued: tasks.filter((t) => t.state === 'queued').length,
        failedLastDay: tasks.filter((t) => t.state === 'failed' && t.finishedAt && Date.parse(t.finishedAt) > dayAgo).length,
        doneLastDay: tasks.filter((t) => t.state === 'done' && t.finishedAt && Date.parse(t.finishedAt) > dayAgo).length,
      },
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }

  /** Everything one person is allowed to see, in the shape the shell draws. */
  view(personId: string) {
    const me = this.state.people.get(personId);
    if (!me) throw new Refused('Unknown person.');
    const s = this.state;
    const threads = [...s.threads.values()].filter((t) => this.canSee(personId, t)).sort((a, b) => b.seq - a.seq);
    const threadIds = new Set(threads.map((t) => t.id));
    const approvalIds = new Set<string>();
    const outThreads = threads.map((t) => {
      const messages = s.messages.get(t.id) || [];
      for (const m of messages) for (const g of m.approvals) approvalIds.add(g);
      const sub = t.kind === 'room'
        ? t.members.map((m) => (m === personId ? 'You' : s.people.get(m)?.name || '?')).join(', ')
        : (t.seat ? s.seats.get(t.seat)?.name : '') || '';
      return { id: t.id, kind: t.kind, title: t.title, sub, seat: t.owner === personId || t.kind === 'room' ? t.seat : null, updatedAt: t.updatedAt, messages };
    });
    return {
      me, people: [...s.people.values()].map((p) => ({ id: p.id, name: p.name })),
      seats: [...s.seats.values()].filter((x) => x.person === personId).map((x) => ({ id: x.id, name: x.name, role: x.role, hand: x.hand, status: this.seatStatus(x) })),
      threads: outThreads,
      artifacts: [...s.artifacts.values()].filter((a) => this.canSeeArtifact(personId, a)).sort((a, b) => b.seq - a.seq)
        .map((a) => ({
          id: a.id, title: a.title, kind: a.kind, byName: a.byName, hand: a.hand, rev: a.rev, mine: a.person === personId, updatedAt: a.updatedAt, sha256: a.sha256,
          revs: a.revs.map((r) => ({ rev: r.rev, kind: r.kind, byName: r.byName, hand: r.hand, origin: r.origin, at: r.at, sha256: r.sha256, restoredFrom: r.restoredFrom })),
        })),
      approvals: [...s.approvals.values()].filter((a) => approvalIds.has(a.id)).map((a) => ({ ...a, mine: a.person === personId })),
      tasks: [...s.tasks.values()].filter((t) => t.person === personId || threadIds.has(t.thread)).sort((a, b) => b.seq - a.seq).slice(0, 200)
        .map((t) => ({ ...t, seatName: s.seats.get(t.seat)?.name || '?' })),
      memory: this.notesOf(personId).sort((a, b) => b.seq - a.seq)
        .map((m) => ({ id: m.id, text: m.text, seat: m.seat, seatName: m.seat ? s.seats.get(m.seat)?.name || '?' : null, byName: m.byName, origin: m.origin, mine: m.by.kind === 'person', createdAt: m.createdAt })),
      connections: this.connectionsOf(personId).map((c) => ({ id: c.id, kind: c.kind, name: c.name, path: c.path, createdAt: c.createdAt, asked: !!c.approval })),
      schedules: [...s.schedules.values()].filter((x) => x.person === personId && x.state !== 'removed').sort((a, b) => b.seq - a.seq).map((x) => {
        const next = x.state === 'on' ? nextAfter(x.cadence, new Date(x.base)) : null;
        const last = x.lastTask ? s.tasks.get(x.lastTask) : null;
        return {
          id: x.id, seat: x.seat, seatName: s.seats.get(x.seat)?.name || '?', title: x.title, prompt: x.prompt, when: describe(x.cadence), state: x.state,
          proposed: x.by.kind === 'seat', next: next ? next.toISOString() : null, thread: x.thread, runs: x.runs, lastFiredAt: x.lastFiredAt, lastState: last ? last.state : null,
        };
      }),
      health: this.health(),
    };
  }
}
