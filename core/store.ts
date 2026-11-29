import { DatabaseSync } from 'node:sqlite';
import type { Actor, Event, Origin } from './model.ts';

/** The append-only event log. It is the only durable truth; every view is rebuilt from it. */
export class EventLog {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL, type TEXT NOT NULL, actor TEXT NOT NULL, origin TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'the event log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'the event log is append-only'); END;
    `);
  }

  append(type: string, actor: Actor, origin: Origin, data: unknown): Event {
    const ts = new Date().toISOString();
    const r = this.db.prepare('INSERT INTO events (ts, type, actor, origin, data) VALUES (?, ?, ?, ?, ?)')
      .run(ts, type, JSON.stringify(actor), origin, JSON.stringify(data));
    return { seq: Number(r.lastInsertRowid), ts, type, actor, origin, data };
  }

  all(afterSeq = 0, limit = -1): Event[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(afterSeq, limit) as any[];
    return rows.map(toEvent);
  }

  tail(n: number): Event[] {
    const rows = this.db.prepare('SELECT * FROM events ORDER BY seq DESC LIMIT ?').all(n) as any[];
    return rows.reverse().map(toEvent);
  }

  /** For tests of the append-only guarantee. */
  rawExec(sql: string): void { this.db.exec(sql); }

  close(): void { this.db.close(); }
}

function toEvent(r: any): Event {
  return { seq: r.seq, ts: r.ts, type: r.type, actor: JSON.parse(r.actor), origin: r.origin, data: JSON.parse(r.data) };
}
