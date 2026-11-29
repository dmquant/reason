// Login. Each person sets a passphrase the first time they open their workspace.
// Passphrase hashes and sessions are secrets, so they live in their own file, not in the event log.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';

interface AuthFile {
  people: Record<string, { salt: string; hash: string }>;
  sessions: Record<string, { person: string; created: string }>;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export class Auth {
  private file: string;
  private data: AuthFile;

  constructor(file: string) {
    this.file = file;
    this.data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { people: {}, sessions: {} };
  }

  private save(): void {
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  claimed(person: string): boolean { return !!this.data.people[person]; }

  /** First login sets the passphrase; later logins must match it. Returns a session token or an error. */
  login(person: string, passphrase: string): { token: string } | { error: string } {
    const rec = this.data.people[person];
    if (!rec) {
      if (passphrase.length < 8) return { error: 'Choose a passphrase of at least 8 characters.' };
      const salt = randomBytes(16).toString('hex');
      this.data.people[person] = { salt, hash: scryptSync(passphrase, salt, 32).toString('hex') };
    } else {
      const got = scryptSync(passphrase, rec.salt, 32);
      if (!timingSafeEqual(got, Buffer.from(rec.hash, 'hex'))) return { error: 'That passphrase is not right.' };
    }
    const token = randomBytes(32).toString('hex');
    this.data.sessions[sha(token)] = { person, created: new Date().toISOString() };
    this.save();
    return { token };
  }

  personFor(token: string | undefined): string | null {
    if (!token) return null;
    return this.data.sessions[sha(token)]?.person ?? null;
  }

  logout(token: string | undefined): void {
    if (token && this.data.sessions[sha(token)]) { delete this.data.sessions[sha(token)]; this.save(); }
  }

  /** Forget a passphrase so the person can set a new one (run from the command line on the host). */
  reset(person: string): void {
    delete this.data.people[person];
    for (const [k, v] of Object.entries(this.data.sessions)) if (v.person === person) delete this.data.sessions[k];
    this.save();
  }
}
