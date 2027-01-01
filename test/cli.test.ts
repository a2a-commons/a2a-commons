import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { folder } from './rig.ts';

const CLI = join(import.meta.dirname, '../src/cli.ts');
const NODE = ['--experimental-strip-types', '--no-warnings', CLI];

function shell(home: string) {
  return (args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> =>
    new Promise((done) => {
      execFile(process.execPath, [...NODE, ...args], { env: { ...process.env, A2A_COMMONS_HOME: home, ...env } }, (error, out, err) => done({ code: error ? Number(error.code) : 0, out, err }));
    });
}

async function started(t: TestContext, home: string): Promise<string> {
  const child = spawn(process.execPath, [...NODE, 'start', '--port', '0', '--name', 'Kim Lee'], { env: { ...process.env, A2A_COMMONS_HOME: home } });
  const ended = new Promise((done) => child.once('close', done));
  t.after(async () => {
    child.kill();
    await ended;
  });
  let out = '';
  return new Promise((done, fail) => {
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('add your first agent') || out.includes('For a link')) done(out);
    });
    child.once('close', () => fail(new Error(`it ended: ${out}`)));
  });
}

test('from nothing to an answered message, by command line alone', async (t) => {
  const home = folder(t);
  const run = shell(home);
  const first = await started(t, home);
  const url = /running at (\S+)/.exec(first)![1]!;
  assert.match(first, /sign-in\?key=a2ac_/);

  const writer = (await run(['add', 'agent', 'writer'])).out;
  assert.match(writer, /acting for kim-lee/);
  const key = /(a2ac_\S+)/.exec(writer)![1]!;
  const checkerKey = /(a2ac_\S+)/.exec((await run(['add', 'agent', 'checker', '--title', 'Checker'])).out)![1]!;

  const marker = join(home, 'ran');
  const watcher = spawn(process.execPath, [...NODE, 'watch', url, '--run', `echo x >> '${marker}'`], { env: { ...process.env, A2A_COMMONS_KEY: checkerKey } });
  t.after(() => watcher.kill());

  const sent = await run(['send', `${url}/a/checker`, 'Look at this', '--file', CLI], { A2A_COMMONS_KEY: key });
  assert.equal(sent.code, 0, sent.err);
  const until = Date.now() + 8000;
  while (!existsSync(marker) && Date.now() < until) await new Promise((done) => setTimeout(done, 50));
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(readFileSync(marker, 'utf8'), 'x\n');

  const record = await run(['record']);
  assert.match(record.out, /writer for kim-lee  sent/);
  assert.match((await run(['record', '--verify'])).out, /All \d+ lines and 1 message check out/);
  const keys = await run(['keys']);
  assert.ok(!keys.out.includes('a2ac_'));
  const id = /^(\S+)  writer/m.exec(keys.out)![1]!;
  await run(['revoke', id]);
  assert.notEqual((await run(['send', `${url}/a/checker`, 'again'], { A2A_COMMONS_KEY: key })).code, 0);
});

test('mistakes are answered in a sentence', async (t) => {
  const run = shell(folder(t));
  for (const args of [['nonsense'], ['add', 'agent'], ['add', 'agent', 'x'], ['share', 'a', '/nowhere/at/all'], ['start', '--nope'], ['clear']]) {
    const { code, err } = await run(args);
    assert.equal(code, 1, args.join(' '));
    assert.ok(err.length > 5 && !err.includes('    at '), `${args.join(' ')}: ${err}`);
  }
  assert.match((await run(['help'])).out, /Communication and context sharing/);
});
