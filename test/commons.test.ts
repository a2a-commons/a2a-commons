import assert from 'node:assert/strict';
import { statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Commons, TAKEN_FOR_MS } from '../src/commons.ts';
import { Refusal, type Reason } from '../src/errors.ts';
import { folder, inMemory, people } from './rig.ts';

const text = (value: string) => [{ type: 'text' as const, text: value }];
const refused = (reason: Reason) => (error: unknown) => error instanceof Refusal && error.reason === reason;

test('a message waits until its recipient looks, and the answer waits for the sender', (t) => {
  const commons = inMemory(t);
  const sent = commons.send({ from: 'writer', to: 'checker', parts: text('Check the draft') });
  assert.equal(sent.state, 'submitted');
  assert.equal(sent.onBehalfOf, 'kim');
  assert.deepEqual(commons.waiting('checker').map((m) => m.id), [sent.id]);
  assert.deepEqual(commons.waiting('writer'), []);
  commons.take(sent.id, 'checker');
  assert.deepEqual(commons.waiting('checker'), []);
  commons.reply({ taskId: sent.id, by: 'checker', text: 'Looks right' });
  assert.equal(commons.answers('writer')[0]?.state, 'completed');
  commons.markSeen(sent.id, 'writer');
  assert.deepEqual(commons.answers('writer'), []);
});

test('only one session gets a message, and it comes back when that session goes quiet', (t) => {
  let now = Date.parse('2027-01-01T00:00:00Z');
  const commons = inMemory(t, () => new Date(now));
  const sent = commons.send({ from: 'writer', to: 'checker', parts: text('One job') });
  commons.take(sent.id, 'checker');
  assert.throws(() => commons.take(sent.id, 'checker'), refused('taken'));
  now += TAKEN_FOR_MS + 1;
  assert.deepEqual(commons.waiting('checker').map((m) => m.id), [sent.id]);
  commons.take(sent.id, 'checker');
  commons.putBack(sent.id, 'checker');
  assert.equal(commons.waiting('checker').length, 1);
});

test('the same message sent twice arrives once, and different words under its id are another message', (t) => {
  const commons = inMemory(t);
  let arrivals = 0;
  commons.on('arrival', () => void arrivals++);
  const first = commons.send({ from: 'writer', to: 'checker', messageId: 'm1', parts: text('Once') });
  const again = commons.send({ from: 'writer', to: 'checker', messageId: 'm1', parts: text('Once') });
  assert.equal(first.id, again.id);
  assert.notEqual(commons.send({ from: 'writer', to: 'checker', messageId: 'm1', parts: text('Twice') }).id, first.id);
  commons.send({ from: 'writer', to: 'checker', taskId: first.id, messageId: 'm2', parts: text('And this') });
  commons.send({ from: 'writer', to: 'checker', taskId: first.id, messageId: 'm2', parts: text('And this') });
  assert.equal(commons.task(first.id).messages.length, 2);
  assert.equal(arrivals, 3);
});

test('a question goes back to the sender, and their answer brings it back', (t) => {
  const commons = inMemory(t);
  const sent = commons.send({ from: 'writer', to: 'checker', parts: text('Translate it') });
  commons.take(sent.id, 'checker');
  commons.reply({ taskId: sent.id, by: 'checker', outcome: 'question', text: 'Into which language?' });
  assert.equal(commons.answers('writer')[0]?.state, 'input_required');
  assert.deepEqual(commons.waiting('checker'), []);
  commons.send({ from: 'writer', to: 'checker', taskId: sent.id, parts: text('Korean') });
  assert.equal(commons.waiting('checker')[0]?.id, sent.id);
  assert.equal(commons.task(sent.id).messages.length, 3);
});

test('only the person asked can approve, and an agent never can', (t) => {
  const commons = inMemory(t);
  commons.addParticipant({ name: 'lee', kind: 'person' });
  const asked = commons.send({ from: 'writer', to: 'kim', kind: 'approval', parts: text('Publish it?') });
  for (const by of ['writer', 'checker']) assert.throws(() => commons.decide({ taskId: asked.id, by, decision: 'approved' }), refused('not_allowed'));
  assert.throws(() => commons.decide({ taskId: asked.id, by: 'lee', decision: 'approved' }), refused('not_found'));
  assert.throws(() => commons.reply({ taskId: asked.id, by: 'kim', text: 'sure' }), refused('not_allowed'));
  assert.throws(() => commons.decide({ taskId: asked.id, by: 'kim', decision: 'changes' }), refused('invalid'));
  const done = commons.decide({ taskId: asked.id, by: 'kim', decision: 'changes', note: 'Shorter' });
  assert.deepEqual(done.messages.at(-1)?.parts[0], { type: 'data', data: { decision: 'changes', note: 'Shorter' } });
  assert.throws(() => commons.decide({ taskId: asked.id, by: 'kim', decision: 'approved' }), refused('ended'));
  assert.throws(() => commons.send({ from: 'writer', to: 'checker', kind: 'approval', parts: text('You say yes?') }), refused('invalid'));
});

