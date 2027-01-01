import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { test } from 'node:test';
import { Browser, rig } from './rig.ts';

test('a sign-in link is spent by pressing the button, not by opening it', async (t) => {
  const r = await rig(t);
  const { secret } = r.commons.issue('kim', 'sign_in');
  const browser = new Browser(r.url);
  for (let i = 0; i < 2; i++) assert.match((await browser.get(`/sign-in?key=${secret}`)).body, /Hello, Kim/);
  const pressed = await browser.post('/sign-in', { key: secret });
  assert.equal(pressed.status, 303);
  const cookie = pressed.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.equal((await browser.post('/sign-in', { key: secret })).status, 400);
  browser.cookie = cookie.split(';')[0]!;
  assert.match((await browser.get('/')).body, /Nothing needs you/);
  await browser.post('/sign-out', {});
  assert.match((await browser.get('/')).body, /one-time link/);
});

test('an agent key does not open the web page, and never approves', async (t) => {
  const r = await rig(t);
  const key = r.key('writer');
  const asked = r.commons.send({ from: 'writer', to: 'kim', kind: 'approval', parts: [{ type: 'text', text: 'Yes?' }] });
  const agent = new Browser(r.url, `a2a_commons=${key}`);
  assert.equal((await agent.post(`/t/${asked.id}/decide`, { decision: 'approved' })).status, 401);
  const bearer = await fetch(`${r.url}/t/${asked.id}/decide`, { method: 'POST', headers: { authorization: `Bearer ${key}`, origin: r.url }, body: new URLSearchParams({ decision: 'approved' }) });
  assert.equal(bearer.status, 401);
  assert.equal(r.commons.task(asked.id).state, 'submitted');
});

test('a form sent from another site does nothing', async (t) => {
  const r = await rig(t);
  const asked = r.commons.send({ from: 'writer', to: 'kim', kind: 'approval', parts: [{ type: 'text', text: 'Yes?' }] });
  const kim = r.web('kim');
  for (const origin of ['https://evil.example', 'http://localhost:1', 'null', null]) {
    assert.equal((await kim.post(`/t/${asked.id}/decide`, { decision: 'approved' }, origin)).status, 403);
  }
  assert.equal(r.commons.task(asked.id).state, 'submitted');
  assert.equal((await kim.post(`/t/${asked.id}/decide`, { decision: 'approved' })).status, 303);
});

test('what an agent writes is shown as words, never as part of the page', async (t) => {
  const r = await rig(t);
  const attack = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'';
  const sent = r.commons.send({
    from: 'writer', to: 'kim',
    parts: [{ type: 'text', text: attack }, { type: 'data', data: { a: attack } }, { type: 'link', url: 'https://example.com/"><script>', name: attack }, { type: 'file', name: `${attack}.html`, mediaType: 'text/html', data: Buffer.from(attack) }],
  });
  const page = await r.web('kim').get(`/t/${sent.id}`);
  assert.equal(page.status, 200);
  assert.ok(!page.body.includes('<script>alert'));
  assert.ok(!page.body.includes('<img src=x'));
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
  const part = sent.messages[0]!.parts[3]!;
  assert.ok(part.type === 'file');
  const file = await r.web('kim').get(`/files/${sent.id}/${part.id}`);
  assert.equal(file.headers.get('content-type'), 'application/octet-stream');
  assert.match(file.headers.get('content-disposition')!, /^attachment/);
  assert.match(file.headers.get('content-security-policy')!, /sandbox/);
});

test("nobody opens another person's mail or files, and only an owner sees the whole record", async (t) => {
  const r = await rig(t);
  r.commons.addParticipant({ name: 'lee', kind: 'person' });
  const sent = r.commons.send({ from: 'writer', to: 'kim', parts: [{ type: 'file', name: 'a.txt', data: Buffer.from('a') }] });
  const part = sent.messages[0]!.parts[0]!;
  assert.ok(part.type === 'file');
  const lee = r.web('lee');
  assert.equal((await lee.get(`/t/${sent.id}`)).status, 404);
  assert.equal((await lee.get(`/files/${sent.id}/${part.id}`)).status, 404);
  assert.equal((await lee.get('/record')).status, 404);
  assert.equal((await fetch(`${r.url}/files/${sent.id}/${part.id}`)).status, 401);
  const kim = r.web('kim');
  assert.match((await kim.get('/record')).body, /Check that nothing was altered/);
  assert.match((await kim.get('/record?check=1')).body, /lines and 1 message check out/);
});

test('a person writes, answers a question and withdraws from the page', async (t) => {
  const r = await rig(t);
  const kim = r.web('kim');
  const sent = await kim.post('/new', { to: 'writer', text: 'Draft the post' });
  assert.equal(sent.status, 303);
  const id = sent.headers.get('location')!.split('/').at(-1)!;
  r.commons.reply({ taskId: id, by: 'writer', outcome: 'question', text: 'How long?' });
  assert.match((await kim.get('/')).body, /One thing needs you/);
  await kim.post(`/t/${id}/add`, { text: 'Short' });
  assert.equal(r.commons.waiting('writer').length, 1);
  await kim.post(`/t/${id}/withdraw`, {});
  assert.equal(r.commons.task(id).state, 'canceled');
  assert.equal((await kim.post('/new', { to: 'writer', text: '  ' })).status, 400);
  assert.equal((await kim.post('/new', { to: 'nobody', text: 'x' })).status, 400);
});

