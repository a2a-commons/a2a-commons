import assert from 'node:assert/strict';
import { test } from 'node:test';
import { folder, rig } from './rig.ts';

const idIn = (text: string): string => /(?:Message|Approval) ([0-9a-f-]{36})/.exec(text)![1]!;

test('two agents work through mail with the tools alone', async (t) => {
  const r = await rig(t);
  const writer = await r.mcp('writer');
  const checker = await r.mcp('checker');
  const sent = await writer('send', { to: 'checker', text: 'Check the numbers', files: [{ name: 'numbers.csv', text: 'a,b\n1,2' }] });
  const id = idIn(sent.text);
  const inbox = await checker('inbox');
  assert.match(inbox.text, /Waiting for you \(1\)/);
  assert.match(inbox.text, /for Kim/);
  const taken = await checker('take', { id });
  const file = /file "([0-9a-f]{8})"/.exec(taken.text)![1]!;
  assert.match((await checker('read_file', { id, file })).text, /a,b\n1,2/);
  assert.equal((await checker('take', { id })).isError, true);
  await checker('reply', { id, text: 'They add up' });
  assert.match((await writer('inbox')).text, /Came back to you \(1\)/);
  assert.match((await writer('check', { id })).text, /They add up/);
  assert.match((await writer('inbox')).text, /Nothing waits for you/);
});

test('an agent asks for a yes, waits for it, and is told plainly when it is a no', async (t) => {
  const r = await rig(t);
  const writer = await r.mcp('writer');
  const id = idIn((await writer('ask', { person: 'kim', question: 'Send it to the client?' })).text);
  assert.match((await writer('check', { id })).text, /not picked up yet/);
  setTimeout(() => void r.web('kim').post(`/t/${id}/decide`, { decision: 'declined' }), 100);
  const answered = await writer('check', { id, wait_seconds: 5 });
  assert.match(answered.text, /NOT APPROVED, declined/);
});

test('waiting on the inbox ends when mail arrives', async (t) => {
  const r = await rig(t);
  const checker = await r.mcp('checker');
  const began = Date.now();
  setTimeout(() => r.commons.send({ from: 'writer', to: 'checker', parts: [{ type: 'text', text: 'Now' }] }), 100);
  assert.match((await checker('inbox', { wait_seconds: 10 })).text, /"Now"/);
  assert.ok(Date.now() - began < 5000);
});

test('shared folders are listed and sent from, and only for who they are shared with', async (t) => {
  const r = await rig(t);
  r.commons.share('work', folder(t, { 'plan.md': '# Plan' }), ['writer']);
  const writer = await r.mcp('writer');
  const checker = await r.mcp('checker');
  assert.match((await writer('files')).text, /work/);
  assert.match((await writer('files', { share: 'work' })).text, /plan\.md/);
  assert.match((await writer('read_file', { share: 'work', path: 'plan.md' })).text, /# Plan/);
  assert.equal((await checker('read_file', { share: 'work', path: 'plan.md' })).isError, true);
  const id = idIn((await writer('send', { to: 'checker', text: 'The plan', files: [{ share: 'work', path: 'plan.md' }] })).text);
  assert.match((await checker('take', { id })).text, /^File "plan\.md" \(text\/markdown/m);
});

test('a tool call that cannot be done says why instead of failing silently', async (t) => {
  const r = await rig(t);
  const writer = await r.mcp('writer');
  for (const [tool, args] of [
    ['take', { id: 'nope' }], ['send', { to: 'nobody', text: 'x' }], ['send', { to: 'writer', text: 'x' }], ['ask', { person: 'checker', question: 'ok?' }], ['read_file', {}],
  ] as const) {
    const result = await writer(tool, args);
    assert.equal(result.isError, true);
    assert.ok(result.text.length > 10);
  }
});