test('keys belong to agents and web sessions to people', (t) => {
  const commons = inMemory(t);
  assert.throws(() => commons.issue('kim', 'key'), refused('not_allowed'));
  assert.throws(() => commons.issue('kim', 'oauth_access'), refused('not_allowed'));
  assert.throws(() => commons.issue('writer', 'sign_in'), refused('not_allowed'));
  const key = commons.issue('writer', 'key');
  assert.equal(commons.authenticate(key.secret, ['key'])?.participant.name, 'writer');
  assert.equal(commons.authenticate(key.secret, ['session']), null);
  commons.revoke(key.id);
  assert.equal(commons.authenticate(key.secret, ['key']), null);
  const link = commons.issue('kim', 'sign_in').secret;
  assert.ok(commons.spendSignIn(link));
  assert.equal(commons.spendSignIn(link), null);
});

test('no key is kept in a readable form', (t) => {
  const commons = inMemory(t);
  const { secret } = commons.issue('writer', 'key');
  assert.ok(!JSON.stringify(commons.db.prepare('SELECT * FROM credentials').all()).includes(secret));
});

test('somebody removed is out at once, and their name is never given to another', (t) => {
  const commons = inMemory(t);
  const { secret } = commons.issue('writer', 'key');
  commons.removeParticipant('writer');
  assert.equal(commons.authenticate(secret, ['key']), null);
  assert.throws(() => commons.addParticipant({ name: 'writer', kind: 'agent' }), refused('conflict'));
  assert.throws(() => commons.addParticipant({ name: 'owner', kind: 'agent' }), refused('invalid'));
});

test('an agent held to certain recipients reaches only them', (t) => {
  const commons = inMemory(t);
  commons.addParticipant({ name: 'guest', kind: 'agent', mayWrite: ['checker'] });
  assert.deepEqual(commons.reachableBy('guest').map((p) => p.name), ['checker']);
  commons.send({ from: 'guest', to: 'checker', parts: text('Hello') });
  assert.throws(() => commons.send({ from: 'guest', to: 'kim', parts: text('Hello') }), refused('not_allowed'));
});

test('nobody reads, joins or answers what is between two others', (t) => {
  const commons = inMemory(t);
  const sent = commons.send({ from: 'writer', to: 'kim', parts: text('Private') });
  assert.throws(() => commons.taskFor(sent.id, 'checker'), refused('not_found'));
  assert.throws(() => commons.recordOf(sent.id, 'checker'), refused('not_found'));
  assert.throws(() => commons.take(sent.id, 'checker'), refused('not_found'));
  assert.throws(() => commons.withdraw(sent.id, 'checker'), refused('not_found'));
  commons.send({ from: 'checker', to: 'kim', contextId: sent.contextId, parts: text('Me too') });
  assert.deepEqual(commons.list({ either: 'checker', contextId: sent.contextId, limit: 10 }).tasks.map((found) => found.sender), ['checker']);
  assert.throws(() => commons.send({ from: 'checker', to: 'kim', taskId: sent.id, parts: text('Me too') }), refused('not_found'));
});

test('a shared file is sent at its exact version, and a later change is told', (t) => {
  const commons = inMemory(t);
  const path = folder(t, { 'plan.md': 'first' });
  commons.share('work', path);
  const sent = commons.send({ from: 'writer', to: 'checker', parts: [{ type: 'shared', share: 'work', path: 'plan.md' }] });
  const part = sent.messages[0]!.parts[0]!;
  assert.ok(part.type === 'file');
  assert.equal(commons.file(sent.id, part.id, 'checker').current, 'same');
  writeFileSync(join(path, 'plan.md'), 'second');
  const later = commons.file(sent.id, part.id, 'checker');
  assert.equal(later.current, 'changed');
  assert.equal(Buffer.from(later.data).toString(), 'first');
  unlinkSync(join(path, 'plan.md'));
  assert.equal(commons.file(sent.id, part.id, 'checker').current, 'gone');
});

test('an approved file is sent on as the very file that was approved, and only by who could open it', (t) => {
  const commons = inMemory(t);
  const asked = commons.send({ from: 'writer', to: 'kim', kind: 'approval', parts: [{ type: 'file', name: 'post.md', data: Buffer.from('Final text') }] });
  const shown = asked.messages[0]!.parts[0]!;
  assert.ok(shown.type === 'file');
  commons.decide({ taskId: asked.id, by: 'kim', decision: 'approved' });
  const forward = [{ type: 'forward' as const, taskId: asked.id, fileId: shown.id }];
  const sent = commons.send({ from: 'writer', to: 'checker', parts: forward });
  const part = sent.messages[0]!.parts[0]!;
  assert.ok(part.type === 'file');
  assert.equal(part.version, shown.version);
  assert.equal(Buffer.from(commons.file(sent.id, part.id, 'checker').data).toString(), 'Final text');
  assert.throws(() => commons.send({ from: 'checker', to: 'kim', parts: forward }), refused('not_found'));
});

