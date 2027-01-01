import { randomBytes, randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { type Commons, type Decision, ENDED, type Message, nameFrom, oneLine, type Part, type Participant, type Task } from './commons.ts';
import { Refusal } from './errors.ts';
import { counted, type RecordEntry } from './record.ts';
import { isText } from './files.ts';
import { Html, html, MARK, page, type PageOptions } from './html.ts';
import { COMMAND } from './names.ts';
import type { Pending, SignIn } from './oauth.ts';

const PREVIEW = 20_000;
const FINISHED = 30;
const DECISIONS = new Map([['approved', 'Approved'], ['changes', 'Changes requested'], ['declined', 'Declined']]);
const TURNING = /[\u202a-\u202e\u2066-\u2069]/g;

export interface WebOptions {
  commons: Commons;
  publicUrl: string;
  signIn: () => SignIn | null;
}

export function nonceFor(res: Response, formTo?: string): string {
  const nonce = randomBytes(16).toString('base64');
  res.setHeader(
    'content-security-policy',
    `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; form-action 'self'${formTo ? ` ${formTo}` : ''}; frame-ancestors 'none'; base-uri 'none'`,
  );
  res.setHeader('cache-control', 'no-store');
  return nonce;
}

const cookieName = (secure: boolean): string => `${secure ? '__Host-' : ''}a2a_commons`;

export function personFrom(req: Request, commons: Commons, secure: boolean): { participant: Participant; credentialId: string } | null {
  const name = `${cookieName(secure)}=`;
  const cookie = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(name));
  return commons.authenticate(cookie?.slice(name.length), ['session']);
}

export function sameSite(req: Request, publicUrl: string): boolean {
  const { origin } = req.headers;
  if (origin && origin !== 'null') return origin === new URL(publicUrl).origin || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) && origin === `http://${req.headers.host}`;
  return req.headers['sec-fetch-site'] === 'same-origin';
}

