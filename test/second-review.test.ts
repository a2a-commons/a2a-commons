import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Task as WireTask } from '@a2a-js/sdk';
import { ClientFactory, ClientFactoryOptions, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import { Commons, MAX_MESSAGES_PER_TASK, type PartIn } from '../src/commons.ts';
import { Refusal } from '../src/errors.ts';
import { APPROVAL } from '../src/names.ts';
import { folder, inMemory, people, rig, sending, textPart } from './rig.ts';

const text = (value: string): PartIn[] => [{ type: 'text', text: value }];
const refused = (reason: string) => (error: unknown): boolean => error instanceof Refusal && error.reason === reason;
const field = (page: string, name: string): string => new RegExp(`name="${name}" value="([^"]*)"`).exec(page)![1]!;
const soon = async (ready: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise((done) => setTimeout(done, 20));
  assert.ok(ready());
};
const run = (args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> =>
  new Promise((done) => {
    const child = spawn(process.execPath, [...process.execArgv.filter((arg) => arg.startsWith('--experimental')), join(import.meta.dirname, '../src/cli.ts'), ...args], { env: { ...process.env, ...env } });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('close', (code) => done({ code, out }));
  });
async function serving(t: TestContext, answer: (url: string, body: string) => object): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => res.setHeader('content-type', 'application/json').end(JSON.stringify(answer(req.url!, body))));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('a page that refused something never sends it again by itself', async (t) => {
  const r = await rig(t);
  const kim = r.web('kim');
  const sent = r.commons.send({ from: 'writer', to: 'kim', parts: text('Delete them?') });
  const page = (await kim.get(`/t/${sent.id}`)).body;
  assert.match(page, /<body data-at=/);
  r.commons.send({ from: 'writer', to: 'kim', taskId: sent.id, parts: text('No, wait') });
  const held = await kim.post(`/t/${sent.id}/reply`, { text: 'Yes, all of them', seen: field(page, 'seen') });
  assert.equal(held.status, 409);
  assert.ok(!held.body.includes('data-at='));
  assert.ok(!held.body.includes('location.reload'));
});

test('a reply written against an older page is held back, whoever else has read the message', async (t) => {
  const r = await rig(t);
  const [laptop, phone] = [r.web('kim'), r.web('kim')];
  const sent = r.commons.send({ from: 'writer', to: 'kim', parts: text('Publish?') });
  const old = field((await laptop.get(`/t/${sent.id}`)).body, 'seen');
  r.commons.send({ from: 'writer', to: 'kim', taskId: sent.id, parts: text('Stop') });
  await phone.get(`/t/${sent.id}`);
  assert.equal((await laptop.post(`/t/${sent.id}/reply`, { text: 'Yes', seen: old })).status, 409);

  const [first, second] = [await r.mcp('checker'), await r.mcp('checker')];
  const work = r.commons.send({ from: 'writer', to: 'checker', parts: text('Publish it') });
  const read = Number(/read (\d+)\.$/.exec((await first('take', { id: work.id })).text)![1]);
  r.commons.send({ from: 'writer', to: 'checker', taskId: work.id, parts: text('Stop, do not publish') });
  await second('check', { id: work.id });
  const early = await first('reply', { id: work.id, read, text: 'Published' });
  assert.equal(early.isError, true);
  assert.match(early.text, /\| Stop, do not publish/);
  const now = Number(/read (\d+)\.$/.exec(early.text)![1]);
  assert.equal((await first('reply', { id: work.id, read: now, text: 'Stopped' })).isError, false);
});

test('only a yes ends a script that asked and waited with 0', async (t) => {
  const bot: string = await serving(t, (url, body) =>
    url.endsWith('agent-card.json')
      ? { name: 'Bot', description: 'x', version: '1', capabilities: {}, defaultInputModes: [], defaultOutputModes: [], securitySchemes: {}, skills: [], supportedInterfaces: [{ url: bot, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }
      : { jsonrpc: '2.0', id: (JSON.parse(body) as { id: number }).id, result: { message: { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'Sorry, no.' }] } } },
  );
  const asked = await run(['send', bot, 'May I?', '--ask', '--wait']);
  assert.match(asked.out, /Sorry, no\./);
  assert.equal(asked.code, 1);
  assert.equal((await run(['send', bot, 'Hello'])).code, 0);
});

test('a script goes on waiting when the commons is away for a moment', async (t) => {
  let polls = 0;
  const task = (state: string): object => ({ id: 't1', contextId: 'c1', status: { state }, artifacts: [], history: [] });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url!.endsWith('agent-card.json')) return void res.setHeader('content-type', 'application/json').end(JSON.stringify({ name: 'x', description: 'x', version: '1', capabilities: {}, defaultInputModes: [], defaultOutputModes: [], securitySchemes: {}, skills: [], supportedInterfaces: [{ url: address, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }));
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      if (method === 'GetTask' && ++polls === 1) return void req.socket.destroy();
      res.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'GetTask' ? task('TASK_STATE_COMPLETED') : { task: task('TASK_STATE_SUBMITTED') } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const waited = await run(['send', address, 'Hello', '--wait']);
  assert.match(waited.out, /Still waiting/);
  assert.match(waited.out, /completed/);
  assert.equal(waited.code, 0);
});

test('the official client finds the card from the address that is printed', async (t) => {
  const r = await rig(t);
  const home = folder(t);
  const printed = (await run(['add', 'person', 'maya', '--owner'], { A2A_COMMONS_HOME: home })) && (await run(['people'], { A2A_COMMONS_HOME: home })).out;
  assert.match(printed, /\/a\/maya\/\n/);
  const factory = new ClientFactory(ClientFactoryOptions.createFrom({ transports: [new JsonRpcTransportFactory()] }, { transports: [new JsonRpcTransportFactory()] }));
  assert.equal((await (await factory.createFromUrl(`${r.url}/a/kim/`)).getAgentCard()).name, 'Kim');
});

test('nobody can fill a message so that it cannot be answered', (t) => {
  const commons = inMemory(t);
  const sent = commons.send({ from: 'writer', to: 'kim', parts: text('Start') });
  for (let i = 1; i < MAX_MESSAGES_PER_TASK; i++) commons.send({ from: 'writer', to: 'kim', taskId: sent.id, parts: text(`${i}`) });
  assert.equal(commons.reply({ taskId: sent.id, by: 'kim', outcome: 'declined', text: 'Enough' }).state, 'rejected');
  const full = commons.send({ from: 'writer', to: 'kim', kind: 'approval', parts: Array.from({ length: 20 }, () => ({ type: 'text' as const, text: 'x'.repeat(99_900) })) });
  assert.equal(commons.decide({ taskId: full.id, by: 'kim', decision: 'declined', note: 'n'.repeat(20_000) }).state, 'completed');
});

test('a person never loses what they wrote', async (t) => {
  const r = await rig(t);
  const kim = r.web('kim');
  const long = '가'.repeat(99_000);
  assert.equal((await kim.post('/new', { to: 'writer', text: long })).status, 303);
  const gone = await kim.post('/new', { to: 'nobody', text: 'Keep me' });
  assert.equal(gone.status, 400);
  assert.match(gone.body, />Keep me<\/textarea>/);

  const sent = r.commons.send({ from: 'writer', to: 'kim', parts: text('Lunch?') });
  r.commons.withdraw(sent.id, 'writer');
  const late = await kim.post(`/t/${sent.id}/reply`, { text: 'Yes please' });
  assert.equal(late.status, 409);
  assert.match(late.body, />Yes please<\/textarea>/);
  const moved = await kim.post('/new', { to: field(late.body, 'to'), conversation: field(late.body, 'conversation'), text: 'Yes please' });
  assert.equal(r.commons.task(moved.headers.get('location')!.slice(3)).contextId, sent.contextId);

  kim.cookie = '';
  const out = await kim.post(`/t/${sent.id}/reply`, { text: 'Still <here>' });
  assert.equal(out.status, 401);
  assert.match(out.body, />Still &lt;here&gt;<\/textarea>/);
});

test('checking the record while another process writes never cries wolf', async (t) => {
  const home = folder(t);
  const path = join(home, 'commons.db');
  const commons = people(new Commons({ path }));
  t.after(() => commons.close());
  const writer = spawn(process.execPath, [
    ...process.execArgv.filter((arg) => arg.startsWith('--experimental')), '--input-type=module', '-e',
    `import { Commons } from ${JSON.stringify(join(import.meta.dirname, '../src/commons.ts'))}; const c = new Commons({ path: ${JSON.stringify(path)} }); for (let i = 0; i < 900; i++) c.withdraw(c.send({ from: 'writer', to: 'checker', parts: [{ type: 'text', text: String(i) }] }).id, 'writer'); c.close();`,
  ]);
  let ended = false;
  writer.on('close', () => (ended = true));
  const verdicts = [];
  while (!ended) {
    verdicts.push(commons.verify());
    await new Promise((done) => setTimeout(done, 1));
  }
  assert.ok(verdicts.length > 10);
  assert.deepEqual(verdicts.filter((verdict) => !verdict.whole), []);
  assert.ok(commons.record({ limit: 5 }).some((line) => line.actor === 'writer'));
});

test('an approval is never quietly turned into a plain message', async (t) => {
  const r = await rig(t);
  const client = await r.a2a('writer', 'kim');
  const sent = (await client.sendMessage(sending([textPart('Here is the plan')]))) as WireTask;
  await assert.rejects(client.sendMessage(sending([textPart('May I go ahead?')], { taskId: sent.id, metadata: { [APPROVAL]: {} } })), /asked for on its own/);
  assert.equal(r.commons.task(sent.id).messages.length, 1);
});

test('an approval still rings after an agent has been chatty', async (t) => {
  const got: string[] = [];
  const hook = await serving(t, (_url, body) => {
    got.push(body);
    return {};
  });
  const r = await rig(t);
  r.commons.setNotify('kim', hook);
  for (let i = 0; i < 12; i++) r.commons.send({ from: 'writer', to: 'kim', parts: text(`${i}`) });
  r.commons.send({ from: 'writer', to: 'kim', kind: 'approval', parts: text('May I?') });
  await soon(() => got.some((line) => /asking for your approval/.test(line)));
});

test('a webhook is small, and a retry does not add another', async (t) => {
  const r = await rig(t);
  const client = await r.a2a('writer', 'checker');
  const request = sending([textPart('Hi')]);
  request.configuration!.taskPushNotificationConfig = { tenant: '', id: '', taskId: '', url: 'http://127.0.0.1:9/', token: 'x'.repeat(5000), authentication: undefined };
  await assert.rejects(client.sendMessage(request), /4,096/);
  request.configuration!.taskPushNotificationConfig.token = 'x';
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(((await client.sendMessage(request)) as WireTask).id);
  assert.equal(new Set(ids).size, 1);
  assert.equal((await client.listTaskPushNotificationConfig({ taskId: ids[0]!, tenant: '', pageSize: 0, pageToken: '' })).configs.length, 1);
});

test('a follow-up sent again after the answer is a retry, not a mistake', (t) => {
  const commons = inMemory(t);
  const sent = commons.send({ from: 'writer', to: 'checker', parts: text('One') });
  const more = { from: 'writer', to: 'checker', taskId: sent.id, messageId: 'm2', parts: text('Two') };
  commons.send(more);
  commons.reply({ taskId: sent.id, by: 'checker', text: 'Done' });
  assert.equal(commons.send(more).state, 'completed');
  assert.throws(() => commons.send({ ...more, messageId: 'm3' }), refused('ended'));
});

test('a question that was answered no longer waits to be read', (t) => {
  const commons = inMemory(t);
  const sent = commons.send({ from: 'writer', to: 'checker', parts: text('Translate') });
  commons.reply({ taskId: sent.id, by: 'checker', outcome: 'question', text: 'Into what?' });
  assert.equal(commons.answersCount('writer'), 1);
  commons.send({ from: 'writer', to: 'checker', taskId: sent.id, parts: text('Korean') });
  assert.equal(commons.answersCount('writer'), 0);
});

test('files are given whole or refused, never broken', async (t) => {
  const r = await rig(t);
  const writer = await r.mcp('writer');
  const good = Buffer.from('a picture').toString('base64');
  assert.equal((await writer('send', { to: 'checker', text: 'x', files: [{ name: 'a.png', base64: `data:image/png;base64,${good}` }] })).isError, false);
  const file = r.commons.waiting('checker')[0]!.messages[0]!.parts[1]!;
  assert.ok(file.type === 'file');
  assert.equal(Buffer.from(r.commons.blob(file.version)).toString(), 'a picture');
  assert.match((await writer('send', { to: 'checker', text: 'x', files: [{ name: 'a.png', base64: 'not base64!' }] })).text, /nothing was sent/);

  const named = r.commons.send({ from: 'writer', to: 'kim', parts: [{ type: 'file', name: `${'a'.repeat(199)}😀.txt`, data: Buffer.from('x') }] }).messages[0]!.parts[0]!;
  assert.ok(named.type === 'file');
  const task = r.commons.waiting('kim')[0]!;
  assert.equal((await r.web('kim').get(`/files/${task.id}/${named.id}`)).status, 200);

  r.commons.share('big', folder(t, Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`${i}.txt`, '']))));
  assert.match((await writer('files', { share: 'big' })).text, /the first 500 of 501/);
});

test('there is always an owner', (t) => {
  const commons = inMemory(t);
  for (const agent of ['writer', 'checker']) commons.removeParticipant(agent);
  assert.throws(() => commons.removeParticipant('kim'), refused('conflict'));
  commons.addParticipant({ name: 'lee', kind: 'person', owner: true });
  commons.removeParticipant('kim');
});

test('an ended key is told so, even where many wrong ones were tried', async (t) => {
  const r = await rig(t);
  const { id, secret } = r.commons.issue('checker', 'key');
  r.commons.endCredential(id);
  const wait = async (key: string): Promise<number> => (await fetch(`${r.url}/wait`, { headers: { authorization: `Bearer ${key}` } })).status;
  for (let i = 0; i < 25; i++) await wait(`wrong-${i}`);
  assert.equal(await wait('wrong'), 429);
  assert.equal(await wait(secret), 401);
});

test('watch says when it was given the wrong address', async (t) => {
  const r = await rig(t);
  const watched = await run(['watch', `${r.url}/a/checker`, '--run', 'true'], { A2A_COMMONS_KEY: r.key('checker') });
  assert.equal(watched.code, 1);
  assert.match(watched.out, /There is no commons at/);
});