test('a share gives out nothing outside its folder', (t) => {
  const commons = inMemory(t);
  const outside = folder(t, { 'secret.txt': 'secret' });
  const path = folder(t, { 'ok.txt': 'ok', '.env': 'KEY=1' });
  symlinkSync(join(outside, 'secret.txt'), join(path, 'link.txt'));
  symlinkSync(outside, join(path, 'linked'));
  commons.share('work', path);
  const place = commons.place('work');
  for (const bad of ['../secret.txt', join(outside, 'secret.txt'), 'link.txt', 'linked/secret.txt', '.env', './.env', 'ok.txt\0', `../${outside.split('/').at(-1)}/secret.txt`]) {
    assert.throws(() => place.read(bad), refused('not_found'), bad);
  }
  assert.deepEqual(place.list('').items.map((f) => f.path), ['ok.txt']);
  assert.throws(() => place.list('..'), refused('not_found'));
});

test('a folder shared with one agent is not there for another', (t) => {
  const commons = inMemory(t);
  commons.share('notes', folder(t, { 'a.md': 'a' }), ['writer']);
  assert.equal(commons.shares('writer').length, 1);
  assert.equal(commons.shares('checker').length, 0);
  assert.throws(() => commons.send({ from: 'checker', to: 'writer', parts: [{ type: 'shared', share: 'notes', path: 'a.md' }] }), refused('not_found'));
});

test('a change to any line of the record shows', (t) => {
  const commons = inMemory(t);
  commons.send({ from: 'writer', to: 'checker', parts: text('Hello') });
  const verdict = commons.verify();
  assert.ok(verdict.whole);
  assert.throws(() => commons.db.exec("UPDATE record SET actor = 'kim' WHERE seq = 2"), /append-only/);
  assert.throws(() => commons.db.exec('DELETE FROM record'), /append-only/);
  commons.db.exec('DROP TRIGGER record_is_never_changed; DROP TRIGGER record_is_never_deleted');
  commons.db.exec("UPDATE record SET actor = 'kim' WHERE seq = 2");
  const changed = commons.verify();
  assert.ok(!changed.whole && changed.brokenAt === 2);
  commons.db.exec('DELETE FROM record WHERE seq = 2');
  assert.ok(!commons.verify().whole);
});

test('clearing deletes finished mail and its files, and keeps the record and what is open', (t) => {
  let now = Date.parse('2027-01-01T00:00:00Z');
  const commons = inMemory(t, () => new Date(now));
  const file = (data: string) => [{ type: 'file' as const, name: 'a.txt', data: Buffer.from(data) }];
  const done = commons.send({ from: 'writer', to: 'checker', parts: file('old') });
  commons.reply({ taskId: done.id, by: 'checker', text: 'ok' });
  const waiting = commons.send({ from: 'writer', to: 'checker', parts: file('open') });
  now += 10 * 24 * 60 * 60 * 1000;
  assert.deepEqual(commons.clear(20 * 24 * 60 * 60 * 1000), { messages: 0, files: 0 });
  assert.deepEqual(commons.clear(5 * 24 * 60 * 60 * 1000), { messages: 1, files: 1 });
  assert.throws(() => commons.task(done.id), refused('not_found'));
  assert.equal(commons.task(waiting.id).messages.length, 1);
  assert.ok(commons.record().some((r) => r.taskId === done.id));
  assert.ok(commons.verify().whole);
});

test('everything is there after a restart, in a file only its owner can read', (t) => {
  const path = join(folder(t), 'commons.db');
  const before = people(new Commons({ path }));
  const sent = before.send({ from: 'writer', to: 'checker', parts: text('Still here?') });
  before.take(sent.id, 'checker');
  before.close();
  const after = new Commons({ path });
  assert.equal(after.task(sent.id).state, 'working');
  after.reply({ taskId: sent.id, by: 'checker', text: 'Yes' });
  assert.ok(after.verify().whole);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  const copy = `${path}.copy`;
  after.backup(copy);
  after.close();
  const restored = new Commons({ path: copy });
  assert.equal(restored.task(sent.id).state, 'completed');
  restored.close();
});

test('a pair can only pile up so much', (t) => {
  const commons = inMemory(t);
  for (let i = 0; i < 100; i++) commons.send({ from: 'writer', to: 'checker', parts: text(String(i)) });
  assert.throws(() => commons.send({ from: 'writer', to: 'checker', parts: text('one more') }), refused('too_many'));
  assert.ok(commons.send({ from: 'writer', to: 'kim', parts: text('someone else') }));
});