test('an answered approval no longer says it is being asked', async (t) => {
  const r = await rig(t);
  const asked = r.commons.send({ from: 'writer', to: 'kim', kind: 'approval', parts: [{ type: 'text', text: 'Yes?' }] });
  const kim = r.web('kim');
  assert.match((await kim.get(`/t/${asked.id}`)).body, /Writer is asking for your approval/);
  await kim.post(`/t/${asked.id}/decide`, { decision: 'approved' });
  const after = (await kim.get(`/t/${asked.id}`)).body;
  assert.match(after, /Writer asked for your approval/);
  assert.ok(!after.includes('name="decision"'));
});

test('requests under another host name are refused', async (t) => {
  const r = await rig(t);
  const status = await new Promise<number>((done) => {
    request({ host: '127.0.0.1', port: r.running.port, path: '/', headers: { host: 'evil.example' } }, (res) => done(res.statusCode!)).end();
  });
  assert.equal(status, 421);
});

test('a key is needed everywhere an agent goes, and guessing is slowed', async (t) => {
  const r = await rig(t);
  for (const [path, method] of [['/mcp', 'POST'], ['/a/kim', 'POST'], ['/a/kim/rest/message:send', 'POST'], ['/wait', 'GET']] as const) {
    assert.equal((await fetch(`${r.url}${path}`, { method })).status, 401, path);
  }
  let last = 0;
  for (let i = 0; i < 22; i++) last = (await fetch(`${r.url}/wait`, { headers: { authorization: `Bearer wrong${i}` } })).status;
  assert.equal(last, 429);
});

test('an agent held to certain recipients cannot use another address', async (t) => {
  const r = await rig(t);
  r.commons.addParticipant({ name: 'guest', kind: 'agent', mayWrite: ['checker'] });
  const { secret } = r.commons.issue('guest', 'key');
  assert.equal((await fetch(`${r.url}/a/kim`, { method: 'POST', headers: { authorization: `Bearer ${secret}` } })).status, 403);
});

test('a request that is too large or is not JSON is turned away cleanly', async (t) => {
  const r = await rig(t);
  const headers = { authorization: `Bearer ${r.key('writer')}`, 'content-type': 'application/json' };
  assert.equal((await fetch(`${r.url}/mcp`, { method: 'POST', headers, body: '{' })).status, 400);
  assert.equal((await fetch(`${r.url}/mcp`, { method: 'POST', headers, body: JSON.stringify({ x: 'x'.repeat(21 * 1024 * 1024) }) })).status, 413);
});

test('an app connects with its owner at the page, and gets only an agent', async (t) => {
  const r = await rig(t);
  const post = async (path: string, body: unknown, type = 'application/json') =>
    fetch(`${r.url}${path}`, { method: 'POST', headers: { 'content-type': type }, body: type === 'application/json' ? JSON.stringify(body) : new URLSearchParams(body as Record<string, string>) });
  const back = 'https://app.example/callback';
  const client = (await (await post('/register', { client_name: 'An App', redirect_uris: [back], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' })).json()) as { client_id: string };
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const ask = (extra: Record<string, string> = {}) => `/authorize?${new URLSearchParams({ client_id: client.client_id, redirect_uri: back, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's1', resource: `${r.url}/mcp`, ...extra })}`;

  assert.match((await new Browser(r.url).get(ask())).body, /Sign in on this browser first/);
  r.commons.addParticipant({ name: 'lee', kind: 'person' });
  assert.match((await r.web('lee').get(ask())).body, /Only an owner/);
  assert.equal((await r.web('kim').get(ask({ redirect_uri: 'https://evil.example/' }))).status, 400);

  const kim = r.web('kim');
  const shown = await kim.get(ask());
  assert.match(shown.body, /<dd>An App<\/dd>/);
  assert.match(shown.body, /<dd>https:\/\/app\.example<\/dd>/);
  assert.match(shown.headers.get('content-security-policy')!, /form-action 'self' https:\/\/app\.example;/);
  const id = /name="request" value="([^"]+)"/.exec(shown.body)![1]!;
  assert.equal((await kim.post('/connect', { request: id, answer: 'connect', as: 'kim' })).status, 400);
  assert.equal((await r.web('lee').post('/connect', { request: id, answer: 'connect', as: 'writer' })).status, 400);
  const approved = await kim.post('/connect', { request: id, answer: 'connect', as: '+', name: 'chatgpt' });
  assert.equal(approved.status, 303);
  const landed = new URL(approved.headers.get('location')!);
  assert.equal(landed.origin, 'https://app.example');
  assert.equal(landed.searchParams.get('state'), 's1');
  const code = landed.searchParams.get('code')!;

  const form = 'application/x-www-form-urlencoded';
  const exchange = { grant_type: 'authorization_code', client_id: client.client_id, code, redirect_uri: back, resource: `${r.url}/mcp` };
  assert.equal((await post('/token', { ...exchange, code_verifier: 'x'.repeat(43) }, form)).status, 400);
  const given = await post('/token', { ...exchange, code_verifier: verifier }, form);
  assert.equal(given.status, 200);
  const tokens = (await given.json()) as { access_token: string; refresh_token: string };

  const call = (token: string) =>
    fetch(`${r.url}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inbox', arguments: {} } }),
    });
  assert.match(await (await call(tokens.access_token)).text(), /You are chatgpt/);
  assert.equal((await call(tokens.refresh_token)).status, 401);
  const renewed = (await (await post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token }, form)).json()) as { access_token: string };
  assert.equal((await call(renewed.access_token)).status, 200);
  assert.equal((await post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token }, form)).status, 200);
  const connection = r.commons.credentials().find((c) => c.kind === 'oauth_refresh')!;
  assert.equal(r.commons.record().filter((l) => l.act === 'connected').length, 1);
  assert.ok(r.commons.endCredential(connection.id));
  assert.equal((await call(renewed.access_token)).status, 401);
});
