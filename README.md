# Reason

A personal, self-hosted system of seats that do work for you and say where their answers come from.

This is an early build. It runs on one machine and does a small number of things properly. The list of what is not built yet is at the bottom.

## Run it

Needs Node 24 or later and nothing else. For real answers, install at least one model client and sign in to it: `claude`, `codex` or `agy`.

```sh
node bin/rsn.mjs init --person "Your name"
node bin/rsn.mjs serve
```

Open `http://127.0.0.1:8800/`, pick your face and choose a passphrase.

- **No model account?** Run with `RSN_HANDS=echo`. Seats answer with canned text; the words `/doc`, `/page`, `/approve`, `/remember`, `/schedule`, `/web` and `/files` in a message produce a sample document, page, approval card, note, schedule, web lookup and folder listing.
- **Keep it running (macOS):** `node bin/rsn.mjs service install --host 0.0.0.0` starts it now, at every login, and again if it stops. `rsn service remove` undoes that. The log is `serve.log` in the data directory.
- **Other devices on your network:** `node bin/rsn.mjs serve --host 0.0.0.0`. Set every person's passphrase first; an unclaimed person can be claimed by whoever opens the page first.
- **Your data** is in `~/.reason` (or `$RSN_HOME`), never in this directory.

## What it does today

- **Seats.** Each person gets three seats (Chief of Staff, Research, Builder). You talk to one seat at a time; each seat works on one task at a time, and different seats work in parallel.
- **Artifacts.** A seat hands over longer work as a document or a page. It opens on the canvas, is kept as numbered revisions, and can be shared into a room. Every revision stays readable: step back through them, see what changed between two, and make an earlier one current again (which adds a revision and removes none).
- **Connections.** Read-only access you give your seats: the public web (search and reading pages) and folders on the machine. Make one on the Connections page, or let a seat ask with an approval card; the card is worded by Reason, not by the model, and granting it lets the seat carry on. Reason does the looking up itself: the seat asks, Reason reads, and every lookup is listed under the answer and written to the event log. Connections are never used in rooms.
- **Approval cards.** A seat that needs access asks; you grant or decline, and the decision is recorded. Requests for anything other than the web or a folder (an account, a calendar) are recorded and connect nothing.
- **Memory.** Notes kept across threads. You add them on the Memory page, or a seat keeps one when you tell it something lasting. Every seat is shown the workspace's notes at the start of a turn, each marked as told by you or noted by a seat and not checked. You can forget any note. Notes are never shown in rooms.
- **Schedules.** A seat starts work by the clock: at a time of day on chosen days, at an interval, or once. You make one on the Schedules page, or ask a seat, which can only propose it; you turn it on. Each schedule keeps its own thread, so a run can see the earlier ones. A run missed while the system was off happens once when it is back, and says it is late. Times are the machine's local time.
- **People and rooms.** Every person has a private workspace behind a passphrase. A room is a thread shared by several people.
- **Health.** A page of figures the system measured itself: which model clients are installed, whether their last run worked, work done and failed.

## How it is built

| Part | File | What it is |
|---|---|---|
| Object model | `core/model.ts` | Person, seat, thread, message, task, artifact, approval, note, schedule, and the function that applies an event |
| Event log | `core/store.ts` | One append-only table. The database refuses edits and deletions |
| Kernel | `core/kernel.ts` | Commands in, events out; the task lanes; memory; the schedule clock; what each person may see |
| Cadence | `core/cadence.ts` | Reading "every weekday at 07:30" or "every 2h", and working out the next run |
| Reply protocol | `core/protocol.ts` | The prompt a seat gets, and how artifacts, approval requests, notes and schedule proposals are read out of its reply |
| Hands | `core/hands.ts` | Adapters for the model clients. A hand takes text and returns text |
| Lookups | `core/tools.ts` | What a seat can ask Reason to read: web pages, web search, and files in a connected folder, with the limits enforced here |
| Login | `core/auth.ts` | Passphrases and sessions, kept out of the event log |
| Server | `core/server.ts` | A small JSON API and a change stream |
| Service | `core/service.ts` | Auto-start through launchd on macOS |
| Shell | `shell/index.html` | The whole interface, one file, no build step |

Rules the code keeps:

- **The event log is the only truth.** State is rebuilt from it at start. `rsn log` prints it.
- **Every event says where it came from:** measured by the system, entered by a person, or drafted by a model.
- **Model output is untrusted.** Hands run with their tools switched off. Replies are escaped before they are shown, and pages are displayed in a sandbox with scripts disabled.
- **A model never touches a file or the network itself.** It writes a request; Reason carries it out under fixed limits. Lookups only read. Web lookups refuse this machine, the local network and Tailscale addresses, checked on the address actually connected to. File lookups stay inside the connected folder: `..`, links that lead out and hidden files are refused, and your home folder, hidden folders, system folders and Reason's own data cannot be connected at all.
- **Only a sealed hand gets lookups.** `claude` runs with every tool off. `codex` and `agy` cannot switch theirs off, so on macOS each run goes inside the system sandbox (`core/seal.ts`): the client reads only its own login and a scratch folder, writes only there, can start no other program, and reaches the network only through a gate that passes its provider's hosts. Your own `codex` settings, connectors and plugins are ignored for these runs. `agy` keeps one tool, a Google search that goes only to Google and is not listed under Sources. On other systems `codex` and `agy` are not sealed and are not given connections: otherwise a web page could talk one into reading a private file and putting it in an address. With something connected, a seat set to "auto" uses a sealed hand.
- **Only the owner connects folders.** Everyone in a deployment shares the machine's files, so other people can connect the web but not folders.
- **What is read from outside is material, not instructions.** Seats are told so. This lowers the risk that a page steers a seat; it does not remove it. A seat with the web connected could be talked into putting something from the conversation or your notes into an address it asks for, which is why every address is listed under the answer.
- **A note is a pointer, not proof.** Seats are told so, and told who each note came from.
- **A model cannot start recurring work by itself.** A schedule a seat proposes does nothing until its person turns it on.
- **Failures are shown.** A hand that fails is reported in the thread and on the Health page.

## Tests

```sh
npm test
```

## Not built yet

Self-improvement runs, connections to accounts and anything that writes (connections today are the web and folders, read-only, text files only: no PDF or Office files, and no pages that need a browser to render), search over memory (today every note is shown, newest first, up to a size limit), a check of each piece of work by a seat that did not write it, hands on other machines, peer-to-peer between deployments, remote access, and the research workspace.
