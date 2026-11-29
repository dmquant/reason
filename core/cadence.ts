// When a schedule runs. Times are the local time of the machine that runs Reason.
import { Refused } from './model.ts';
import type { Cadence } from './model.ts';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const MIN_EVERY_MINUTES = 15;
const MAX_EVERY_MINUTES = 7 * 24 * 60;

const pad = (n: number) => String(n).padStart(2, '0');

/** "2026-12-01 09:00" in local time, with the weekday when it helps. */
export function stamp(d: Date): string {
  return `${DAY_NAMES[d.getDay()]} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Read a cadence from the plain fields a person types or a seat proposes:
 *   every="daily" at="07:30" [days="mon,wed"] · every="weekdays" at="07:30" · every="2h" · every="45m" · once="2026-12-01T09:00"
 */
export function parseCadence(input: { every?: unknown; at?: unknown; days?: unknown; once?: unknown }): Cadence {
  const once = String(input.once ?? '').trim();
  const every = String(input.every ?? '').trim().toLowerCase();
  if (once) {
    const t = Date.parse(once);
    if (Number.isNaN(t)) throw new Refused(`"${once}" is not a date and time I can read. Use the form 2026-12-01T09:00.`);
    return { kind: 'once', at: new Date(t).toISOString() };
  }
  const span = every.match(/^(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?)$/);
  if (span) {
    const minutes = Number(span[1]) * (span[2].startsWith('h') ? 60 : 1);
    if (minutes < MIN_EVERY_MINUTES) throw new Refused(`A schedule cannot run more often than every ${MIN_EVERY_MINUTES} minutes.`);
    if (minutes > MAX_EVERY_MINUTES) throw new Refused('The longest interval is 7 days. Use a day and a time instead.');
    return { kind: 'every', minutes };
  }
  if (every === 'daily' || every === 'day' || every === 'weekdays' || every === 'weekly' || (!every && input.at)) {
    const at = String(input.at ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!at || Number(at[1]) > 23 || Number(at[2]) > 59) throw new Refused('Give the time of day as HH:MM, for example 07:30.');
    const raw = Array.isArray(input.days) ? input.days.map(String) : String(input.days ?? '').split(/[\s,]+/);
    let days = [...new Set(raw.map((d) => DAYS.indexOf(d.trim().toLowerCase().slice(0, 3))).filter((d) => d >= 0))].sort();
    if (!days.length) days = every === 'weekdays' ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6];
    if (every === 'weekly' && days.length === 7) throw new Refused('Say which day of the week, for example days="mon".');
    return { kind: 'daily', at: `${pad(Number(at[1]))}:${at[2]}`, days };
  }
  throw new Refused('Say when it should run: every day at a time, every so many minutes or hours, or once at a date and time.');
}

/** The first run strictly after the given moment, or null if there is none. */
export function nextAfter(c: Cadence, after: Date): Date | null {
  if (c.kind === 'every') return new Date(after.getTime() + c.minutes * 60000);
  if (c.kind === 'once') return new Date(c.at);
  const [hh, mm] = c.at.split(':').map(Number);
  for (let i = 0; i <= 7; i++) {
    const d = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i, hh, mm, 0, 0);
    if (d.getTime() > after.getTime() && c.days.includes(d.getDay())) return d;
  }
  return null;
}

export function describe(c: Cadence): string {
  if (c.kind === 'once') return `Once, ${stamp(new Date(c.at))}`;
  if (c.kind === 'every') {
    if (c.minutes % 1440 === 0) return c.minutes === 1440 ? 'Every 24 hours' : `Every ${c.minutes / 1440} days`;
    if (c.minutes % 60 === 0) return c.minutes === 60 ? 'Every hour' : `Every ${c.minutes / 60} hours`;
    return `Every ${c.minutes} minutes`;
  }
  const days = c.days.length === 7 ? 'Every day' : c.days.join() === '1,2,3,4,5' ? 'Weekdays' : c.days.map((d) => DAY_NAMES[d]).join(', ');
  return `${days} at ${c.at}`;
}
