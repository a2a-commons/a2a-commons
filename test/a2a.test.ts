import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { type StreamResponse, type Task, TaskState } from '@a2a-js/sdk';
import { asking, filePart, rig, sending, textPart } from './rig.ts';

const asTask = (result: unknown): Task => {
  assert.ok(result && typeof result === 'object' && 'status' in result);
  return result as Task;
};
const words = (task: Task): string[] => task.artifacts.flatMap((a) => a.parts).map((p) => (p.content?.$case === 'text' ? p.content.value : JSON.stringify(p.content?.value)));

for (const how of [{ name: 'JSON-RPC', rest: false }, { name: 'HTTP+JSON', rest: true }]) {
  test(`${how.name}: a message is left, answered later, and read back`, async (t) => {
    const r = await rig(t);
    const client = await r.a2a('writer', 'checker', how);
    const sent = asTask(await client.sendMessage(sending([textPart('Check this'), filePart('draft.md', '# Draft')])));
    assert.equal(sent.status?.state, TaskState.TASK_STATE_SUBMITTED);
    const waiting = r.commons.waiting('checker')[0]!;
    assert.equal(waiting.id, sent.id);
    const file = waiting.messages[0]!.parts[1]!;
    assert.ok(file.type === 'file');
    assert.equal(Buffer.from(r.commons.file(sent.id, file.id, 'checker').data).toString(), '# Draft');
    r.commons.reply({ taskId: sent.id, by: 'checker', text: 'Good to go' });
    const back = asTask(await client.getTask({ id: sent.id, tenant: '' }));
    assert.equal(back.status?.state, TaskState.TASK_STATE_COMPLETED);
    assert.deepEqual(words(back), ['Good to go']);
  });
}

test('an A2A 0.3 client can leave a message and read the answer', async (t) => {
  const r = await rig(t);
  const client = await r.a2a('writer', 'checker', { version: '0.3' });
  const sent = asTask(await client.sendMessage(sending([textPart('Hello from 0.3')])));
  r.commons.reply({ taskId: sent.id, by: 'checker', text: 'Hello back' });
  const back = asTask(await client.getTask({ id: sent.id, tenant: '' }));
  assert.equal(back.status?.state, TaskState.TASK_STATE_COMPLETED);
  assert.deepEqual(words(back), ['Hello back']);
});

test('a blocking send answers as soon as there is an answer, and lets go when there is none', async (t) => {
  const r = await rig(t, { blockingMs: 1500 });
  const client = await r.a2a('writer', 'checker');
  r.commons.on('arrival', (task) => setTimeout(() => task.recipient === "checker" && r.commons.reply({ taskId: task.id, by: "checker", text: "Quick" }), 50));
  const began = Date.now();
  const quick = asTask(await client.sendMessage(sending([textPart('Now?')], {}, false)));
  assert.equal(quick.status?.state, TaskState.TASK_STATE_COMPLETED);
  assert.ok(Date.now() - began < 1400);
  const person = await r.a2a('writer', 'kim');
  const held = asTask(await person.sendMessage(sending([textPart('Are you there?')], {}, false)));
  assert.equal(held.status?.state, TaskState.TASK_STATE_SUBMITTED);
});

test('a stream follows a task to its end', async (t) => {
  const r = await rig(t);
  const client = await r.a2a('writer', 'checker');
  const seen: string[] = [];
  for await (const event of client.sendMessageStream(sending([textPart('Follow me')]))) {
    seen.push(event.payload!.$case);
    if (event.payload?.$case !== 'task') continue;
    const { id } = event.payload.value;
    setTimeout(() => r.commons.take(id, 'checker'), 20);
    setTimeout(() => r.commons.progress(id, 'checker', 'Halfway'), 40);
    setTimeout(() => r.commons.reply({ taskId: id, by: 'checker', text: 'Done' }), 60);
  }
  assert.deepEqual(seen, ['task', 'statusUpdate', 'statusUpdate', 'artifactUpdate', 'statusUpdate']);
  const ended = r.commons.list({ sender: 'writer', limit: 1 }).tasks[0]!;
  await assert.rejects(async () => {
    for await (const _ of client.resubscribeTask({ id: ended.id, tenant: '' }));
  });
});

test("a person's yes comes back as data an agent can act on", async (t) => {
  const r = await rig(t);
  const client = await r.a2a('writer', 'kim');
  const sent = asTask(await client.sendMessage(sending([textPart('Publish version 3?')], asking)));
  const page = await r.web('kim').post(`/t/${sent.id}/decide`, { decision: 'approved', note: 'Go' });
  assert.equal(page.status, 303);
  const back = asTask(await client.getTask({ id: sent.id, tenant: '' }));
  assert.deepEqual(back.artifacts[0]?.parts[0]?.content, { $case: 'data', value: { decision: 'approved', note: 'Go' } });
});

