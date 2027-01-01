#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type Message as WireMessage, type Part as WirePart, Role, type Task as WireTask, TaskState } from '@a2a-js/sdk';
import { ClientFactory, ClientFactoryOptions, JsonRpcTransportFactory, RestTransportFactory } from '@a2a-js/sdk/client';
import { Commons, nameFrom, type Participant } from './commons.ts';
import { Refusal } from './errors.ts';
import { mediaTypeOf } from './files.ts';
import { APPROVAL, COMMAND, VERSION } from './names.ts';
import { counted } from './record.ts';
import { serve } from './server.ts';

const PORT = 4884;
const SIGN_IN_MS = 15 * 60 * 1000;

const HELP = `a2a-commons ${VERSION}
Communication and context sharing for the A2A protocol.

Run it
  start [--port ${PORT}] [--host 127.0.0.1] [--public-url https://…] [--name "Your name"]
        [--proxies 1] [--storage-mb 500] [--wait-seconds 25] [--allow-private-webhooks]

Who is here
  people                              everyone here, and their addresses
  add agent <name> [--for person] [--title "…"] [--about "…"] [--may-write a,b]
  add person <name> [--title "…"] [--notify https://…] [--owner]
  sign-in <person>                    a one-time link to their web page
  notify <person> <web address|off>   where to send a push when something needs them
  key <agent> [--label "…"]           another key for an agent
  keys                                keys and sign-ins that still work
  revoke <id>                         end one of them
  remove <name>                       remove someone and end their keys

Shared folders
  share <name> <folder> [--with a,b]  let agents here read a folder
  shares
  unshare <name>

What happened
  record [--limit 50] [--json]        who did what, for whom
  record --verify                     check that no line and no message was altered
  clear --older-than <days>           delete finished messages and their files
  backup <file>                       copy the whole database to a new file

From an agent's machine, with its key in A2A_COMMONS_KEY
  watch <commons address> --run "<command>"     run your command when mail arrives
  send <A2A address> "<text>" [--file path]… [--ask] [--wait]
        with --wait, it ends with 0 only if it was answered, or with --ask, approved

Everything is kept in ~/.a2a-commons. Set A2A_COMMONS_HOME to use another folder.
`;

const say = (line = ''): void => void process.stdout.write(`${line}\n`);

class Usage extends Error {}

const OPTIONS = {
  port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' }, owner: { type: 'boolean' }, proxies: { type: 'string' },
  'wait-seconds': { type: 'string' }, 'storage-mb': { type: 'string' }, 'allow-private-webhooks': { type: 'boolean' }, for: { type: 'string' }, title: { type: 'string' }, about: { type: 'string' },
  'may-write': { type: 'string' }, notify: { type: 'string' }, label: { type: 'string' }, name: { type: 'string' }, with: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' },
  verify: { type: 'boolean' }, 'older-than': { type: 'string' }, run: { type: 'string' }, file: { type: 'string', multiple: true }, ask: { type: 'boolean' },
  wait: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
} as const;

const number = (given: string | undefined, fallback: number, name: string): number => {
  if (given === undefined) return fallback;
  const value = Number(given);
  if (!Number.isFinite(value) || value < 0) throw new Usage(`--${name} has to be a number.`);
  return value;
};
const names = (given: string | undefined): string[] | undefined => given?.split(',').map((n) => n.trim()).filter(Boolean);
const need = (value: string | undefined, what: string): string => {
  if (!value) throw new Usage(`${what} is missing.`);
  return value;
};

const home = (): string => process.env['A2A_COMMONS_HOME'] ?? join(homedir(), '.a2a-commons');
const log = (line: string): void => void process.stderr.write(`${new Date().toISOString()} ${line}\n`);
const pauseFor = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const open = (storageMb?: number): Commons => new Commons({ path: join(home(), 'commons.db'), log, ...(storageMb ? { storagePerParticipant: storageMb * 1024 * 1024 } : {}) });
const addressOf = (commons: Commons): string => commons.setting('public_url') ?? `http://localhost:${PORT}`;

