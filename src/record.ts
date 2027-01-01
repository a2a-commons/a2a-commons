import { createHash } from 'node:crypto';
import { type Db, snapshot } from './db.ts';

export interface RecordEntry {
  seq: number;
  at: string;
  actor: string;
  onBehalfOf: string | null;
  act: string;
  taskId: string | null;
  detail: Record<string, unknown>;
  previous: string;
  hash: string;
}

interface Row {
  seq: number;
  at: string;
  actor: string;
  on_behalf_of: string | null;
  act: string;
  task_id: string | null;
  detail: string;
  previous: string;
  hash: string;
}

const START = '0'.repeat(64);

function hashOf(row: Omit<Row, 'hash'>): string {
  const line = JSON.stringify([row.seq, row.at, row.actor, row.on_behalf_of, row.act, row.task_id, row.detail, row.previous]);
  return createHash('sha256').update(line).digest('hex');
}

export function writeRecord(
  db: Db,
  entry: { at: string; actor: string; onBehalfOf?: string | null; act: string; taskId?: string | null; detail?: Record<string, unknown> },
): void {
  const last = db.prepare('SELECT seq, hash FROM record ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string } | undefined;
  const row: Omit<Row, 'hash'> = {
    seq: (last?.seq ?? 0) + 1,
    at: entry.at,
    actor: entry.actor,
    on_behalf_of: entry.onBehalfOf ?? null,
    act: entry.act,
    task_id: entry.taskId ?? null,
    detail: JSON.stringify(entry.detail ?? {}),
    previous: last?.hash ?? START,
  };
  db.prepare(
    'INSERT INTO record (seq, at, actor, on_behalf_of, act, task_id, detail, previous, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(row.seq, row.at, row.actor, row.on_behalf_of, row.act, row.task_id, row.detail, row.previous, hashOf(row));
}

function toEntry(row: Row): RecordEntry {
  return {
    seq: row.seq,
    at: row.at,
    actor: row.actor,
    onBehalfOf: row.on_behalf_of,
    act: row.act,
    taskId: row.task_id,
    detail: JSON.parse(row.detail) as Record<string, unknown>,
    previous: row.previous,
    hash: row.hash,
  };
}

export function readRecord(db: Db, filter: { taskId?: string; before?: number; limit?: number } = {}): RecordEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM record
        WHERE (:task IS NULL OR task_id = :task) AND (:before IS NULL OR seq < :before)
        ORDER BY seq DESC LIMIT :limit`,
    )
    .all({ task: filter.taskId ?? null, before: filter.before ?? null, limit: filter.limit ?? 100 }) as unknown as Row[];
  return rows.map(toEntry).reverse();
}

export const counted = (n: number, word: string): string => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

export type Verdict = { whole: true; lines: number; messages: number; head: string } | { whole: false; brokenAt: number; why: string };

export const sealOf = (message: { salt: string; author: string; body: string }): string =>
  createHash('sha256').update(JSON.stringify([message.salt, message.author, message.body])).digest('hex');

export const verifyRecord = (db: Db): Verdict => snapshot(db, () => verifyNow(db));

type StoredMessage = { id: number; task_id: string; salt: string; author: string; body: string };

const PAGE = 200;

function* inPages<T extends Record<K, number>, K extends string>(db: Db, sql: string, key: K): Generator<T> {
  const page = db.prepare(sql);
  for (let after = Number.MIN_SAFE_INTEGER; ; ) {
    const rows = page.all(after, PAGE) as unknown as T[];
    yield* rows;
    if (rows.length < PAGE) return;
    after = rows[rows.length - 1]![key];
  }
}

function verifyNow(db: Db): Verdict {
  let previous = START;
  let seq = 0;
  const seals = new Map<string, number>();
  for (const line of inPages<Row, 'seq'>(db, 'SELECT * FROM record WHERE seq > ? ORDER BY seq LIMIT ?', 'seq')) {
    seq += 1;
    if (line.seq !== seq) return { whole: false, brokenAt: seq, why: `line ${seq} is missing` };
    if (line.previous !== previous) return { whole: false, brokenAt: seq, why: `line ${seq} does not follow the line before it` };
    if (hashOf(line) !== line.hash) return { whole: false, brokenAt: seq, why: `line ${seq} was changed` };
    previous = line.hash;
    const { seals: sealed } = JSON.parse(line.detail) as { seals?: string[] };
    for (const seal of sealed ?? []) seals.set(`${line.task_id}/${seal}`, seq);
  }
  let messages = 0;
  for (const message of inPages<StoredMessage, 'id'>(db, 'SELECT id, task_id, salt, author, body FROM messages WHERE id > ? ORDER BY id LIMIT ?', 'id')) {
    if (!seals.has(`${message.task_id}/${sealOf(message)}`)) return { whole: false, brokenAt: seq, why: `what a message on task ${message.task_id} says was changed` };
    messages += 1;
  }
  return { whole: true, lines: seq, messages, head: previous };
}
