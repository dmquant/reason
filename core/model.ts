// The object model. Everything the system knows is derived from events of these shapes.

/** Where a fact came from: measured by the system, entered by a person, or drafted by a model. */
export type Origin = 'measured' | 'person' | 'model';

export type Actor =
  | { kind: 'system' }
  | { kind: 'person'; id: string }
  | { kind: 'seat'; id: string };

/** A request the system will not carry out, with a sentence a person can read. */
export class Refused extends Error {}

export interface Event {
  seq: number;
  ts: string;
  type: string;
  actor: Actor;
  origin: Origin;
  data: any;
}

/** A person owns one workspace. A deployment (a family, a team) is several people on shared machines. */
export interface Person { id: string; name: string; owner: boolean }

export interface Seat {
  id: string; person: string; name: string; role: string; instructions: string;
  /** Name of a model hand, or "auto" for the first one available. */
  hand: string;
}

export interface Thread {
  id: string; kind: 'own' | 'room'; owner: string; title: string;
  members: string[]; seat: string | null; createdAt: string; updatedAt: string;
  /** Sequence number of the last event that touched this. Used for ordering; timestamps can tie. */
  seq: number;
}

export interface Message {
  id: string; thread: string; from: Actor; name: string; text: string; ts: string;
  origin: Origin; task: string | null; artifacts: string[]; approvals: string[];
  /** Notes kept and schedules proposed in this message. */
  memories: string[]; schedules: string[];
  /** What Reason looked up for the seat before it wrote this. */
  sources: Source[];
}

/** One lookup made for a seat: a page, a search, a file. */
export interface Source { tool: string; arg: string; ok: boolean; note: string; origin: Origin }

/** One task type for every kind of work. A chat turn is a task; so is a scheduled run. */
export interface Task {
  id: string; person: string; seat: string; thread: string; title: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  hand: string | null; error: string | null;
  queuedAt: string; startedAt: string | null; finishedAt: string | null; seq: number;
  /** The schedule that started this task, if one did. */
  schedule: string | null;
  /** The lookup it made last, and how many it has made. */
  step: string | null; lookups: number;
}

/** One saved state of an artifact. Revisions are never rewritten or removed; restoring an old one adds a new one. */
export interface Revision {
  rev: number; kind: 'document' | 'page'; file: string; sha256: string;
  by: Actor; byName: string; hand: string | null; origin: Origin; at: string;
  /** Set when a person made an earlier revision current again. */
  restoredFrom: number | null;
}

export interface Artifact {
  id: string; person: string; title: string; kind: 'document' | 'page';
  by: Actor; byName: string; hand: string | null; rev: number; file: string; sha256: string;
  thread: string | null; sharedWith: string[]; updatedAt: string; seq: number;
  /** Every revision, oldest first. The fields above describe the last one. */
  revs: Revision[];
}

export interface Approval {
  id: string; person: string; seat: string; thread: string;
  title: string; connects: string; access: string; usedBy: string;
  state: 'ask' | 'granted' | 'declined'; decidedAt: string | null;
  /** What granting it connects. Null for a request Reason has no connection for yet. */
  kind: 'web' | 'folder' | null; path: string | null;
}

/** Access a person has given their seats. Always read-only, and never used in a shared room. */
export interface Connection {
  id: string; person: string; kind: 'web' | 'folder';
  /** The name seats use for a folder; "Web" for the web. */
  name: string;
  /** The real path of a folder on this machine. */
  path: string | null;
  state: 'on' | 'removed'; approval: string | null; createdAt: string; seq: number;
}

/** A note kept across threads. It is a pointer for a seat to work from, never proof of anything. */
export interface Memory {
  id: string; person: string;
  /** The one seat that sees this note, or null when every seat in the workspace does. */
  seat: string | null;
  text: string; by: Actor; byName: string; origin: Origin;
  state: 'kept' | 'forgotten'; thread: string | null; createdAt: string; seq: number;
}

/** When a schedule runs, in the local time of the machine. Days count from 0 = Sunday. */
export type Cadence =
  | { kind: 'daily'; at: string; days: number[] }
  | { kind: 'every'; minutes: number }
  | { kind: 'once'; at: string };

export interface Schedule {
  id: string; person: string; seat: string; title: string; prompt: string; cadence: Cadence;
  /** A seat can only propose; a person turns it on. */
  state: 'proposed' | 'on' | 'paused' | 'done' | 'removed';
  by: Actor;
  /** The next run is the first one after this moment: when it was set, resumed, or last ran. */
  base: string;
  /** Its own thread, opened at the first run so each run can see the ones before. */
  thread: string | null;
  lastFiredAt: string | null; lastTask: string | null; runs: number; seq: number;
}

export interface State {
  people: Map<string, Person>;
  seats: Map<string, Seat>;
  threads: Map<string, Thread>;
  messages: Map<string, Message[]>;
  tasks: Map<string, Task>;
  artifacts: Map<string, Artifact>;
  approvals: Map<string, Approval>;
  memory: Map<string, Memory>;
  schedules: Map<string, Schedule>;
  connections: Map<string, Connection>;
  events: number;
}

export function emptyState(): State {
  return {
    people: new Map(), seats: new Map(), threads: new Map(), messages: new Map(),
    tasks: new Map(), artifacts: new Map(), approvals: new Map(), memory: new Map(), schedules: new Map(), connections: new Map(), events: 0,
  };
}

