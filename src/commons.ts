import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { type Db, openDb, transaction } from './db.ts';
import { Refusal } from './errors.ts';
import { Folder, MAX_FILE_BYTES, mediaTypeOf, type Place, sha256 } from './files.ts';
import { readRecord, type RecordEntry, sealOf, type Verdict, verifyRecord, writeRecord } from './record.ts';

export type Kind = 'agent' | 'person';
export type State = 'submitted' | 'working' | 'input_required' | 'completed' | 'failed' | 'canceled' | 'rejected';
export type Outcome = 'done' | 'failed' | 'question' | 'declined';
export type Decision = 'approved' | 'changes' | 'declined';
export type CredentialKind = 'key' | 'sign_in' | 'session' | 'oauth_access' | 'oauth_refresh';

export const ENDED: readonly State[] = ['completed', 'failed', 'canceled', 'rejected'];
export const PAUSED: readonly State[] = ['input_required'];
export const MAX_TEXT = 100_000;
export const MAX_PARTS = 50;
export const MAX_FILES = 20;
export const MAX_OPEN_PER_PAIR = 100;
export const TAKEN_FOR_MS = 2 * 60 * 60 * 1000;
export const MAX_MESSAGES_PER_TASK = 200;
export const MAX_TASK_TEXT = 2 * 1024 * 1024;
export const MAX_TASK_FILES = 50 * 1024 * 1024;
export const MAX_ACTS_PER_HOUR = 2000;
const MAX_DEPTH = 32;
const OPEN = "('submitted', 'working', 'input_required')";
const WAITING = "recipient = :who AND (state = 'submitted' OR (state = 'working' AND (taken_until IS NULL OR taken_until <= :now)))";

export type PartIn =
  | { type: 'text'; text: string }
  | { type: 'data'; data: unknown }
  | { type: 'link'; url: string; name?: string; mediaType?: string }
  | { type: 'file'; name: string; mediaType?: string; data: Uint8Array }
  | { type: 'shared'; share: string; path: string }
  | { type: 'forward'; taskId: string; fileId: string };

export type Part =
  | { type: 'text'; text: string }
  | { type: 'data'; data: unknown }
  | { type: 'link'; url: string; name: string; mediaType: string }
  | { type: 'file'; id: string; name: string; mediaType: string; size: number; version: string; from?: { share: string; path: string } };

export interface Credential {
  id: string;
  kind: CredentialKind;
  participant: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface Share {
  name: string;
  where: string;
  openTo: string[] | null;
}

export interface Participant {
  name: string;
  kind: Kind;
  title: string;
  about: string;
  actsFor: string | null;
  isOwner: boolean;
  mayWrite: string[] | null;
  notify: string | null;
  createdAt: string;
}

export interface Message {
  id: number;
  messageId: string;
  author: string;
  slot: 'history' | 'result' | 'status';
  title: string;
  parts: Part[];
  at: string;
}

export interface Task {
  id: string;
  contextId: string;
  sender: string;
  recipient: string;
  onBehalfOf: string | null;
  kind: 'message' | 'approval';
  state: State;
  createdAt: string;
  updatedAt: string;
  updatedSeq: number;
  readTo: number | null;
  takenUntil: string | null;
  seenBySender: boolean;
  messages: Message[];
}

export interface TaskEvent {
  seq: number;
  taskId: string;
  contextId: string;
  kind: 'status' | 'result';
  state: State | null;
  message: Message | null;
  at: string;
}

interface ParticipantRow {
  name: string;
  kind: Kind;
  title: string;
  about: string;
  acts_for: string | null;
  is_owner: number;
  may_write: string | null;
  notify: string | null;
  created_at: string;
}

interface TaskRow {
  id: string;
  context_id: string;
  sender: string;
  recipient: string;
  on_behalf_of: string | null;
  kind: 'message' | 'approval';
  state: State;
  message_id: string;
  fingerprint: string;
  created_at: string;
  updated_at: string;
  updated_seq: number;
  taken_until: string | null;
  read_to: number | null;
  seen_by_sender: number;
}

interface MessageRow {
  id: number;
  task_id: string;
  message_id: string;
  author: string;
  slot: Message['slot'];
  title: string;
  body: string;
  salt: string;
  fingerprint: string;
  at: string;
}

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const RESERVED = ['owner', 'commons'];
const ALWAYS_NOTED = ['revoked', 'signed_in'];
const MEDIA_TYPE = /^[a-z0-9][\w.+-]{0,60}\/[\w.+-]{1,60}$/i;
const INVISIBLE = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
export const oneLine = (value: string): string => value.replace(INVISIBLE, ' ').trim();
export const shortLine = (value: string, most: number): string => Array.from(oneLine(value.slice(0, most * 4))).slice(0, most).join('');
export const nameFrom = (title: string): string => {
  const name = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '');
  return RESERVED.includes(name) ? '' : name;
};
const isWebAddress = (value: string): boolean => /^https?:\/\/[^/\s]/i.test(value) && URL.canParse(value);
const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex');

export interface CommonsOptions {
  path: string;
  now?: () => Date;
  storagePerParticipant?: number;
  log?: (line: string) => void;
}

export class Commons {
  readonly db: Db;
  readonly #now: () => Date;
  readonly #storage: number;
  readonly #log: (line: string) => void;
  readonly #bell = new EventEmitter();
  #closed = false;

  constructor(options: CommonsOptions) {
    this.db = openDb(options.path);
    this.#now = options.now ?? (() => new Date());
    this.#storage = options.storagePerParticipant ?? 500 * 1024 * 1024;
    this.#log = options.log ?? (() => {});
    this.#bell.setMaxListeners(0);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#bell.emit('close');
    this.db.close();
  }

  now(): string {
    return this.#now().toISOString();
  }

  #later(ms: number): string {
    return new Date(this.#now().getTime() + ms).toISOString();
  }

  on(event: 'task' | 'arrival', listener: (task: Task) => void): () => void {
    const safely = (task: Task): void => {
      try {
        listener(task);
      } catch (error) {
        this.#log(`a listener failed: ${(error as Error).message}`);
      }
    };
    this.#bell.on(event, safely);
    return () => this.#bell.off(event, safely);
  }

