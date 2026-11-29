import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agy, codex } from '../core/hands.ts';
import { openGate, sealAvailable, sealCommand, sealProfile } from '../core/seal.ts';

function connect(port: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.once('data', (d) => { resolve(String(d).split('\r\n')[0]); s.destroy(); });
    s.once('error', reject);
  });
}

test('the gate refuses every host that is not listed', async () => {
  const gate = await openGate(['provider.example']);
  try {
    for (const target of ['evil.example:443', 'notprovider.example:443', 'provider.example.evil.test:443', 'provider.example:80', '127.0.0.1:443', '93.184.216.34:443']) {
      assert.match(await connect(gate.port, target), / 403 /, target);
    }
    const plain = await new Promise<number>((resolve) => http.get({ host: '127.0.0.1', port: gate.port, path: 'http://provider.example/' }, (r) => { r.resume(); resolve(r.statusCode!); }));
    assert.equal(plain, 403);
    assert.ok(gate.refused.includes('evil.example:443'));
  } finally { gate.close(); }
});

test('the gate passes a listed host and the names under it', async () => {
  // A name that cannot resolve: a pass shows as a dropped connection, not a 403.
  const gate = await openGate(['provider.invalid']);
  try {
    for (const target of ['provider.invalid:443', 'api.provider.invalid:443']) {
      const got = await new Promise<string>((resolve) => {
        const s = net.connect(gate.port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`));
        s.once('data', (d) => resolve(String(d))); s.once('close', () => resolve('closed')); s.once('error', () => resolve('closed'));
      });
      assert.equal(got, 'closed', target);
    }
    assert.deepEqual(gate.refused, []);
  } finally { gate.close(); }
});

test('codex and agy count as sealed exactly where the sandbox exists', () => {
  assert.equal(codex.sealed, sealAvailable());
  assert.equal(agy.sealed, sealAvailable());
  assert.match(agy.caveat || '', /search/);
});

const run = (cmd: string, args: string[], env: Record<string, string>) => new Promise<{ code: number; out: string }>((resolve) =>
  execFile(cmd, args, { env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, out: stdout + stderr })));

test('a sealed program reads its scratch folder and nothing private, cannot write outside, start a shell or reach the network', { skip: !sealAvailable() }, async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'rsn-seal-test-')));
  const scratch = path.join(base, 'scratch'), secret = path.join(base, 'secret.txt');
  mkdirSync(scratch);
  writeFileSync(path.join(scratch, 'mine.txt'), 'scratch text');
  writeFileSync(secret, 'private text');
  const srv = http.createServer((_q, r) => r.end('local service')).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const gate = await openGate([]);
  try {
    const profile = path.join(base, 'p.sb');
    const sealed = (program: string, args: string[], exec: string[] = []) => {
      writeFileSync(profile, sealProfile({ hosts: [], state: [], exec }, { program, scratch, port: gate.port }));
      const c = sealCommand(profile, program, args, scratch, gate.port);
      return run(c.cmd, c.args, c.env);
    };
    assert.deepEqual(await sealed('/bin/cat', [path.join(scratch, 'mine.txt')]), { code: 0, out: 'scratch text' });
    const read = await sealed('/bin/cat', [secret]);
    assert.equal(read.code, 1); assert.doesNotMatch(read.out, /private text/);
    assert.equal((await sealed('/bin/ls', [path.join(process.env.HOME!, 'Documents')])).code, 1);
    assert.equal((await sealed('/usr/bin/touch', [path.join(base, 'made.txt')])).code, 1);
    assert.equal((await sealed('/usr/bin/touch', [path.join(scratch, 'made.txt')])).code, 0);
    // env may start only itself, so it cannot start a shell.
    assert.equal((await sealed('/usr/bin/env', ['/bin/sh', '-c', 'echo hi'])).code, 1);
    // curl is allowed to start here, to show the network rule and not the program rule is what stops it.
    const port = (srv.address() as net.AddressInfo).port;
    const direct = await sealed('/usr/bin/curl', ['-s', '-m', '5', '--noproxy', '*', `http://127.0.0.1:${port}/`]);
    assert.equal(direct.code, 1); assert.doesNotMatch(direct.out, /local service/);
    const viaGate = await sealed('/usr/bin/curl', ['-s', '-m', '8', '-o', '/dev/null', '-w', '%{http_connect}', 'https://example.com/']);
    assert.match(viaGate.out, /403/);
  } finally { gate.close(); srv.close(); rmSync(base, { recursive: true, force: true }); }
});