/** Apply one event to the state. This is the only place state changes. */
export function reduce(s: State, e: Event): void {
  const d = e.data;
  s.events = e.seq;
  switch (e.type) {
    case 'person.added':
      s.people.set(d.id, { id: d.id, name: d.name, owner: !!d.owner });
      break;
    case 'seat.added':
      s.seats.set(d.id, { id: d.id, person: d.person, name: d.name, role: d.role, instructions: d.instructions, hand: d.hand || 'auto' });
      break;
    case 'seat.hand_set': {
      const seat = s.seats.get(d.id);
      if (seat) seat.hand = d.hand;
      break;
    }
    case 'thread.opened':
      s.threads.set(d.id, { id: d.id, kind: d.kind, owner: d.owner, title: d.title, members: d.members || [], seat: null, createdAt: e.ts, updatedAt: e.ts, seq: e.seq });
      s.messages.set(d.id, []);
      break;
    case 'message.posted': {
      const t = s.threads.get(d.thread);
      if (!t) break;
      t.updatedAt = e.ts; t.seq = e.seq;
      if (d.to) t.seat = d.to;
      s.messages.get(d.thread)!.push({
        id: d.id, thread: d.thread, from: e.actor, name: d.name, text: d.text, ts: e.ts, origin: e.origin,
        task: d.task || null, artifacts: d.artifacts || [], approvals: d.approvals || [],
        memories: d.memories || [], schedules: d.schedules || [], sources: d.sources || [],
      });
      break;
    }
    case 'task.queued':
      s.tasks.set(d.id, { id: d.id, person: d.person, seat: d.seat, thread: d.thread, title: d.title, state: 'queued', hand: null, error: null, queuedAt: e.ts, startedAt: null, finishedAt: null, seq: e.seq, schedule: d.schedule || null, step: null, lookups: 0 });
      break;
    case 'task.started': {
      const t = s.tasks.get(d.id);
      if (t) { t.state = 'running'; t.hand = d.hand; t.startedAt = e.ts; }
      break;
    }
    case 'task.finished': {
      const t = s.tasks.get(d.id);
      if (t) { t.state = d.ok ? 'done' : 'failed'; t.error = d.error || null; t.finishedAt = e.ts; }
      break;
    }
    case 'artifact.saved': {
      const prev = s.artifacts.get(d.id);
      s.artifacts.set(d.id, {
        id: d.id, person: d.person, title: d.title, kind: d.kind, by: e.actor, byName: d.byName, hand: d.hand || null,
        rev: d.rev, file: d.file, sha256: d.sha256, thread: d.thread || null,
        sharedWith: prev ? prev.sharedWith : [], updatedAt: e.ts, seq: e.seq,
        revs: [...(prev ? prev.revs : []), {
          rev: d.rev, kind: d.kind, file: d.file, sha256: d.sha256, by: e.actor, byName: d.byName, hand: d.hand || null,
          origin: e.origin, at: e.ts, restoredFrom: d.restoredFrom || null,
        }],
      });
      break;
    }
    case 'artifact.shared': {
      const a = s.artifacts.get(d.id);
      if (a && !a.sharedWith.includes(d.thread)) a.sharedWith.push(d.thread);
      break;
    }
    case 'approval.requested':
      s.approvals.set(d.id, { id: d.id, person: d.person, seat: d.seat, thread: d.thread, title: d.title, connects: d.connects, access: d.access, usedBy: d.usedBy, state: 'ask', decidedAt: null, kind: d.kind || null, path: d.path || null });
      break;
    case 'approval.decided': {
      const a = s.approvals.get(d.id);
      if (a) { a.state = d.decision === 'grant' ? 'granted' : 'declined'; a.decidedAt = e.ts; }
      break;
    }
    case 'memory.kept':
      s.memory.set(d.id, { id: d.id, person: d.person, seat: d.seat || null, text: d.text, by: e.actor, byName: d.byName, origin: e.origin, state: 'kept', thread: d.thread || null, createdAt: e.ts, seq: e.seq });
      break;
    case 'memory.forgotten': {
      const m = s.memory.get(d.id);
      if (m) m.state = 'forgotten';
      break;
    }
    case 'schedule.set':
      s.schedules.set(d.id, { id: d.id, person: d.person, seat: d.seat, title: d.title, prompt: d.prompt, cadence: d.cadence, state: d.state, by: e.actor, base: e.ts, thread: null, lastFiredAt: null, lastTask: null, runs: 0, seq: e.seq });
      break;
    case 'schedule.state': {
      const x = s.schedules.get(d.id);
      if (!x) break;
      x.state = d.state;
      if (d.state === 'on') x.base = e.ts; // turning it on never runs it for the time it was off
      break;
    }
    case 'connection.made':
      s.connections.set(d.id, { id: d.id, person: d.person, kind: d.kind, name: d.name, path: d.path || null, state: 'on', approval: d.approval || null, createdAt: e.ts, seq: e.seq });
      break;
    case 'connection.removed': {
      const c = s.connections.get(d.id);
      if (c) c.state = 'removed';
      break;
    }
    case 'tool.used': {
      const t = s.tasks.get(d.task);
      if (t) { t.step = `${d.tool} ${d.arg}`.slice(0, 160); t.lookups++; }
      break;
    }
    case 'schedule.fired': {
      const x = s.schedules.get(d.id);
      if (!x) break;
      x.thread = d.thread; x.lastFiredAt = d.at; x.lastTask = d.task; x.runs++;
      if (!d.manual) { x.base = d.at; if (x.cadence.kind === 'once') x.state = 'done'; }
      break;
    }
  }
}