  addParticipant(input: {
    name: string;
    kind: Kind;
    title?: string;
    about?: string;
    actsFor?: string;
    owner?: boolean;
    mayWrite?: string[];
    notify?: string;
  }): Participant {
    if (!NAME.test(input.name)) {
      throw new Refusal('invalid', `"${input.name}" can't be a name. Use up to 40 lowercase letters, digits and dashes, such as claude-code.`);
    }
    if (RESERVED.includes(input.name)) throw new Refusal('invalid', `"${input.name}" is kept for the record. Choose another name.`);
    if (input.kind === 'person' && input.actsFor) throw new Refusal('invalid', 'A person acts for themselves.');
    if (input.kind === 'agent' && input.owner) throw new Refusal('invalid', 'Only a person can own a commons.');
    if (input.notify && !isWebAddress(input.notify)) throw new Refusal('invalid', 'notify has to be a web address.');
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM participants WHERE name = ?').get(input.name)) {
        throw new Refusal('conflict', `"${input.name}" is already used here. A removed name can't be used again, because the record still names it.`);
      }
      if (input.actsFor && this.participant(input.actsFor).kind !== 'person') {
        throw new Refusal('invalid', `"${input.actsFor}" is an agent. An agent acts for a person.`);
      }
      for (const other of input.mayWrite ?? []) this.participant(other);
      this.db
        .prepare(
          `INSERT INTO participants (name, kind, title, about, acts_for, is_owner, may_write, notify, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.name, input.kind, oneLine(input.title ?? '') || input.name, oneLine(input.about ?? ''), input.actsFor ?? null,
          input.owner ? 1 : 0, input.mayWrite ? JSON.stringify(input.mayWrite) : null, input.notify ?? null, this.now(),
        );
      this.#note('owner', null, 'added', null, { participant: input.name, kind: input.kind, actsFor: input.actsFor ?? null });
      return this.participant(input.name);
    });
  }

  removeParticipant(name: string): void {
    transaction(this.db, () => {
      const agents = this.participants().filter((p) => p.actsFor === name);
      if (agents.length) throw new Refusal('conflict', `These agents act for ${name}: ${agents.map((a) => a.name).join(', ')}. Remove them first.`);
      const owners = this.participants().filter((p) => p.isOwner);
      if (this.participant(name).isOwner && owners.length === 1) throw new Refusal('conflict', `${name} is the only owner here. Add another owner first.`);
      const open = this.db.prepare(`SELECT id, sender FROM tasks WHERE (sender = :name OR recipient = :name) AND state IN ${OPEN}`).all({ name }) as { id: string; sender: string }[];
      for (const task of open) {
        this.db.prepare('UPDATE tasks SET taken_until = NULL, seen_by_sender = 0 WHERE id = ?').run(task.id);
        this.#move(task.id, task.sender === name ? 'canceled' : 'failed', null);
      }
      this.db.prepare('UPDATE participants SET removed_at = ? WHERE name = ?').run(this.now(), name);
      this.db.prepare('UPDATE credentials SET revoked_at = ? WHERE participant = ? AND revoked_at IS NULL').run(this.now(), name);
      this.db.prepare('DELETE FROM webhooks WHERE owner = ?').run(name);
      this.#note('owner', null, 'removed', null, { participant: name });
    });
  }

  participant(name: string): Participant {
    const row = this.db.prepare('SELECT * FROM participants WHERE name = ? AND removed_at IS NULL').get(name) as ParticipantRow | undefined;
    if (!row) throw new Refusal('not_found', `Nobody here is called "${oneLine(name).slice(0, 60)}".`);
    return toParticipant(row);
  }

  everKnown(name: string): Participant | null {
    const row = this.db.prepare('SELECT * FROM participants WHERE name = ?').get(name) as ParticipantRow | undefined;
    return row ? toParticipant(row) : null;
  }

  unusedName(base: string): string {
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}-${n}`;
      if (!this.everKnown(name)) return name;
    }
  }

  participants(): Participant[] {
    const rows = this.db.prepare('SELECT * FROM participants WHERE removed_at IS NULL ORDER BY kind DESC, name').all();
    return (rows as unknown as ParticipantRow[]).map(toParticipant);
  }

  reachableBy(name: string): Participant[] {
    const me = this.participant(name);
    return this.participants().filter((other) => other.name !== name && (!me.mayWrite || me.mayWrite.includes(other.name)));
  }

  setNotify(name: string, notify: string | null): void {
    if (notify && !isWebAddress(notify)) throw new Refusal('invalid', 'notify has to be a web address.');
    this.participant(name);
    this.db.prepare('UPDATE participants SET notify = ? WHERE name = ?').run(notify, name);
  }

  issue(
    participant: string,
    kind: CredentialKind,
    options: { label?: string; expiresInMs?: number; clientId?: string; family?: string; renewal?: boolean } = {},
  ): { id: string; secret: string; expiresAt: string | null } {
    const who = this.participant(participant);
    if (who.kind === 'person' && kind !== 'sign_in' && kind !== 'session') {
      throw new Refusal('not_allowed', `${who.title} is a person, and a person signs in on the web page. Keys are for agents, so that no agent can answer as a person.`);
    }
    if (who.kind === 'agent' && (kind === 'sign_in' || kind === 'session')) {
      throw new Refusal('not_allowed', `${who.title} is an agent. Only a person signs in on the web page.`);
    }
    const secret = `commons_${randomBytes(32).toString('base64url')}`;
    const id = randomUUID().slice(0, 8);
    const expiresAt = options.expiresInMs ? this.#later(options.expiresInMs) : null;
    transaction(this.db, () => {
      this.db
        .prepare('INSERT INTO credentials (id, hash, kind, participant, client_id, family, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, hashKey(secret), kind, participant, options.clientId ?? null, options.family ?? null, options.label ?? '', this.now(), expiresAt);
      if (kind === 'oauth_refresh' && !options.renewal) this.#note('owner', null, 'connected', null, { participant, credential: id, app: options.label ?? '' });
      if (kind === 'key' || kind === 'sign_in') this.#note('owner', null, `issued_${kind}`, null, { participant, credential: id, label: options.label ?? '' });
    });
    return { id, secret, expiresAt };
  }

  everIssued(secret: string): boolean {
    return this.db.prepare('SELECT 1 FROM credentials WHERE hash = ?').get(hashKey(secret)) !== undefined;
  }

  authenticate(secret: string | undefined, kinds: readonly CredentialKind[]): { participant: Participant; credentialId: string; clientId: string | null; family: string | null; expiresAt: string | null } | null {
    if (!secret || secret.length > 200) return null;
    const row = this.db
      .prepare(
        `SELECT c.id, c.kind, c.participant, c.client_id, c.family, c.expires_at, c.last_used_at FROM credentials c
           JOIN participants p ON p.name = c.participant AND p.removed_at IS NULL
          WHERE c.hash = ? AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?)`,
      )
      .get(hashKey(secret), this.now()) as
      | { id: string; kind: CredentialKind; participant: string; client_id: string | null; family: string | null; expires_at: string | null; last_used_at: string | null }
      | undefined;
    if (!row || !kinds.includes(row.kind)) return null;
    const minute = this.now().slice(0, 16);
    if (row.last_used_at?.slice(0, 16) !== minute) this.db.prepare('UPDATE credentials SET last_used_at = ? WHERE id = ?').run(this.now(), row.id);
    return { participant: this.participant(row.participant), credentialId: row.id, clientId: row.client_id, family: row.family, expiresAt: row.expires_at };
  }

  holds(credentialId: string): boolean {
    return (
      !this.#closed &&
      this.db
        .prepare(
          `SELECT 1 FROM credentials c JOIN participants p ON p.name = c.participant AND p.removed_at IS NULL
            WHERE c.id = ? AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?)`,
        )
        .get(credentialId, this.now()) !== undefined
    );
  }

  spendSignIn(secret: string): { secret: string; expiresAt: string | null } | null {
    const spent = transaction(this.db, () => {
      const found = this.authenticate(secret, ['sign_in']);
      if (!found) return null;
      this.revoke(found.credentialId);
      const session = this.issue(found.participant.name, 'session', { expiresInMs: 30 * 24 * 60 * 60 * 1000 });
      this.#note(found.participant.name, null, 'signed_in', null, { credential: session.id, link: found.credentialId });
      return { name: found.participant.name, session };
    });
    if (spent) this.#bell.emit('sign_in', spent.name);
    return spent?.session ?? null;
  }

  onSignIn(listener: (name: string) => void): () => void {
    this.#bell.on('sign_in', listener);
    return () => this.#bell.off('sign_in', listener);
  }

  spentRefresh(secret: string): { clientId: string; participant: string; family: string; agoMs: number } | null {
    const row = this.db.prepare("SELECT client_id, participant, family, revoked_at FROM credentials WHERE hash = ? AND kind = 'oauth_refresh' AND revoked_at IS NOT NULL").get(hashKey(secret)) as
      | { client_id: string; participant: string; family: string; revoked_at: string }
      | undefined;
    return row ? { clientId: row.client_id, participant: row.participant, family: row.family, agoMs: this.#now().getTime() - Date.parse(row.revoked_at) } : null;
  }

  connectedAs(family: string): string | null {
    const row = this.db.prepare('SELECT participant FROM credentials WHERE family = ? AND revoked_at IS NULL LIMIT 1').get(family) as { participant: string } | undefined;
    return row?.participant ?? null;
  }

  endConnection(family: string, why: string, by = 'owner'): string | null {
    return transaction(this.db, () => {
      const participant = this.connectedAs(family);
      if (!participant) return null;
      this.db.prepare('DELETE FROM webhooks WHERE credential IN (SELECT id FROM credentials WHERE family = ?)').run(family);
      this.db.prepare('UPDATE credentials SET revoked_at = ? WHERE family = ? AND revoked_at IS NULL').run(this.now(), family);
      this.#note(by, null, 'revoked', null, { participant, why });
      return participant;
    });
  }

  credentials(): Credential[] {
    const rows = this.db
      .prepare(
        `SELECT id, kind, participant, label, created_at, last_used_at FROM credentials
          WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND kind IN ('key', 'session', 'oauth_refresh') ORDER BY created_at`,
      )
      .all(this.now()) as unknown as { id: string; kind: CredentialKind; participant: string; label: string; created_at: string; last_used_at: string | null }[];
    return rows.map((r) => ({ id: r.id, kind: r.kind, participant: r.participant, label: r.label, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }

  endCredential(id: string): boolean {
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT participant, family FROM credentials WHERE id = ? AND revoked_at IS NULL').get(id) as { participant: string; family: string | null } | undefined;
      if (!row) return false;
      if (row.family) return this.endConnection(row.family, 'an owner ended it') !== null;
      this.revoke(id);
      this.db.prepare('DELETE FROM webhooks WHERE credential = ?').run(id);
      this.#note('owner', null, 'revoked', null, { participant: row.participant, credential: id });
      return true;
    });
  }

  revoke(id: string): boolean {
    const done = this.db.prepare('UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(this.now(), id);
    return Number(done.changes) > 0;
  }

  send(input: {
    from: string;
    to: string;
    parts: PartIn[];
    messageId?: string;
    contextId?: string;
    taskId?: string;
    kind?: 'message' | 'approval';
  }): Task {
    const from = this.participant(input.from);
    const to = this.participant(input.to);
    if (from.name === to.name) throw new Refusal('invalid', "You can't send mail to yourself.");
    if (from.mayWrite && !from.mayWrite.includes(to.name)) throw new Refusal('not_allowed', `${from.title} isn't allowed to write to ${to.title}.`);
    const kind = input.kind ?? 'message';
    if (kind === 'approval' && to.kind !== 'person') throw new Refusal('invalid', `${to.title} is an agent. Only a person can approve something.`);
    if (kind === 'approval' && input.taskId) throw new Refusal('invalid', 'An approval is asked for on its own. Send it without a taskId, with the same contextId.');
    const messageId = input.messageId || randomUUID();
    checkDepth(input.parts);
    const fingerprint = fingerprintOf(input.parts, kind, input.contextId);

    const { task, fresh } = transaction(this.db, () => {
      if (input.taskId) return this.#followUp(from, to, input.taskId, input.contextId, messageId, fingerprint, input.parts);

      const before = this.db
        .prepare('SELECT * FROM tasks WHERE sender = ? AND recipient = ? AND message_id = ? AND fingerprint = ?')
        .get(from.name, to.name, messageId, fingerprint) as TaskRow | undefined;
      if (before) return { task: this.#task(before), fresh: false };
      const { waiting } = this.db
        .prepare(`SELECT count(*) AS waiting FROM tasks WHERE sender = ? AND recipient = ? AND state IN ${OPEN}`)
        .get(from.name, to.name) as { waiting: number };
      if (waiting >= MAX_OPEN_PER_PAIR) throw new Refusal('too_many', `${to.title} already has ${waiting} open messages from ${from.title}.`);
      if (input.contextId && (input.contextId.length > 200 || oneLine(input.contextId) !== input.contextId)) throw new Refusal('invalid', 'contextId has to be one line of up to 200 characters.');
      if (messageId.length > 200) throw new Refusal('invalid', 'messageId can be up to 200 characters.');
      const contextId = input.contextId || randomUUID();
      const id = randomUUID();
      const at = this.now();
      this.db
        .prepare(
          `INSERT INTO tasks (id, context_id, sender, recipient, on_behalf_of, kind, state, message_id, fingerprint, created_at, updated_at, updated_seq)
           VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?, ?, 0)`,
        )
        .run(id, contextId, from.name, to.name, from.actsFor, kind, messageId, fingerprint, at, at);
      const wrote = this.#write(id, messageId, from.name, 'history', '', input.parts, { fingerprint });
      this.#move(id, 'submitted', null);
      this.#note(from.name, from.actsFor, kind === 'approval' ? 'asked' : 'sent', id, { to: to.name, ...wrote });
      return { task: this.task(id), fresh: true };
    });
    if (fresh) this.#ring(task, true);
    return task;
  }

  #followUp(from: Participant, to: Participant, taskId: string, contextId: string | undefined, messageId: string, fingerprint: string, parts: PartIn[]): { task: Task; fresh: boolean } {
    const task = this.#row(taskId);
    if (!task || task.sender !== from.name || task.recipient !== to.name) throw new Refusal('not_found', `There is no task ${taskId}.`);
    if (contextId && contextId !== task.context_id) throw new Refusal('invalid', 'contextId and taskId belong to different conversations.');
    const same = this.db.prepare('SELECT 1 FROM messages WHERE task_id = ? AND message_id = ? AND author = ? AND fingerprint = ?').get(taskId, messageId, from.name, fingerprint);
    if (same) return { task: this.#task(task), fresh: false };
    if (ENDED.includes(task.state)) throw new Refusal('ended', 'That one has ended. Send a new message in the same conversation instead.');
    if (task.kind === 'approval') throw new Refusal('not_allowed', "An approval can't be added to, so that what is approved is what was shown. Withdraw it and ask again.");
    const wrote = this.#write(taskId, messageId, from.name, 'history', '', parts, { fingerprint });
    if (task.state === 'input_required') {
      this.db.prepare('UPDATE tasks SET taken_until = NULL, seen_by_sender = 1 WHERE id = ?').run(taskId);
      this.#move(taskId, 'submitted', null);
    } else {
      this.#touch(taskId);
    }
    this.#note(from.name, from.actsFor, 'added', taskId, { to: to.name, ...wrote });
    return { task: this.task(taskId), fresh: true };
  }

  take(taskId: string, by: string): Task {
    const task = transaction(this.db, () => {
      const row = this.#mine(taskId, by);
      if (ENDED.includes(row.state)) throw new Refusal('ended', 'That one has already ended.');
      if (row.state === 'input_required') throw new Refusal('not_allowed', `That one is waiting for ${row.sender} to answer a question.`);
      if (row.kind === 'approval') throw new Refusal('not_allowed', 'An approval is answered by its person, on their page.');
      const done = this.db
        .prepare(
          `UPDATE tasks SET taken_until = ?
            WHERE id = ? AND (state = 'submitted' OR (state = 'working' AND (taken_until IS NULL OR taken_until <= ?)))`,
        )
        .run(this.#later(TAKEN_FOR_MS), taskId, this.now());
      if (Number(done.changes) === 0) throw new Refusal('taken', `Another ${by} session is already on that one, until ${row.taken_until}.`);
      if (row.state !== 'working') this.#move(taskId, 'working', null);
      this.markRead(taskId, by);
      this.#note(by, this.participant(by).actsFor, 'took', taskId, {});
      return this.task(taskId);
    });
    this.#ring(task, false);
    return task;
  }

  markRead(taskId: string, by: string): void {
    this.db.prepare('UPDATE tasks SET read_to = (SELECT max(id) FROM messages WHERE task_id = :taskId) WHERE id = :taskId AND recipient = :by').run({ taskId, by });
  }

  addedSinceRead(task: Task, readTo = task.readTo): Message[] {
    return readTo === null ? [] : task.messages.filter((m) => m.id > readTo && m.author === task.sender);
  }

  putBack(taskId: string, by: string): Task {
    const task = transaction(this.db, () => {
      const row = this.#mine(taskId, by);
      if (row.state !== 'working') throw new Refusal('not_taken', 'Nobody has taken that one.');
      this.db.prepare('UPDATE tasks SET taken_until = NULL WHERE id = ?').run(taskId);
      this.#move(taskId, 'submitted', null);
      this.#note(by, this.participant(by).actsFor, 'put_back', taskId, {});
      return this.task(taskId);
    });
    this.#ring(task, true);
    return task;
  }

  reply(input: { taskId: string; by: string; readTo?: number; outcome?: Outcome; text?: string; results?: { title?: string; parts: PartIn[] }[] }): Task {
    const outcome = input.outcome ?? 'done';
    const results = input.results ?? [];
    const text = input.text?.trim() ?? '';
    if (!text && !results.length) throw new Refusal('invalid', 'A reply needs some words or a file.');
    for (const result of results) checkDepth(result.parts);
    const task = transaction(this.db, () => {
      const row = this.#mine(input.taskId, input.by);
      if (ENDED.includes(row.state)) throw new Refusal('ended', 'That one has already ended.');
      if (row.kind === 'approval') throw new Refusal('not_allowed', 'An approval is answered by its person, on their page.');
      const newest = this.db.prepare('SELECT max(id) AS id FROM messages WHERE task_id = ? AND author = ?').get(row.id, row.sender) as { id: number };
      const readTo = input.readTo ?? row.read_to;
      if (readTo !== null && newest.id > readTo) throw new Refusal('changed', 'Something was added to that since you read it.');
      const wrote: Wrote = { seals: [] };
      const write = (slot: Message['slot'], title: string, parts: PartIn[]): void => {
        const one = this.#write(row.id, randomUUID(), input.by, slot, title, parts, { answer: true });
        wrote.seals.push(...one.seals);
        if (one.files) wrote.files = [...(wrote.files ?? []), ...one.files];
      };
      for (const result of results) {
        write('result', shortLine(result.title ?? '', 200), result.parts);
        this.#event(row.id, 'result', null, this.#lastMessage(row.id));
      }
      let said: number | null = null;
      if (text) {
        write(outcome === 'done' ? 'result' : 'status', outcome === 'done' ? 'Reply' : '', [{ type: 'text', text }]);
        said = this.#lastMessage(row.id);
        if (outcome === 'done') {
          this.#event(row.id, 'result', null, said);
          said = null;
        }
      }
      const state: State = outcome === 'done' ? 'completed' : outcome === 'failed' ? 'failed' : outcome === 'declined' ? 'rejected' : 'input_required';
      this.db.prepare('UPDATE tasks SET taken_until = NULL, seen_by_sender = 0 WHERE id = ?').run(row.id);
      this.#move(row.id, state, said);
      this.#note(input.by, this.participant(input.by).actsFor, outcome === 'question' ? 'asked_back' : `replied_${outcome}`, row.id, { to: row.sender, ...wrote });
      return this.task(row.id);
    });
    this.#ring(task, false);
    return task;
  }

  progress(taskId: string, by: string, text: string): Task {
    const task = transaction(this.db, () => {
      const row = this.#mine(taskId, by);
      if (row.state !== 'working') throw new Refusal('not_taken', 'Take it first.');
      const wrote = this.#write(row.id, randomUUID(), by, 'status', '', [{ type: 'text', text }]);
      this.#note(by, this.participant(by).actsFor, 'told_progress', row.id, { to: row.sender, ...wrote });
      this.db.prepare('UPDATE tasks SET taken_until = ? WHERE id = ?').run(this.#later(TAKEN_FOR_MS), taskId);
      this.#move(row.id, 'working', this.#lastMessage(row.id));
      return this.task(row.id);
    });
    this.#ring(task, false);
    return task;
  }

  decide(input: { taskId: string; by: string; decision: Decision; note?: string; session?: string }): Task {
    const person = this.participant(input.by);
    if (person.kind !== 'person') throw new Refusal('not_allowed', 'Only a person can answer an approval.');
    const note = input.note?.trim() ?? '';
    if (input.decision === 'changes' && !note) throw new Refusal('invalid', 'Say what should change.');
    const task = transaction(this.db, () => {
      const row = this.#mine(input.taskId, input.by);
      if (row.kind !== 'approval') throw new Refusal('invalid', 'That is a message, not an approval.');
      if (ENDED.includes(row.state)) throw new Refusal('ended', 'That one has already been answered.');
      const parts: PartIn[] = [{ type: 'data', data: { decision: input.decision, ...(note ? { note } : {}) } }];
      if (note) parts.push({ type: 'text', text: note });
      const wrote = this.#write(row.id, randomUUID(), input.by, 'result', 'Decision', parts, { answer: true, free: true });
      this.#event(row.id, 'result', null, this.#lastMessage(row.id));
      this.db.prepare('UPDATE tasks SET seen_by_sender = 0 WHERE id = ?').run(row.id);
      this.#move(row.id, 'completed', null);
      this.#note(input.by, null, input.decision === 'approved' ? 'approved' : input.decision === 'changes' ? 'asked_for_changes' : 'said_no', row.id, { to: row.sender, ...(input.session ? { session: input.session } : {}), ...wrote });
      return this.task(row.id);
    });
    this.#ring(task, false);
    return task;
  }

  withdraw(taskId: string, by: string): Task {
    const task = transaction(this.db, () => {
      const row = this.#row(taskId);
      if (!row || row.sender !== by) throw new Refusal('not_found', `There is no task ${taskId}.`);
      if (ENDED.includes(row.state)) throw new Refusal('ended', 'That one has already ended.');
      this.db.prepare('UPDATE tasks SET taken_until = NULL WHERE id = ?').run(taskId);
      this.#move(taskId, 'canceled', null);
      this.#note(by, this.participant(by).actsFor, 'withdrew', taskId, {});
      return this.task(taskId);
    });
    this.#ring(task, false);
    return task;
  }

  task(taskId: string): Task {
    const row = this.#row(taskId);
    if (!row) throw new Refusal('not_found', `There is no task ${taskId}.`);
    return this.#task(row);
  }

  taskFor(taskId: string, who: string): Task {
    const row = this.#row(taskId);
    if (!row || (row.sender !== who && row.recipient !== who)) throw new Refusal('not_found', `There is no task ${taskId}.`);
    return this.#task(row);
  }

  waiting(who: string, limit = 50, skip = 0): Task[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (SELECT *, row_number() OVER (PARTITION BY sender ORDER BY created_at, id) AS turn FROM tasks WHERE ${WAITING})
          ORDER BY turn, created_at, id LIMIT :limit OFFSET :skip`,
      )
      .all({ who, now: this.now(), limit, skip }) as unknown as TaskRow[];
    return rows.map((row) => this.#task(row, true));
  }

  waitingCount(who: string): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM tasks WHERE ${WAITING}`).get({ who, now: this.now() }) as { n: number }).n;
  }

  answers(who: string, limit = 50): Task[] {
    const rows = this.db.prepare('SELECT * FROM tasks WHERE sender = ? AND seen_by_sender = 0 ORDER BY updated_seq LIMIT ?').all(who, limit) as unknown as TaskRow[];
    return rows.map((row) => this.#task(row, true));
  }

  answersCount(who: string): number {
    return (this.db.prepare('SELECT count(*) AS n FROM tasks WHERE sender = ? AND seen_by_sender = 0').get(who) as { n: number }).n;
  }

  changedWhileWorking(who: string): Task[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks t WHERE recipient = ? AND state = 'working' AND read_to IS NOT NULL
            AND EXISTS (SELECT 1 FROM messages m WHERE m.task_id = t.id AND m.author = t.sender AND m.id > t.read_to) ORDER BY updated_seq LIMIT 50`,
      )
      .all(who) as unknown as TaskRow[];
    return rows.map((row) => this.#task(row, true));
  }

  owedBy(person: string): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE (recipient = :person AND state IN ('submitted', 'working')) OR (sender = :person AND state = 'input_required') ORDER BY kind, updated_seq DESC`)
      .all({ person }) as unknown as TaskRow[];
    return rows.map((row) => this.#task(row, true));
  }

  owedTo(person: string): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE (sender = :person AND state IN ('submitted', 'working')) OR (recipient = :person AND state = 'input_required') ORDER BY updated_seq DESC`)
      .all({ person }) as unknown as TaskRow[];
    return rows.map((row) => this.#task(row, true));
  }

  finished(person: string, limit: number, beforeSeq?: number): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE (sender = :person OR recipient = :person) AND state NOT IN ${OPEN} AND (:before IS NULL OR updated_seq < :before) ORDER BY updated_seq DESC LIMIT :limit`)
      .all({ person, before: beforeSeq ?? null, limit }) as unknown as TaskRow[];
    return rows.map((row) => this.#task(row, true));
  }

  lastChangeFor(person: string): number {
    return (this.db.prepare('SELECT coalesce(max(updated_seq), 0) AS seq FROM tasks WHERE sender = :person OR recipient = :person').get({ person }) as { seq: number }).seq;
  }

  markSeen(taskId: string, by: string): void {
    this.db.prepare('UPDATE tasks SET seen_by_sender = 1 WHERE id = ? AND sender = ?').run(taskId, by);
  }

  list(filter: { sender?: string; recipient?: string; either?: string; contextId?: string; state?: State; since?: string; beforeSeq?: number; limit: number; maxBytes?: number }): { tasks: Task[]; total: number; more: boolean } {
    const where = `(:sender IS NULL OR sender = :sender) AND (:recipient IS NULL OR recipient = :recipient) AND (:either IS NULL OR sender = :either OR recipient = :either)
      AND (:context IS NULL OR context_id = :context) AND (:state IS NULL OR state = :state) AND (:since IS NULL OR updated_at >= :since)`;
    const values = {
      sender: filter.sender ?? null,
      recipient: filter.recipient ?? null,
      either: filter.either ?? null,
      context: filter.contextId ?? null,
      state: filter.state ?? null,
      since: filter.since ?? null,
    };
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE ${where} AND (:before IS NULL OR updated_seq < :before) ORDER BY updated_seq DESC LIMIT :limit`)
      .all({ ...values, before: filter.beforeSeq ?? null, limit: filter.limit + 1 }) as unknown as TaskRow[];
    const { total } = this.db.prepare(`SELECT count(*) AS total FROM tasks WHERE ${where}`).get(values) as { total: number };
    const tasks: Task[] = [];
    let bytes = 0;
    for (const row of rows.slice(0, filter.limit)) {
      bytes += this.#textSize(row.id);
      if (tasks.length && bytes > (filter.maxBytes ?? Infinity)) break;
      tasks.push(this.#task(row));
    }
    return { tasks, total, more: tasks.length < rows.length };
  }

  events(taskId: string, after: number): TaskEvent[] {
    const rows = this.db
      .prepare(
        `SELECT e.seq, e.task_id, e.kind, e.state, e.message, e.at, t.context_id FROM events e JOIN tasks t ON t.id = e.task_id
          WHERE e.task_id = ? AND e.seq > ? ORDER BY e.seq`,
      )
      .all(taskId, after) as unknown as { seq: number; task_id: string; kind: 'status' | 'result'; state: State | null; message: number | null; at: string; context_id: string }[];
    return rows.map((row) => ({
      seq: row.seq,
      taskId: row.task_id,
      contextId: row.context_id,
      kind: row.kind,
      state: row.state,
      message: row.message === null ? null : toMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(row.message) as unknown as MessageRow),
      at: row.at,
    }));
  }

  lastSeq(taskId: string): number {
    return (this.db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM events WHERE task_id = ?').get(taskId) as { seq: number }).seq;
  }

  blob(version: string): Uint8Array {
    return (this.db.prepare('SELECT data FROM blobs WHERE sha256 = ?').get(version) as { data: Uint8Array }).data;
  }

  async until(taskId: string, ready: (task: Task) => boolean, options: { ms: number; signal?: AbortSignal }): Promise<Task> {
    const before = this.task(taskId);
    await this.#wait((task) => task.id === taskId && ready(task), () => ready(this.task(taskId)), options);
    return this.#closed ? before : this.task(taskId);
  }

  sizeOf(taskId: string): number {
    return this.#textSize(taskId);
  }

  async untilSomethingFor(who: string, options: { ms: number; signal?: AbortSignal }): Promise<void> {
    await this.#wait(
      (task) => task.recipient === who || task.sender === who,
      () => this.waiting(who, 1).length > 0 || this.answers(who, 1).length > 0 || this.changedWhileWorking(who).length > 0,
      options,
    );
  }

  #wait(hears: (task: Task) => boolean, already: () => boolean, options: { ms: number; signal?: AbortSignal }): Promise<void> {
    if (already() || options.ms <= 0 || options.signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#bell.off('task', heard);
        this.#bell.off('close', done);
        options.signal?.removeEventListener('abort', done);
        resolve();
      };
      const heard = (task: Task) => {
        if (hears(task) && already()) done();
      };
      const timer = setTimeout(done, options.ms);
      this.#bell.on('task', heard);
      this.#bell.once('close', done);
      options.signal?.addEventListener('abort', done, { once: true });
    });
  }

  share(name: string, path: string, open?: string[]): Share {
    if (!NAME.test(name)) throw new Refusal('invalid', `"${name}" can't be a share's name. Use lowercase letters, digits and dashes.`);
    const folder = new Folder(path);
    transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM shares WHERE name = ?').get(name)) throw new Refusal('conflict', `"${name}" is already shared.`);
      for (const who of open ?? []) this.participant(who);
      this.db.prepare('INSERT INTO shares (name, path, open_to, created_at) VALUES (?, ?, ?, ?)').run(name, folder.where, open ? JSON.stringify(open) : null, this.now());
      this.#note('owner', null, 'shared_folder', null, { share: name, with: open ?? 'everyone here' });
    });
    return { name, where: folder.where, openTo: open ?? null };
  }

  unshare(name: string): boolean {
    return transaction(this.db, () => {
      const done = Number(this.db.prepare('DELETE FROM shares WHERE name = ?').run(name).changes) > 0;
      if (done) this.#note('owner', null, 'unshared_folder', null, { share: name });
      return done;
    });
  }

  shares(who?: string): Share[] {
    const rows = this.db.prepare('SELECT name, path, open_to FROM shares ORDER BY name').all() as { name: string; path: string; open_to: string | null }[];
    return rows.map((s) => ({ name: s.name, where: s.path, openTo: s.open_to ? (JSON.parse(s.open_to) as string[]) : null })).filter((s) => !who || !s.openTo || s.openTo.includes(who));
  }

  place(name: string, who?: string): Place {
    const found = this.shares(who).find((s) => s.name === name);
    if (!found) throw new Refusal('not_found', `Nothing here is shared with you as "${name}".`);
    try {
      return new Folder(found.where);
    } catch {
      throw new Refusal('not_found', `The folder shared as "${name}" isn't there right now.`);
    }
  }

  file(taskId: string, fileId: string, who: string): { name: string; mediaType: string; version: string; data: Uint8Array; current: 'same' | 'changed' | 'gone' | 'kept_here' } {
    const task = this.taskFor(taskId, who);
    const part = task.messages.flatMap((m) => m.parts).find((p) => p.type === 'file' && p.id === fileId);
    if (!part || part.type !== 'file') throw new Refusal('not_found', `There is no file ${fileId} on that one.`);
    const { data } = this.db.prepare('SELECT data FROM blobs WHERE sha256 = ?').get(part.version) as { data: Uint8Array };
    return { name: part.name, mediaType: part.mediaType, version: part.version, data, current: this.#standing(part) };
  }

  #standing(part: Extract<Part, { type: 'file' }>): 'same' | 'changed' | 'gone' | 'kept_here' {
    if (!part.from) return 'kept_here';
    let now: string | null = null;
    try {
      now = this.place(part.from.share).version(part.from.path);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
    }
    return now === null ? 'gone' : now === part.version ? 'same' : 'changed';
  }

  recordOf(taskId: string, who: string): RecordEntry[] {
    this.taskFor(taskId, who);
    return readRecord(this.db, { taskId, limit: 500 });
  }

  clear(olderThanMs: number): { messages: number; files: number } {
    const before = this.#later(-olderThanMs);
    const done = { messages: 0, files: 0 };
    for (;;) {
      const some = transaction(this.db, () => {
        const old = this.db.prepare(`SELECT id FROM tasks WHERE state NOT IN ${OPEN} AND updated_at < ? LIMIT 200`).all(before) as { id: string }[];
        for (const { id } of old) {
          for (const table of ['webhooks', 'events', 'messages']) this.db.prepare(`DELETE FROM ${table} WHERE task_id = ?`).run(id);
          this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
        }
        return old.length;
      });
      done.messages += some;
      if (!some) break;
    }
    transaction(this.db, () => {
      const files = this.db
        .prepare(
          `DELETE FROM blobs WHERE sha256 NOT IN (
             SELECT json_extract(part.value, '$.version') FROM messages, json_each(messages.body) AS part WHERE json_extract(part.value, '$.type') = 'file')`,
        )
        .run();
      done.files = Number(files.changes);
      this.db.prepare('DELETE FROM webhooks WHERE credential IN (SELECT id FROM credentials WHERE expires_at IS NOT NULL AND expires_at < ?)').run(before);
      this.db.prepare('DELETE FROM credentials WHERE expires_at IS NOT NULL AND expires_at < ?').run(before);
      this.db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(before);
      if (done.messages) this.#note('owner', null, 'cleared', null, { ...done, before });
    });
    return done;
  }

  backup(path: string): void {
    writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
    this.db.prepare('VACUUM INTO ?').run(path);
  }

  setting(key: string): string | null {
    return (this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }

  record(filter: { before?: number; limit?: number } = {}): RecordEntry[] {
    return readRecord(this.db, filter);
  }

  verify(): Verdict {
    return verifyRecord(this.db);
  }

  #note(actor: string, onBehalfOf: string | null, act: string, taskId: string | null, detail: object): void {
    if (!RESERVED.includes(actor) && !ALWAYS_NOTED.includes(act)) {
      const { n } = this.db.prepare('SELECT count(*) AS n FROM record WHERE actor = ? AND at > ?').get(actor, this.#later(-60 * 60 * 1000)) as { n: number };
      if (n >= MAX_ACTS_PER_HOUR) throw new Refusal('too_many', `${actor} has done ${n} things here in the last hour. Wait a while.`);
    }
    writeRecord(this.db, { at: this.now(), actor, onBehalfOf, act, taskId, detail: detail as Record<string, unknown> });
  }

  #row(taskId: string): TaskRow | undefined {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined;
  }

  #mine(taskId: string, recipient: string): TaskRow {
    const row = this.#row(taskId);
    if (!row || row.recipient !== recipient) throw new Refusal('not_found', `There is no task ${taskId} for ${recipient}.`);
    return row;
  }

  #textSize(taskId: string): number {
    return (this.db.prepare('SELECT coalesce(sum(length(body)), 0) AS n FROM messages WHERE task_id = ?').get(taskId) as { n: number }).n;
  }

  #task(row: TaskRow, brief = false): Task {
    const messages = this.db
      .prepare(`SELECT * FROM messages WHERE task_id = :id ${brief ? 'AND id IN ((SELECT min(id) FROM messages WHERE task_id = :id), (SELECT max(id) FROM messages WHERE task_id = :id))' : ''} ORDER BY id`)
      .all({ id: row.id }) as unknown as MessageRow[];
    return {
      id: row.id,
      contextId: row.context_id,
      sender: row.sender,
      recipient: row.recipient,
      onBehalfOf: row.on_behalf_of,
      kind: row.kind,
      state: row.state,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedSeq: row.updated_seq,
      readTo: row.read_to,
      takenUntil: row.taken_until,
      seenBySender: row.seen_by_sender === 1,
      messages: messages.map(toMessage),
    };
  }

  #lastMessage(taskId: string): number {
    return (this.db.prepare('SELECT max(id) AS id FROM messages WHERE task_id = ?').get(taskId) as { id: number }).id;
  }

  #event(taskId: string, kind: 'status' | 'result', state: State | null, message: number | null): number {
    const done = this.db.prepare('INSERT INTO events (task_id, kind, state, message, at) VALUES (?, ?, ?, ?, ?)').run(taskId, kind, state, message, this.now());
    return Number(done.lastInsertRowid);
  }

  #move(taskId: string, state: State, message: number | null): void {
    const seq = this.#event(taskId, 'status', state, message);
    this.db.prepare('UPDATE tasks SET state = ?, updated_at = ?, updated_seq = ? WHERE id = ?').run(state, this.now(), seq, taskId);
  }

  #touch(taskId: string): void {
    this.#move(taskId, this.#row(taskId)!.state, null);
  }

  #ring(task: Task, arrival: boolean): void {
    this.#bell.emit('task', task);
    if (arrival) this.#bell.emit('arrival', task);
  }

  #write(taskId: string, messageId: string, author: string, slot: Message['slot'], title: string, parts: PartIn[], { fingerprint = '', answer = false, free = false } = {}): Wrote {
    if (!parts.length) throw new Refusal('invalid', 'A message needs something in it.');
    if (parts.length > MAX_PARTS) throw new Refusal('too_many', `A message can have up to ${MAX_PARTS} parts.`);
    if (parts.filter((part) => ['file', 'shared', 'forward'].includes(part.type)).length > MAX_FILES) throw new Refusal('too_many', `A message can carry up to ${MAX_FILES} files.`);
    const space = { added: 0 };
    const kept = parts.map((part) => this.#keep(part, author, space));
    const body = JSON.stringify(kept);
    const before = this.db.prepare('SELECT count(*) AS n, coalesce(sum(length(body)), 0) AS text FROM messages WHERE task_id = ?').get(taskId) as { n: number; text: number };
    if (!answer && (before.n >= MAX_MESSAGES_PER_TASK || before.text + body.length > MAX_TASK_TEXT)) throw new Refusal('too_many', 'That message has grown too long. Start a new one in the same conversation.');
    const files = kept.filter((part) => part.type === 'file');
    const carried = (this.db
      .prepare(`SELECT coalesce(sum(json_extract(part.value, '$.size')), 0) AS n FROM messages, json_each(messages.body) AS part WHERE task_id = ? AND author = ? AND json_extract(part.value, '$.type') = 'file'`)
      .get(taskId, author) as { n: number }).n;
    if (files.length && carried + files.reduce((sum, file) => sum + file.size, 0) > MAX_TASK_FILES) throw new Refusal('too_large', 'Your files on that message come to more than 50 MB. Start a new one in the same conversation.');
    const stored = body.length + space.added;
    const used = (this.db.prepare('SELECT coalesce(sum(stored), 0) AS n FROM messages WHERE author = ?').get(author) as { n: number }).n;
    if (!free && used + stored > this.#storage) throw new Refusal('too_large', `${author} has used all its space here, ${Math.round(this.#storage / 1024 / 1024)} MB. An owner can clear old mail or allow more.`);
    const salt = randomBytes(16).toString('hex');
    this.db
      .prepare('INSERT INTO messages (task_id, message_id, author, slot, title, body, salt, fingerprint, stored, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(taskId, messageId, author, slot, title, body, salt, fingerprint, stored, this.now());
    return { seals: [sealOf({ salt, author, body })], ...(files.length ? { files: files.map((file) => `${file.name}@${file.version.slice(0, 12)}`) } : {}) };
  }

  #keep(part: PartIn, author: string, space: { added: number }): Part {
    switch (part.type) {
      case 'text':
        if (part.text.length > MAX_TEXT) throw new Refusal('too_large', `Text can be up to ${MAX_TEXT.toLocaleString('en-US')} characters. Attach a file for more.`);
        return part;
      case 'data':
        if (JSON.stringify(part.data ?? null).length > MAX_TEXT) throw new Refusal('too_large', 'That data is too large. Attach it as a file.');
        return part;
      case 'link':
        if (!isWebAddress(part.url) || part.url.length > 4000) throw new Refusal('invalid', 'A link has to be a web address.');
        return { type: 'link', url: new URL(part.url).href, name: shortLine(part.name ?? '', 300), mediaType: part.mediaType ? cleanMediaType(part.mediaType) : '' };
      case 'shared': {
        const file = this.place(part.share, author).read(part.path);
        return this.#store(file.name, file.mediaType, file.data, space, { share: part.share, path: part.path });
      }
      case 'forward': {
        const file = this.taskFor(part.taskId, author).messages.flatMap((m) => m.parts).find((p) => p.type === 'file' && p.id === part.fileId);
        if (!file || file.type !== 'file') throw new Refusal('not_found', `There is no file ${part.fileId} on that one.`);
        const { from: _from, ...rest } = file;
        return { ...rest, id: randomUUID().slice(0, 8) };
      }
      case 'file':
        return this.#store(part.name, part.mediaType || mediaTypeOf(part.name), part.data, space);
    }
  }

  #store(name: string, mediaType: string, data: Uint8Array, space: { added: number }, from?: { share: string; path: string }): Part {
    const safe = shortLine(name, 200).replace(/[/\\]/g, '_') || 'file';
    if (data.byteLength > MAX_FILE_BYTES) throw new Refusal('too_large', `${safe} is larger than 10 MB.`);
    const version = sha256(data);
    const fresh = this.db.prepare('INSERT OR IGNORE INTO blobs (sha256, size, data) VALUES (?, ?, ?)').run(version, data.byteLength, data);
    if (Number(fresh.changes)) space.added += data.byteLength;
    return { type: 'file', id: randomUUID().slice(0, 8), name: safe, mediaType: cleanMediaType(mediaType), size: data.byteLength, version, ...(from ? { from } : {}) };
  }
}