export function webPages(options: WebOptions): Router {
  const { commons, publicUrl } = options;
  const web = express.Router();
  const secure = publicUrl.startsWith('https:');
  const form = express.urlencoded({ extended: false, limit: '1500kb' });

  const show = (req: Request, res: Response, about: Omit<PageOptions, 'nonce' | 'signedIn' | 'at'>, body: Html, live = false, formTo?: string): void => {
    const me = personFrom(req, commons, secure)?.participant;
    res.type('html').send(page({ ...about, nonce: nonceFor(res, formTo), signedIn: me, at: live && me ? commons.lastChangeFor(me.name) : undefined }, body));
  };

  const person = (handle: (req: Request, res: Response, me: Participant, session: string) => void) => (req: Request, res: Response, next: NextFunction): void => {
    const found = personFrom(req, commons, secure);
    if (!found) {
      const typed = field(req, 'text') || field(req, 'note');
      if (req.method !== 'GET') res.status(401);
      show(req, res, { title: 'Sign in' }, html`<h1>Sign in</h1>${typed ? html`<p class="note">You were signed out, so this was not sent. Copy it before you sign in again.</p><textarea readonly>${typed}</textarea>` : ''}${howToSignIn()}`);
      return;
    }
    try {
      handle(req, res, found.participant, found.credentialId);
    } catch (error) {
      if (!(error instanceof Refusal)) return next(error);
      res.status(error.reason === 'not_found' ? 404 : 400);
      show(req, res, { title: 'Not done' }, html`<h1>That didn't go through</h1><p>${error.message}</p><p><a class="plain" href="/">Back to your mail</a></p>`);
    }
  };

  web.use((req, res, next) => {
    if (req.method === 'POST' && !sameSite(req, publicUrl)) {
      res.status(403).type('text').send('That form was sent from another site.');
      return;
    }
    next();
  });
  web.use(form);

  web.get('/icon.svg', (_req, res) => void res.type('image/svg+xml').send(MARK.replace('width="24" height="24"', 'width="512" height="512"')));
  web.get('/manifest.webmanifest', (_req, res) => {
    res.type('application/manifest+json').send(
      JSON.stringify({ name: 'A2A Commons', short_name: 'Commons', start_url: '/', display: 'standalone', background_color: '#f6f7f5', theme_color: '#12694a', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] }),
    );
  });

  web.get('/sign-in', (req, res) => {
    const key = typeof req.query['key'] === 'string' ? req.query['key'] : '';
    const found = commons.authenticate(key, ['sign_in']);
    if (!found) {
      res.status(400);
      show(req, res, { title: 'Sign in' }, html`<h1>This link has been used or has expired</h1>${howToSignIn()}`);
      return;
    }
    show(
      req, res, { title: 'Sign in' },
      html`<h1>Hello, ${found.participant.title}</h1><p>Sign in on this device to read your mail here and answer what your agents ask you.</p>
        <form method="post" action="/sign-in"><input type="hidden" name="key" value="${key}"><button class="main">Sign in</button></form>`,
    );
  });
  web.post('/sign-in', (req, res) => {
    const session = commons.spendSignIn(field(req, 'key'));
    if (!session) {
      res.status(400);
      show(req, res, { title: 'Sign in' }, html`<h1>This link has been used or has expired</h1>${howToSignIn()}`);
      return;
    }
    res.cookie(cookieName(secure), session.secret, { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: 30 * 24 * 60 * 60 * 1000 });
    res.redirect(303, '/');
  });
  web.post('/sign-out', (req, res) => {
    const found = personFrom(req, commons, secure);
    if (found) commons.revoke(found.credentialId);
    res.clearCookie(cookieName(secure), { path: '/', secure });
    res.redirect(303, '/');
  });

  web.get('/pulse', (req, res) => {
    const me = personFrom(req, commons, secure)?.participant;
    if (!me) return void res.status(401).end();
    res.setHeader('cache-control', 'no-store');
    res.type('text').send(String(commons.lastChangeFor(me.name)));
  });

  web.get('/', person((req, res, me) => {
    const before = Number(req.query['before']) || undefined;
    const waiting = commons.owedBy(me.name);
    const out = commons.owedTo(me.name);
    const found = commons.finished(me.name, FINISHED + 1, before);
    const ended = found.slice(0, FINISHED);
    const list = (items: Task[]): Html => html`<ul class="list">${items.map((t) => row(commons, t, me.name))}</ul>`;
    show(
      req, res, { title: waiting.length ? `${waiting.length} waiting` : 'Mail', here: 'mail' },
      html`<h1>${waiting.length ? (waiting.length === 1 ? 'One thing needs you' : `${waiting.length} things need you`) : 'Nothing needs you'}</h1>
        <p class="soft">${waiting.length ? 'Your agents and the people here are waiting for these.' : 'When an agent needs your approval, or someone writes to you, it shows up here.'}</p>
        ${waiting.length ? list(waiting) : ''}
        ${out.length ? html`<h2>Waiting on others</h2>${list(out)}` : ''}
        ${ended.length ? html`<h2>Finished</h2>${list(ended)}` : ''}
        ${found.length > FINISHED ? html`<p><a class="plain" href="/?before=${ended.at(-1)!.updatedSeq}">Earlier</a></p>` : ''}
        <form method="post" action="/sign-out"><button class="link small">Sign out ${me.title}</button></form>`,
      true,
    );
  }));

  const showTask = (req: Request, res: Response, me: Participant, notice = ''): void => {
    const task = commons.taskFor(String(req.params['id']), me.name);
    const mine = task.recipient === me.name;
    if (mine) commons.markRead(task.id, me.name);
    else commons.markSeen(task.id, me.name);
    const draft = notice ? field(req, 'text') : '';
    const note = notice ? field(req, 'note') : '';
    const again = commons.reachableBy(me.name).some((p) => p.name === (mine ? task.sender : task.recipient)) ? { to: mine ? task.sender : task.recipient, conversation: task.contextId } : null;
    const open = !ENDED.includes(task.state);
    const other = titleOf(commons, mine ? task.sender : task.recipient);
    const forWhom = task.onBehalfOf && task.onBehalfOf !== me.name ? `, for ${titleOf(commons, task.onBehalfOf)}` : '';
    const heading = task.kind === 'approval' ? (mine ? (open ? `${other} is asking for your approval` : `${other} asked for your approval`) : `You asked ${other} for approval`) : mine ? `From ${other}` : `To ${other}`;
    const same = commons.list({ either: me.name, contextId: task.contextId, limit: 20 }).tasks.filter((t) => t.id !== task.id);
    const record = commons.recordOf(task.id, me.name);
    show(
      req, res, { title: heading, here: 'mail' },
      html`<h1>${heading}</h1><p class="soft">${statusOf(task, me.name).text}${forWhom}</p>
        ${notice ? html`<p class="note" role="alert">${notice}</p>` : ''}
        ${task.messages.map((m) => messageCard(commons, m, task, me.name))}
        ${mine && open && task.kind === 'approval'
          ? html`<form method="post" action="/t/${task.id}/decide"><label for="note">Note, or what to change</label><textarea id="note" name="note" maxlength="20000">${note}</textarea>
              <div class="acts"><button class="main big first" name="decision" value="approved">Approve</button><button class="big" name="decision" value="changes">Request changes</button><button class="big" name="decision" value="declined">Decline</button></div></form>`
          : ''}
        ${mine && open && task.kind === 'message' && task.state !== 'input_required' ? replyForm(`/t/${task.id}/reply`, 'Reply', draft, { seen: String(task.messages.at(-1)!.id) }) : ''}
        ${!mine && open && task.kind === 'message' ? replyForm(`/t/${task.id}/add`, task.state === 'input_required' ? 'Answer' : 'Add to it', draft) : ''}
        ${!open && draft ? (again ? replyForm('/new', 'What you wrote, to send as a new message in this conversation', draft, again) : html`<label for="kept">What you wrote</label><textarea id="kept" readonly>${draft}</textarea>`) : ''}
        ${!open && !draft && again ? html`<p><a class="plain" href="/new?${String(new URLSearchParams(again))}">Write again in this conversation</a></p>` : ''}
        ${!mine && open ? html`<form method="post" action="/t/${task.id}/withdraw"><button class="link">Withdraw it</button></form>` : ''}
        ${same.length ? html`<h2>Same conversation</h2><ul class="list">${same.map((t) => row(commons, t, me.name))}</ul>` : ''}
        <h2>What happened</h2><div class="scroll"><table>${record.map((r) => html`<tr><td class="soft">${when(r.at)}</td><td>${actorOf(commons, r.actor)}${r.onBehalfOf ? html` <span class="soft">for ${titleOf(commons, r.onBehalfOf)}</span>` : ''}</td><td>${did(commons, r, true)}</td></tr>`)}</table></div>`,
      !notice,
    );
  };
  web.get('/t/:id', person((req, res, me) => showTask(req, res, me)));

  const done = (res: Response, id: string): void => res.redirect(303, `/t/${id}`);
  const act = (handle: (req: Request, res: Response, me: Participant, session: string) => void) =>
    person((req, res, me, session) => {
      try {
        handle(req, res, me, session);
      } catch (error) {
        if (!(error instanceof Refusal) || error.reason === 'not_found') throw error;
        res.status(error.reason === 'changed' || error.reason === 'ended' ? 409 : 400);
        showTask(req, res, me, error.reason === 'changed' ? 'This was added to while you were writing, so your reply was not sent. Read what is new, then send it again.' : error.message);
      }
    });
  web.post('/t/:id/decide', act((req, res, me, session) => {
    const decision = field(req, 'decision');
    if (!DECISIONS.has(decision)) throw new Refusal('invalid', 'Choose approve, request changes or decline.');
    done(res, commons.decide({ taskId: String(req.params['id']), by: me.name, decision: decision as Decision, note: field(req, 'note'), session }).id);
  }));
  web.post('/t/:id/reply', act((req, res, me) => {
    const seen = Number(field(req, 'seen'));
    done(res, commons.reply({ taskId: String(req.params['id']), by: me.name, text: field(req, 'text'), ...(Number.isInteger(seen) && seen > 0 ? { readTo: seen } : {}) }).id);
  }));
  web.post('/t/:id/add', act((req, res, me) => {
    const task = commons.taskFor(String(req.params['id']), me.name);
    done(res, commons.send({ from: me.name, to: task.recipient, taskId: task.id, parts: words(field(req, 'text')), ...once(req) }).id);
  }));
  web.post('/t/:id/withdraw', act((req, res, me) => done(res, commons.withdraw(String(req.params['id']), me.name).id)));

  const write = (req: Request, res: Response, me: Participant, given: { to: string; conversation: string; text: string }, notice = ''): void => {
    const others = commons.reachableBy(me.name);
    show(
      req, res, { title: 'New message', here: 'new' },
      others.length
        ? html`<h1>New message</h1><p class="soft">${given.conversation ? 'It goes into the same conversation as before.' : 'It waits until they look, so send it whenever it suits you.'}</p>
            ${notice ? html`<p class="note" role="alert">${notice}</p>` : ''}
            <form method="post" action="/new">${onceField()}${given.conversation ? html`<input type="hidden" name="conversation" value="${given.conversation}">` : ''}<label for="to">To</label><select id="to" name="to">${others.map((o) => html`<option value="${o.name}"${o.name === given.to ? new Html(' selected') : ''}>${o.title}${o.kind === 'agent' ? ' (agent)' : ''}</option>`)}</select>
            <label for="text">Message</label><textarea id="text" name="text" required maxlength="100000">${given.text}</textarea><div class="acts"><button class="main">Send</button></div></form>`
        : html`<h1>Nobody to write to yet</h1><p>Add an agent on the computer that runs this commons:</p><pre>${COMMAND} add agent claude-code</pre>`,
    );
  };
  const asked = (req: Request, name: string): string => (typeof req.query[name] === 'string' ? req.query[name] : '');
  web.get('/new', person((req, res, me) => write(req, res, me, { to: asked(req, 'to'), conversation: asked(req, 'conversation'), text: '' })));
  web.post('/new', person((req, res, me) => {
    const conversation = field(req, 'conversation');
    try {
      done(res, commons.send({ from: me.name, to: field(req, 'to'), parts: words(field(req, 'text')), ...(conversation ? { contextId: conversation } : {}), ...once(req) }).id);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      res.status(400);
      write(req, res, me, { to: field(req, 'to'), conversation, text: field(req, 'text') }, error.message);
    }
  }));

  web.get('/record', person((req, res, me) => {
    if (!me.isOwner) throw new Refusal('not_found', 'Only an owner can see the whole record.');
    const before = Number(req.query['before']) || undefined;
    const lines = commons.record({ limit: 100, ...(before ? { before } : {}) }).reverse();
    const verdict = req.query['check'] === '1' ? commons.verify() : null;
    show(
      req, res, { title: 'Record', here: 'record' },
      html`<h1>Record</h1><p class="soft">Everything done here, by whom and for whom. Each line is sealed to the one before it.</p>
        ${!verdict
          ? html`<p><a class="plain" href="/record?check=1">Check that nothing was altered</a></p>`
          : verdict.whole
            ? html`<p>All ${counted(verdict.lines, 'line')} and ${counted(verdict.messages, 'message')} check out.</p><p class="small soft">Latest seal <code>${verdict.head}</code></p>`
            : html`<p class="note">This was altered: ${verdict.why}.</p>`}
        <div class="scroll"><table><tr><th>When</th><th>Who</th><th>Did</th></tr>${lines.map((r) => html`<tr><td class="soft">${when(r.at)}</td><td>${actorOf(commons, r.actor)}${r.onBehalfOf ? html` <span class="soft">for ${titleOf(commons, r.onBehalfOf)}</span>` : ''}</td><td>${did(commons, r)}</td></tr>`)}</table></div>
        ${lines.length === 100 ? html`<p><a class="plain" href="/record?before=${lines.at(-1)!.seq}">Earlier</a></p>` : ''}`,
    );
  }));

  web.post('/connect', person((req, res, me) => {
    const signIn = options.signIn();
    const id = field(req, 'request');
    const pending = signIn?.pending(id);
    if (!signIn || !pending) throw new Refusal('not_found', 'That connection request has expired. Start again from the app.');
    if (!me.isOwner) throw new Refusal('not_allowed', 'Only an owner of this commons can connect an app.');
    let to: string | null;
    if (field(req, 'answer') === 'connect') {
      try {
        let name = field(req, 'as');
        if (name === '+') {
          const title = field(req, 'name').trim();
          if (!title) throw new Refusal('invalid', 'Give the new agent a name first.');
          name = nameFrom(title) || commons.unusedName('agent');
          commons.addParticipant({ name, kind: 'agent', title, actsFor: me.name });
        }
        if (commons.participant(name).kind !== 'agent') throw new Refusal('not_allowed', 'An app connects as an agent, never as a person.');
        to = signIn.approve(id, name);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        res.status(400);
        return connectPage(commons, secure)(pending, res, error.message);
      }
    } else {
      to = signIn.refuse(id);
    }
    if (!to) throw new Refusal('not_found', 'That connection request has expired. Start again from the app.');
    nonceFor(res, sourceOf(pending.params.redirectUri));
    res.redirect(303, to);
  }));

  return web;
}