function firstOwner(given: string | undefined): { name: string; title: string } {
  const title = given ?? userInfo().username;
  return { name: nameFrom(title) || 'me', title };
}

function signInLink(commons: Commons, name: string): string {
  return `${addressOf(commons)}/sign-in?key=${commons.issue(name, 'sign_in', { expiresInMs: SIGN_IN_MS }).secret}`;
}

function howToConnect(commons: Commons, who: Participant, key: string): void {
  const address = addressOf(commons);
  say(`${who.title} is here${who.actsFor ? `, acting for ${who.actsFor}` : ''}. Its key, shown once:`);
  say();
  say(`  ${key}`);
  say();
  say('Connect Claude Code:');
  say(`  claude mcp add --transport http a2a-commons ${address}/mcp --header "Authorization: Bearer ${key}"`);
  say('Connect anything else that speaks MCP:');
  say(`  ${address}/mcp, with the key as a bearer token`);
  say('Other agents reach it over A2A at:');
  say(`  ${address}/a/${who.name}/`);
}

async function start(values: ReturnType<typeof read>['values']): Promise<void> {
  const commons = open(number(values['storage-mb'], 500, 'storage-mb'));
  const first = !commons.participants().some((p) => p.isOwner);
  if (first) {
    const who = firstOwner(values.name);
    commons.addParticipant({ ...who, kind: 'person', owner: true });
  }
  const host = values.host ?? '127.0.0.1';
  const publicUrl = values['public-url'];
  const running = await serve({
    commons,
    port: number(values.port, PORT, 'port'),
    host,
    proxies: number(values.proxies, 0, 'proxies'),
    blockingMs: number(values['wait-seconds'], 25, 'wait-seconds') * 1000,
    allowPrivateWebhooks: values['allow-private-webhooks'] ?? false,
    log,
    ...(publicUrl ? { publicUrl } : {}),
  }).catch((error: NodeJS.ErrnoException) => {
    commons.close();
    if (error.code === 'EADDRINUSE') throw new Usage('That port is in use. Is a2a-commons already running? Use --port for another one.');
    throw error;
  });
  commons.setSetting('public_url', running.url);
  say(`A2A Commons is running at ${running.url}`);
  const owner = commons.participants().find((p) => p.isOwner)!;
  if (first) {
    say();
    say('Open your page with this link. It works once, for 15 minutes:');
    say(`  ${signInLink(commons, owner.name)}`);
    say();
    say('Then, in another terminal, add your first agent:');
    say(`  ${COMMAND} add agent claude-code`);
  } else {
    say(`For a link to your page: ${COMMAND} sign-in ${owner.name}`);
  }
  if (host !== '127.0.0.1' && host !== 'localhost' && !running.url.startsWith('https:')) {
    say();
    say("Careful: this can be reached from other machines without https, so keys and mail can be read on the way. Put it behind a proxy with https and set --public-url.");
  }
  if (running.url.startsWith('https:') && !values.proxies) {
    say();
    say('If a proxy stands in front of this, add --proxies 1, so that wrong keys are counted for each visitor and not for the proxy.');
  }
  process.on('unhandledRejection', (error) => log(`error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`));
  const stop = (): void => {
    void running.close().then(() => {
      commons.close();
      process.exit(0);
    });
  };
  process.once('SIGHUP', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

async function watch(address: string, command: string): Promise<void> {
  const key = need(process.env['A2A_COMMONS_KEY'], "A2A_COMMONS_KEY, the agent's key,");
  const base = address.replace(/\/+$/, '');
  const seen = new Set<string>();
  let pause = 1000;
  let failures = 0;
  let retryAt = 0;
  let retry: string[] = [];
  say(`Watching ${base}. Your command runs when something new arrives.`);
  for (;;) {
    let response: Response;
    try {
      response = await fetch(`${base}/wait?seconds=${seen.size ? 0 : 50}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(70_000) });
    } catch {
      await pauseFor(pause);
      pause = Math.min(pause * 2, 60_000);
      continue;
    }
    if (response.status === 401 || response.status === 403) throw new Usage('That key is not valid there.');
    if (response.status === 404) throw new Usage(`There is no commons at ${base}. Give its own address, such as http://localhost:${PORT}, without /a or /mcp.`);
    if (!response.ok) {
      await pauseFor(pause);
      pause = Math.min(pause * 2, 60_000);
      continue;
    }
    pause = 1000;
    const now = (await response.json()) as Record<'waiting' | 'changed' | 'answers', { id: string; seq: number }[]>;
    if (retry.length && Date.now() >= retryAt) {
      for (const item of retry) seen.delete(item);
      retry = [];
    }
    const items = [...now.waiting, ...now.changed, ...now.answers].map((i) => `${i.id}:${i.seq}`);
    const fresh = items.filter((i) => !seen.has(i));
    for (const old of seen) if (!items.includes(old)) seen.delete(old);
    if (!fresh.length) {
      if (items.length) await pauseFor(5000);
      continue;
    }
    for (const item of fresh) seen.add(item);
    say(`${new Date().toLocaleTimeString()}  Mail arrived. Running your command.`);
    const code = await new Promise<number | null>((done) => {
      const child = spawn(command, { shell: true, stdio: 'inherit' });
      child.on('error', () => done(null));
      child.on('close', done);
    });
    if (code === 0) {
      failures = 0;
      continue;
    }
    const wait = Math.min(30_000 * 2 ** failures, 15 * 60_000);
    failures += 1;
    retryAt = Date.now() + wait;
    retry = [...retry, ...fresh];
    process.stderr.write(`your command ended with ${code ?? 'an error'}. Trying again in ${Math.round(wait / 1000)} seconds if that mail still waits.\n`);
  }
}

async function send(address: string, text: string, options: { files: string[]; ask: boolean; wait: boolean }): Promise<void> {
  try {
    await sendTo(address, text, options);
  } catch (error) {
    if (error instanceof Usage) throw error;
    const { message, cause } = error as Error & { cause?: { code?: string } };
    throw new Refusal('invalid', `${address}: ${cause?.code ?? message}`);
  }
}

async function sendTo(address: string, text: string, options: { files: string[]; ask: boolean; wait: boolean }): Promise<void> {
  const key = process.env['A2A_COMMONS_KEY'];
  if (!URL.canParse(address)) throw new Usage(`"${address}" is not an address. It looks like http://localhost:${PORT}/a/claude-code/.`);
  const { origin } = new URL(address);
  const signed: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    const to = new URL(input instanceof Request ? input.url : input).origin;
    if (key && to !== origin) throw new Usage(`${origin} says to send messages to ${to}. Your key is only for ${origin}, so nothing was sent.`);
    if (key) headers.set('authorization', `Bearer ${key}`);
    return fetch(input, { ...init, headers });
  };
  const factory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ fetchImpl: signed, legacyCompat: { enabled: true } }), new RestTransportFactory({ fetchImpl: signed })],
    }),
  );
  const client = await factory.createFromUrl(`${address.replace(/\/+$/, '')}/.well-known/agent-card.json`, '');
  const part = (content: WirePart['content'], filename = '', mediaType = ''): WirePart => ({ content, filename, mediaType, metadata: undefined });
  const message: WireMessage = {
    messageId: randomUUID(), contextId: '', taskId: '', role: Role.ROLE_USER, extensions: options.ask ? [APPROVAL] : [], referenceTaskIds: [],
    metadata: options.ask ? { [APPROVAL]: {} } : undefined,
    parts: [part({ $case: 'text', value: text }), ...options.files.map((file) => part({ $case: 'raw', value: readFileSync(file) }, basename(file), mediaTypeOf(file)))],
  };
  let result = await client.sendMessage({ message, tenant: '', metadata: undefined, configuration: { acceptedOutputModes: [], returnImmediately: true, taskPushNotificationConfig: undefined } });
  if (!('status' in result)) {
    say(result.parts.map(shown).join('\n'));
    if (options.ask) process.exitCode = 1;
    return;
  }
  say(`Sent. Task ${result.id}`);
  const settled = [TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED, TaskState.TASK_STATE_INPUT_REQUIRED, TaskState.TASK_STATE_AUTH_REQUIRED];
  let pause = 3000;
  while (options.wait && !settled.includes(result.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED)) {
    await pauseFor(pause);
    try {
      result = (await client.getTask({ id: result.id, tenant: '' })) as WireTask;
      pause = 3000;
    } catch (error) {
      if (!(error instanceof TypeError) && !/\b(408|429|50[234])\b/.test((error as Error).message)) throw error;
      if (pause === 3000) process.stderr.write(`${origin} can't be reached right now. Still waiting.\n`);
      pause = Math.min(pause * 2, 60_000);
    }
  }
  if (!options.wait) return;
  say(TaskState[result.status!.state]!.replace('TASK_STATE_', '').toLowerCase().replace('_', ' '));
  for (const line of [...(result.status?.message?.parts ?? []), ...result.artifacts.flatMap((a) => a.parts)].map(shown)) say(line);
  const approved = result.artifacts.some((a) => a.parts.some((p) => p.content?.$case === 'data' && (p.content.value as { decision?: unknown } | null)?.decision === 'approved'));
  if (result.status!.state !== TaskState.TASK_STATE_COMPLETED || (options.ask && !approved)) process.exitCode = 1;
}

