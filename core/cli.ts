import { homedir, networkInterfaces, hostname } from 'node:os';
import path from 'node:path';
import { Kernel, Refused } from './kernel.ts';
import { Auth } from './auth.ts';
import { configuredHands } from './hands.ts';
import { createServer, loadTemplate } from './server.ts';
import { installService, removeService, serviceStatus } from './service.ts';

const HELP = `rsn: Reason

  rsn init --person NAME        Create the data directory and the first person (the owner)
  rsn serve [--host H] [--port N]   Run the system (default 127.0.0.1:8800; use --host 0.0.0.0 for the local network)
  rsn service install [--host H] [--port N]   Start now and at every login, and restart after a crash (macOS)
  rsn service remove            Stop it and no longer start it at login
  rsn status                    People, seats, hands and task counts
  rsn person add NAME           Add a person to this deployment
  rsn person reset NAME         Forget a person's passphrase so they can set a new one
  rsn log [N]                   Print the last N events (default 20)

Data lives in $RSN_HOME (default ~/.reason), never in the code directory.`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function main(args: string[]): Promise<void> {
  const home = process.env.RSN_HOME || path.join(homedir(), '.reason');
  const cmd = args[0];
  if (!cmd || cmd === 'help' || cmd === '--help') { console.log(HELP); return; }
  const kernel = new Kernel({ home, hands: configuredHands() });
  const auth = new Auth(path.join(home, 'auth.json'));
  const byName = (name: string) => {
    const p = [...kernel.state.people.values()].find((x) => x.name.toLowerCase() === String(name || '').toLowerCase());
    if (!p) throw new Refused(`There is no person called ${name}.`);
    return p;
  };
  try {
    if (cmd === 'init') {
      if (kernel.state.people.size) { console.log(`Already set up in ${home} (${kernel.state.people.size} people).`); return; }
      const name = flag(args, 'person');
      if (!name) throw new Refused('Say who the first person is: rsn init --person NAME');
      const p = kernel.addPerson(name, await loadTemplate());
      console.log(`Created ${home}. ${p.name} is the owner, with ${[...kernel.state.seats.values()].length} seats. Start it with: rsn serve`);
    } else if (cmd === 'person' && args[1] === 'add') {
      const p = kernel.addPerson(args.slice(2).join(' '), await loadTemplate());
      console.log(`Added ${p.name}. They choose a passphrase the first time they sign in.`);
    } else if (cmd === 'person' && args[1] === 'reset') {
      const p = byName(args.slice(2).join(' '));
      auth.reset(p.id);
      console.log(`${p.name} can now set a new passphrase at the sign-in screen.`);
    } else if (cmd === 'service') {
      const label = flag(args, 'label') || 'ai.reason.server';
      if (args[1] === 'install') {
        if (!kernel.state.people.size) throw new Refused('Nothing is set up yet. Run: rsn init --person NAME');
        const host = flag(args, 'host') || process.env.RSN_HOST || '127.0.0.1';
        const port = Number(flag(args, 'port') || process.env.RSN_PORT || 8800);
        kernel.close(); // the service opens the data itself
        const r = installService({ home, host, port, label });
        console.log(`Installed ${label}. Reason now starts at login and restarts if it stops.\n  Service file: ${r.plist}\n  Log: ${r.log}\n  http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`);
        return;
      } else if (args[1] === 'remove') {
        console.log(removeService(label) ? `Removed ${label}. Reason is stopped and will not start at login.` : `${label} was not installed.`);
      } else {
        const st = serviceStatus(label);
        console.log(st ? `${label} is installed${st.pid ? ` and running (process ${st.pid})` : ' but not running; see the log in the data directory'}.` : `${label} is not installed. Install it with: rsn service install`);
      }
    } else if (cmd === 'status') {
      await kernel.probeHands();
      const h = kernel.health();
      console.log(`Data: ${home} · ${h.events} events`);
      for (const p of kernel.state.people.values()) {
        const seats = [...kernel.state.seats.values()].filter((s) => s.person === p.id).map((s) => `${s.name} (${s.hand})`);
        console.log(`Person: ${p.name}${p.owner ? ' (owner)' : ''}${auth.claimed(p.id) ? '' : ' · no passphrase yet'} · seats: ${seats.join(', ')}`);
      }
      for (const x of h.hands) console.log(`Hand: ${x.name} · ${x.installed ? `installed (${x.version})` : 'not installed'}`);
      const on = [...kernel.state.schedules.values()].filter((x) => x.state === 'on').length;
      const notes = [...kernel.state.memory.values()].filter((m) => m.state === 'kept').length;
      console.log(`Schedules on: ${on} · notes kept: ${notes}`);
    } else if (cmd === 'log') {
      for (const e of kernel.log.tail(Number(args[1]) || 20)) {
        const who = e.actor.kind === 'system' ? 'system' : `${e.actor.kind}:${e.actor.id}`;
        console.log(`${String(e.seq).padStart(6)}  ${e.ts}  ${e.type.padEnd(20)} ${e.origin.padEnd(8)} ${who}  ${JSON.stringify(e.data).slice(0, 140)}`);
      }
    } else if (cmd === 'serve') {
      if (!kernel.state.people.size) throw new Refused('Nothing is set up yet. Run: rsn init --person NAME');
      const host = flag(args, 'host') || process.env.RSN_HOST || '127.0.0.1';
      const port = Number(flag(args, 'port') || process.env.RSN_PORT || 8800);
      await kernel.start();
      const server = createServer(kernel, auth);
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
      const hands = kernel.health().hands.filter((h) => h.installed).map((h) => h.name);
      console.log(`Reason is running. Data: ${home}. Hands installed: ${hands.join(', ') || 'none'}.`);
      console.log(`  http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`);
      if (host === '0.0.0.0') {
        console.log(`  http://${hostname()}:${port}/`);
        for (const list of Object.values(networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  http://${a.address}:${port}/`);
      }
      const stop = () => { server.close(); kernel.close(); process.exit(0); };
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
      return; // keep running
    } else {
      console.log(HELP);
      process.exitCode = 1;
    }
  } catch (err) {
    if (err instanceof Refused) { console.error(err.message); process.exitCode = 1; }
    else throw err;
  }
  kernel.close();
}