export function connectGate(commons: Commons, secure: boolean) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const me = personFrom(req, commons, secure)?.participant;
    if (me?.isOwner) return next();
    const body = me ? html`<p>Only an owner of this commons can connect an app.</p>` : html`<p>Sign in on this browser first, then connect again from the app.</p>${howToSignIn()}`;
    res.status(me ? 403 : 401).type('html').send(page({ title: 'Connect', nonce: nonceFor(res), signedIn: me }, html`<h1>An app wants to connect</h1>${body}`));
  };
}

export function connectPage(commons: Commons, secure: boolean) {
  return (pending: Pending, res: Response, notice = ''): void => {
    const me = personFrom(res.req as Request, commons, secure)?.participant;
    const send = (title: string, body: Html, formTo?: string): void => void res.type('html').send(page({ title, nonce: nonceFor(res, formTo), signedIn: me }, body));
    const app = oneLine((pending.client.client_name ?? '').slice(0, 80)).replace(/["'`\u00ab\u00bb\u2018-\u201f\u2039\u203a]/g, '') || 'It gives no name';
    const agents = commons.participants().filter((p) => p.kind === 'agent');
    const goes = sourceOf(pending.params.redirectUri);
    send(
      'Connect',
      html`<h1>Connect this app?</h1>
        ${notice ? html`<p class="note" role="alert">${notice}</p>` : ''}
        <dl><dt>The name it gives itself</dt><dd>${app}</dd><dt>Where you go next</dt><dd>${goes}</dd></dl>
        <p>It will be able to read mail sent to the agent you choose, reply, write to the people and agents that agent can reach, and read the shared folders. It can't answer as you, or see mail between others.</p>
        <p class="note">Any app can give itself any name. Only connect if you just started this yourself, and you know the address above.</p>
        <form method="post" action="/connect"><input type="hidden" name="request" value="${pending.id}">
        <label for="as">Connect as</label><select id="as" name="as">${agents.map((a) => html`<option value="${a.name}">${a.title}</option>`)}<option value="+">A new agent, named below</option></select>
        <label for="name">Name for a new agent</label><input type="text" id="name" name="name" maxlength="40" placeholder="chatgpt">
        <div class="acts"><button class="main" name="answer" value="connect">Connect</button><button name="answer" value="cancel">Cancel</button></div></form>`,
      goes,
    );
  };
}

function did(commons: Commons, line: RecordEntry, within = false): string {
  const { detail } = line;
  const of = (key: string): string => (typeof detail[key] === 'string' ? titleOf(commons, detail[key]) : '');
  const to = within ? '' : of('to');
  const files = Array.isArray(detail['files']) ? `, with ${detail['files'].join(', ')}` : '';
  switch (line.act) {
    case 'added':
      return detail['participant'] ? `added ${of('participant')}` : `added to a message${to ? ` to ${to}` : ''}${files}`;
    case 'removed':
      return `removed ${of('participant')}`;
    case 'issued_key':
      return `made a key for ${of('participant')}`;
    case 'issued_sign_in':
      return `made a sign-in link for ${of('participant')}`;
    case 'connected':
      return `connected ${String(detail['app'])} as ${of('participant')}`;
    case 'revoked':
      return `ended a key or sign-in of ${of('participant')}${typeof detail['why'] === 'string' ? `, because ${detail['why']}` : ''}`;
    case 'signed_in':
      return 'signed in on a new device';
    case 'told_progress':
      return 'said how it is going';
    case 'shared_folder':
      return `shared the folder ${String(detail['share'])}`;
    case 'unshared_folder':
      return `stopped sharing the folder ${String(detail['share'])}`;
    case 'cleared':
      return `deleted ${String(detail['messages'])} finished messages`;
    case 'sent':
      return `sent a message${to ? ` to ${to}` : ''}${files}`;
    case 'asked':
      return `asked ${to ? `${to} ` : ''}for approval${files}`;
    case 'took':
      return 'started on it';
    case 'put_back':
      return 'put it back';
    case 'asked_back':
      return `asked ${to ? `${to} ` : ''}a question${files}`;
    case 'replied_done':
      return `answered${to ? ` ${to}` : ''}${files}`;
    case 'replied_failed':
      return `said it couldn't be done${files}`;
    case 'replied_declined':
      return 'declined it';
    case 'approved':
      return 'approved it';
    case 'asked_for_changes':
      return 'requested changes';
    case 'said_no':
      return 'declined it';
    case 'withdrew':
      return 'withdrew it';
    default:
      return line.act;
  }
}

const field = (req: Request, name: string): string => {
  const value = (req.body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : '';
};
const words = (text: string): { type: 'text'; text: string }[] => {
  if (!text.trim()) throw new Refusal('invalid', 'Write something first.');
  return [{ type: 'text', text: text.trim() }];
};
const sourceOf = (uri: string): string => {
  const url = new URL(uri);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : url.protocol;
};
const once = (req: Request): { messageId?: string } => (/^[0-9a-f-]{36}$/.test(field(req, 'once')) ? { messageId: field(req, 'once') } : {});
const onceField = (): Html => html`<input type="hidden" name="once" value="${randomUUID()}">`;
const visible = (text: string): string => text.replace(TURNING, (mark) => `[U+${mark.charCodeAt(0).toString(16).toUpperCase()}]`);
const titleOf = (commons: Commons, name: string): string => commons.everKnown(name)?.title ?? name;
const actorOf = (commons: Commons, name: string): string => (name === 'owner' ? 'The owner' : name === 'commons' ? 'This commons' : titleOf(commons, name));
const when = (at: string): Html => html`<time datetime="${at}">${at.slice(0, 16).replace('T', ' ')} UTC</time>`;

function howToSignIn(): Html {
  return html`<p>On the computer that runs this commons, make a one-time link for yourself and open it here:</p><pre>${COMMAND} sign-in your-name</pre>`;
}

function replyForm(action: string, label: string, draft: string, hidden: Record<string, string> = {}): Html {
  return html`<form method="post" action="${action}">${onceField()}${Object.entries(hidden).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}<label for="text">${label}</label><textarea id="text" name="text" required maxlength="100000">${draft}</textarea><div class="acts"><button class="main">Send</button></div></form>`;
}

function decisionOf(part: Part | undefined): string {
  const decision = part?.type === 'data' ? (part.data as { decision?: unknown } | null)?.decision : undefined;
  return typeof decision === 'string' && DECISIONS.has(decision) ? decision : '';
}

function statusOf(task: Task, me: string): { text: string; tone: string } {
  const mine = task.recipient === me;
  if (task.kind === 'approval' && task.state === 'completed') {
    const decision = decisionOf(task.messages.findLast((m) => m.slot === 'result')?.parts.find((p) => p.type === 'data'));
    return decision === 'approved' ? { text: 'Approved', tone: 'now' } : decision === 'changes' ? { text: 'Changes requested', tone: 'warn' } : { text: 'Declined', tone: 'no' };
  }
  switch (task.state) {
    case 'submitted':
      return mine ? { text: 'Waiting for you', tone: 'now' } : { text: 'Not picked up yet', tone: '' };
    case 'working':
      return { text: 'Being worked on', tone: '' };
    case 'input_required':
      return mine ? { text: 'Waiting for their answer', tone: '' } : { text: 'Has a question for you', tone: 'now' };
    case 'completed':
      return { text: 'Answered', tone: '' };
    case 'failed':
      return { text: "Couldn't be done", tone: 'no' };
    case 'rejected':
      return { text: 'Declined', tone: 'no' };
    case 'canceled':
      return { text: 'Withdrawn', tone: '' };
  }
}

function row(commons: Commons, task: Task, me: string): Html {
  const mine = task.recipient === me;
  const status = statusOf(task, me);
  const first = task.messages[0]?.parts.find((p) => p.type === 'text');
  return html`<li><a href="/t/${task.id}"><span class="row"><strong>${mine ? titleOf(commons, task.sender) : `To ${titleOf(commons, task.recipient)}`}</strong><span class="tag ${status.tone}">${status.text}</span></span>
    <span class="clip">${first?.type === 'text' ? oneLine(first.text.slice(0, 200)) : 'A file'}</span></a></li>`;
}

function messageCard(commons: Commons, message: Message, task: Task, me: string): Html {
  const own = message.author === me;
  return html`<section class="card${own ? ' mine' : ''}"><div class="row small soft"><span>${own ? 'You' : titleOf(commons, message.author)}</span>${when(message.at)}</div>${message.parts.map((p) => partView(commons, p, message, task, me))}</section>`;
}

function partView(commons: Commons, part: Part, message: Message, task: Task, me: string): Html {
  switch (part.type) {
    case 'text':
      return html`<p class="words">${visible(part.text)}</p>`;
    case 'data': {
      const decision = task.kind === 'approval' && message.slot === 'result' ? decisionOf(part) : '';
      if (decision) return html`<p class="words">${DECISIONS.get(decision)}</p>`;
      return html`<pre>${visible(JSON.stringify(part.data, null, 2))}</pre>`;
    }
    case 'link':
      return html`<p class="words">${part.name ? `${part.name}: ` : ''}<a class="plain" href="${part.url}" rel="noreferrer noopener" target="_blank">${part.url}</a></p>`;
    case 'file': {
      const file = commons.file(task.id, part.id, me);
      const note = { same: '', kept_here: '', changed: 'The original has changed since this was sent. This is what was sent.', gone: 'The original is no longer there. This is what was sent.' }[file.current];
      const preview = isText(part.mediaType) ? Buffer.from(file.data).toString('utf8') : '';
      const image = /^image\/(png|jpeg|gif|webp)$/.test(part.mediaType);
      return html`<div class="file"><strong>${part.name}</strong><a href="/files/${task.id}/${part.id}" download>Download</a></div>
        ${note ? html`<p class="note small">${note}</p>` : ''}${preview ? html`<pre>${visible(preview.slice(0, PREVIEW))}</pre>` : ''}${preview.length > PREVIEW ? html`<p class="note small">Only the first ${PREVIEW.toLocaleString('en-US')} of ${preview.length.toLocaleString('en-US')} characters are shown. Download it to read all of it.</p>` : ''}${image ? html`<p><img src="/files/${task.id}/${part.id}" alt="${part.name}" width="100%"></p>` : ''}
        <p class="small soft">Version <code>${part.version.slice(0, 12)}</code></p>`;
    }
  }
}