const shown = (part: WirePart): string => {
  switch (part.content?.$case) {
    case 'text':
      return part.content.value;
    case 'data':
      return JSON.stringify(part.content.value);
    case 'url':
      return `${part.filename} ${part.content.value}`.trim();
    default:
      return `[file] ${part.filename}`;
  }
};

const read = (args: string[]) => parseArgs({ args, options: OPTIONS, allowPositionals: true });

async function main(args: string[]): Promise<void> {
  let parsed: ReturnType<typeof read>;
  try {
    parsed = read(args);
  } catch (error) {
    throw new Usage((error as Error).message);
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.version) return say(VERSION);
  if (values.help || !command || command === 'help') return say(HELP);
  if (command === 'start') return start(values);
  if (command === 'watch') return watch(need(rest[0], 'The address of the commons'), need(values.run, '--run'));
  if (command === 'send') return send(need(rest[0], 'The A2A address'), need(rest[1], 'The text'), { files: values.file ?? [], ask: values.ask ?? false, wait: values.wait ?? false });

  const commons = open();
  try {
    switch (command) {
      case 'people':
        for (const p of commons.participants()) {
          say(`${p.name}  ${p.kind}${p.isOwner ? ', owner' : ''}${p.actsFor ? `, acts for ${p.actsFor}` : ''}${p.mayWrite ? `, may write to ${p.mayWrite.join(', ') || 'nobody'}` : ''}`);
          say(`  ${addressOf(commons)}/a/${p.name}/`);
        }
        return;
      case 'add': {
        const [kind, name] = rest;
        if (kind === 'agent') {
          const owners = commons.participants().filter((p) => p.isOwner);
          const actsFor = values.for ?? (owners.length === 1 ? owners[0]!.name : undefined);
          if (!actsFor) throw new Usage(owners.length ? 'Say who it acts for, with --for.' : `Run ${COMMAND} start first, so there is somebody for it to act for.`);
          const mayWrite = names(values['may-write']);
          const who = commons.addParticipant({
            name: need(name, 'A name'), kind, actsFor,
            ...(values.title ? { title: values.title } : {}), ...(values.about ? { about: values.about } : {}), ...(mayWrite ? { mayWrite } : {}),
          });
          howToConnect(commons, who, commons.issue(who.name, 'key', { label: values.label ?? 'first key' }).secret);
          return;
        }
        if (kind === 'person') {
          const who = commons.addParticipant({
            name: need(name, 'A name'), kind, owner: values.owner ?? false,
            ...(values.title ? { title: values.title } : {}), ...(values.about ? { about: values.about } : {}), ...(values.notify ? { notify: values.notify } : {}),
          });
          say(`${who.title} is here. Send them this link. It works once, for 15 minutes:`);
          say(`  ${signInLink(commons, who.name)}`);
          return;
        }
        throw new Usage(`Add an agent or a person: ${COMMAND} add agent <name>`);
      }
      case 'sign-in':
        say('This link works once, for 15 minutes:');
        say(`  ${signInLink(commons, need(rest[0], 'A name'))}`);
        return;
      case 'notify': {
        const to = need(rest[1], 'A web address, or off,');
        commons.setNotify(need(rest[0], 'A name'), to === 'off' ? null : to);
        say(to === 'off' ? 'No more pushes.' : 'They get a push there when something needs them. It never includes what the message says.');
        return;
      }
      case 'key': {
        const who = commons.participant(need(rest[0], 'A name'));
        howToConnect(commons, who, commons.issue(who.name, 'key', { label: values.label ?? '' }).secret);
        return;
      }
      case 'keys':
        for (const c of commons.credentials()) {
          const what = { key: 'key', session: 'signed in on the web', oauth_refresh: 'connected app', sign_in: '', oauth_access: '' }[c.kind];
          say(`${c.id}  ${c.participant}  ${what}${c.label ? ` "${c.label}"` : ''}  made ${c.createdAt.slice(0, 10)}, ${c.lastUsedAt ? `last used ${c.lastUsedAt.slice(0, 10)}` : 'never used'}`);
        }
        return;
      case 'revoke':
        if (!commons.endCredential(need(rest[0], 'An id'))) throw new Usage('Nothing that still works has that id.');
        say('Ended.');
        return;
      case 'remove':
        commons.removeParticipant(need(rest[0], 'A name'));
        say('Removed. Their keys no longer work, and what was still open with them has ended. What they did stays in the record.');
        return;
      case 'share': {
        const shared = commons.share(need(rest[0], 'A name'), resolve(need(rest[1], 'A folder')), names(values.with));
        say(`${shared.where} is shared as "${shared.name}", to read, with ${shared.openTo ? shared.openTo.join(', ') : 'every agent here'}. Hidden files are left out.`);
        return;
      }
      case 'shares':
        for (const s of commons.shares()) say(`${s.name}  ${s.where}  ${s.openTo ? s.openTo.join(', ') : 'every agent here'}`);
        return;
      case 'unshare':
        if (!commons.unshare(need(rest[0], 'A name'))) throw new Usage('Nothing is shared under that name.');
        say('No longer shared. Copies already sent with messages stay with them.');
        return;
      case 'record': {
        if (values.verify) {
          const verdict = commons.verify();
          if (!verdict.whole) {
            say(`ALTERED: ${verdict.why}.`);
            process.exitCode = 1;
            return;
          }
          say(`All ${counted(verdict.lines, 'line')} and ${counted(verdict.messages, 'message')} check out. Latest seal: ${verdict.head}`);
          return;
        }
        for (const line of commons.record({ limit: number(values.limit, 50, 'limit') })) {
          say(values.json ? JSON.stringify(line) : `${line.at}  ${line.actor}${line.onBehalfOf ? ` for ${line.onBehalfOf}` : ''}  ${line.act}  ${line.taskId ?? ''}  ${JSON.stringify(line.detail)}`);
        }
        return;
      }
      case 'clear': {
        if (values['older-than'] === undefined) throw new Usage(`Say how old, in days: ${COMMAND} clear --older-than 90`);
        const done = commons.clear(number(values['older-than'], 0, 'older-than') * 24 * 60 * 60 * 1000);
        say(`Deleted ${counted(done.messages, 'finished message')} and ${counted(done.files, 'file')}. The record of who did what is kept.`);
        return;
      }
      case 'backup': {
        const to = resolve(need(rest[0], 'A file'));
        if (existsSync(to)) throw new Usage(`${to} already exists.`);
        commons.backup(to);
        say(`Copied to ${to}. It holds all mail, so keep it as safe as the original.`);
        return;
      }
      default:
        throw new Usage(`There is no "${command}".`);
    }
  } finally {
    commons.close();
  }
}

main(process.argv.slice(2)).catch((error: Error) => {
  if (error instanceof Usage) process.stderr.write(`${error.message}\nSee: ${COMMAND} help\n`);
  else if (error instanceof Refusal) process.stderr.write(`${error.message}\n`);
  else process.stderr.write(`${error.stack ?? error.message}\n`);
  process.exit(1);
});