test("a caller sees and cancels only what it sent", async (t) => {
  const r = await rig(t);
  const writer = await r.a2a('writer', 'kim');
  const checker = await r.a2a('checker', 'kim');
  const sent = asTask(await writer.sendMessage(sending([textPart('Mine')])));
  await assert.rejects(checker.getTask({ id: sent.id, tenant: '' }), /no task/i);
  await assert.rejects(checker.cancelTask({ id: sent.id, tenant: '', metadata: undefined }), /no task/i);
  const list = { tenant: '', contextId: '', status: TaskState.TASK_STATE_UNSPECIFIED, pageToken: '', statusTimestampAfter: undefined };
  assert.equal((await checker.listTasks(list)).tasks.length, 0);
  assert.equal((await writer.listTasks(list)).totalSize, 1);
  assert.equal((await writer.cancelTask({ id: sent.id, tenant: '', metadata: undefined })).status?.state, TaskState.TASK_STATE_CANCELED);
  await assert.rejects(writer.cancelTask({ id: sent.id, tenant: '', metadata: undefined }));
});

test('the list comes in pages, newest first, with nothing twice', async (t) => {
  const r = await rig(t);
  const client = await r.a2a('writer', 'checker');
  const ids = Array.from({ length: 7 }, (_, i) => r.commons.send({ from: 'writer', to: 'checker', parts: [{ type: 'text', text: String(i) }] }).id);
  const found: string[] = [];
  let pageToken = '';
  do {
    const page = await client.listTasks({ tenant: '', contextId: '', status: TaskState.TASK_STATE_UNSPECIFIED, pageToken, pageSize: 3, statusTimestampAfter: undefined });
    found.push(...page.tasks.map((task) => task.id));
    pageToken = page.nextPageToken;
  } while (pageToken);
  assert.deepEqual(found, ids.reverse());
});

async function receiver(t: TestContext, statusFor: (n: number) => number): Promise<{ url: string; got: { body: StreamResponse; headers: Record<string, unknown> }[] }> {
  const got: { body: StreamResponse; headers: Record<string, unknown> }[] = [];
  let calls = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const status = statusFor(++calls);
      if (status === 200) got.push({ body: JSON.parse(Buffer.concat(chunks).toString()), headers: req.headers });
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, got };
}
const soon = async (ready: () => boolean): Promise<void> => {
  const until = Date.now() + 3000;
  while (!ready() && Date.now() < until) await new Promise((done) => setTimeout(done, 10));
  assert.ok(ready(), 'it never happened');
};

test('a webhook is told each step in order, and again after the receiver fails', async (t) => {
  const r = await rig(t);
  const hook = await receiver(t, (n) => (n <= 2 ? 500 : 200));
  const client = await r.a2a('writer', 'checker');
  const request = sending([textPart('Tell me')]);
  request.configuration!.taskPushNotificationConfig = { tenant: '', id: 'h1', taskId: '', url: hook.url, token: 'mine', authentication: { scheme: 'Bearer', credentials: 'abc' } };
  const sent = asTask(await client.sendMessage(request));
  r.commons.take(sent.id, 'checker');
  r.commons.reply({ taskId: sent.id, by: 'checker', text: 'Done' });
  await soon(() => hook.got.length === 3);
  assert.deepEqual(hook.got.map((g) => Object.keys(g.body)[0]), ['statusUpdate', 'artifactUpdate', 'statusUpdate']);
  assert.equal(hook.got[0]!.headers['authorization'], 'Bearer abc');
  assert.equal(hook.got[0]!.headers['x-a2a-notification-token'], 'mine');
  assert.equal(hook.got[0]!.headers['content-type'], 'application/a2a+json');
});

test('a webhook cannot be pointed at a private network', async (t) => {
  const r = await rig(t, { allowPrivateWebhooks: false });
  const client = await r.a2a('writer', 'checker');
  const sent = asTask(await client.sendMessage(sending([textPart('Hi')])));
  for (const url of ['http://127.0.0.1/x', 'http://localhost/x', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/x', 'http://[::ffff:10.0.0.1]/x', 'http://2130706433/x', 'http://0x7f.1/x', 'http://10.1.2.3/x', 'file:///etc/passwd', 'not a url']) {
    await assert.rejects(client.createTaskPushNotificationConfig({ tenant: '', id: '', taskId: sent.id, url, token: '', authentication: undefined }), url);
  }
});

test('the card says plainly that delivery is held', async (t) => {
  const r = await rig(t);
  const card = (await (await fetch(`${r.url}/a/kim/.well-known/agent-card.json`, { headers: { 'a2a-version': '1.0' } })).json()) as { capabilities: { extensions: { uri: string; params?: unknown }[] }; supportedInterfaces: { url: string }[] };
  assert.ok(card.capabilities.extensions.some((e) => e.uri.includes('held-delivery')));
  assert.ok(card.capabilities.extensions.some((e) => e.uri.includes('approval')));
  assert.ok(card.supportedInterfaces.every((i) => i.url.startsWith(r.url)));
  assert.equal((await fetch(`${r.url}/a/nobody/.well-known/agent-card.json`)).status, 404);
});