function cleanMediaType(given: string): string {
  const plain = given.split(';')[0]!.trim();
  return MEDIA_TYPE.test(plain) ? plain.toLowerCase() : 'application/octet-stream';
}

interface Wrote {
  seals: string[];
  files?: string[];
}

function checkDepth(parts: PartIn[]): void {
  for (const part of parts) {
    if (part.type !== 'data') continue;
    let level: unknown[] = [part.data];
    for (let depth = 0; level.length; depth++) {
      if (depth > MAX_DEPTH) throw new Refusal('invalid', `Data can be nested up to ${MAX_DEPTH} levels deep.`);
      level = level.flatMap((value) => (value && typeof value === 'object' ? Object.values(value) : []));
    }
  }
}

function fingerprintOf(parts: PartIn[], kind: string, contextId: string | undefined): string {
  const plain = parts.map((part) => (part.type === 'file' ? { ...part, data: sha256(part.data) } : part));
  return createHash('sha256').update(JSON.stringify([kind, contextId ?? null, plain])).digest('hex');
}

function toParticipant(row: ParticipantRow): Participant {
  return {
    name: row.name,
    kind: row.kind,
    title: row.title,
    about: row.about,
    actsFor: row.acts_for,
    isOwner: row.is_owner === 1,
    mayWrite: row.may_write ? (JSON.parse(row.may_write) as string[]) : null,
    notify: row.notify,
    createdAt: row.created_at,
  };
}

function toMessage(row: MessageRow): Message {
  return { id: row.id, messageId: row.message_id, author: row.author, slot: row.slot, title: row.title, parts: JSON.parse(row.body) as Part[], at: row.at };
}

export const textOf = (message: Message): string =>
  message.parts.map((part) => (part.type === 'text' ? part.text : part.type === 'link' ? part.url : '')).filter(Boolean).join('\n\n');
