import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync as Database } from 'node:sqlite';

function loadSqlite(): typeof import('node:sqlite') {
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).includes('SQLite is an experimental feature')) return;
    (original as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return process.getBuiltinModule('node:sqlite');
  } finally {
    process.emitWarning = original;
  }
}

const { DatabaseSync } = loadSqlite();

export type Db = Database;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE participants (
    name        TEXT PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('agent', 'person')),
    title       TEXT NOT NULL,
    about       TEXT NOT NULL DEFAULT '',
    acts_for    TEXT REFERENCES participants(name),
    is_owner    INTEGER NOT NULL DEFAULT 0,
    may_write   TEXT,
    notify      TEXT,
    created_at  TEXT NOT NULL,
    removed_at  TEXT
  );

  CREATE TABLE credentials (
    id           TEXT PRIMARY KEY,
    hash         TEXT NOT NULL UNIQUE,
    kind         TEXT NOT NULL CHECK (kind IN ('key', 'sign_in', 'session', 'oauth_access', 'oauth_refresh')),
    participant  TEXT NOT NULL REFERENCES participants(name),
    client_id    TEXT,
    family       TEXT,
    label        TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL,
    expires_at   TEXT,
    last_used_at TEXT,
    revoked_at   TEXT
  );
  CREATE INDEX credentials_participant ON credentials(participant);
  CREATE INDEX credentials_family ON credentials(family);

  CREATE TABLE tasks (
    id            TEXT PRIMARY KEY,
    context_id    TEXT NOT NULL,
    sender        TEXT NOT NULL REFERENCES participants(name),
    recipient     TEXT NOT NULL REFERENCES participants(name),
    on_behalf_of  TEXT,
    kind          TEXT NOT NULL CHECK (kind IN ('message', 'approval')),
    state         TEXT NOT NULL,
    message_id    TEXT NOT NULL,
    fingerprint   TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    updated_seq   INTEGER NOT NULL,
    taken_until   TEXT,
    read_to       INTEGER,
    seen_by_sender INTEGER NOT NULL DEFAULT 1,
    UNIQUE (sender, recipient, message_id, fingerprint)
  );
  CREATE INDEX tasks_recipient ON tasks(recipient, state);
  CREATE INDEX tasks_sender ON tasks(sender, updated_seq);
  CREATE INDEX tasks_context ON tasks(context_id);

  CREATE TABLE messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     TEXT NOT NULL REFERENCES tasks(id),
    message_id  TEXT NOT NULL,
    author      TEXT NOT NULL REFERENCES participants(name),
    slot        TEXT NOT NULL CHECK (slot IN ('history', 'result', 'status')),
    title       TEXT NOT NULL DEFAULT '',
    body        TEXT NOT NULL,
    salt        TEXT NOT NULL,
    fingerprint TEXT NOT NULL DEFAULT '',
    stored      INTEGER NOT NULL,
    at          TEXT NOT NULL
  );
  CREATE INDEX messages_task ON messages(task_id);
  CREATE INDEX messages_stored ON messages(author, stored);

  CREATE TABLE events (
    seq      INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id  TEXT NOT NULL REFERENCES tasks(id),
    kind     TEXT NOT NULL CHECK (kind IN ('status', 'result')),
    state    TEXT,
    message  INTEGER REFERENCES messages(id),
    at       TEXT NOT NULL
  );
  CREATE INDEX events_task ON events(task_id, seq);

  CREATE TABLE blobs (
    sha256  TEXT PRIMARY KEY,
    size    INTEGER NOT NULL,
    data    BLOB NOT NULL
  );

  CREATE TABLE shares (
    name        TEXT PRIMARY KEY,
    path        TEXT NOT NULL,
    open_to     TEXT,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
  );

  CREATE TABLE webhooks (
    id          TEXT NOT NULL,
    task_id     TEXT NOT NULL REFERENCES tasks(id),
    owner       TEXT NOT NULL REFERENCES participants(name),
    credential  TEXT,
    config      TEXT NOT NULL,
    sent_seq    INTEGER NOT NULL DEFAULT 0,
    gave_up_at  TEXT,
    created_at  TEXT NOT NULL,
    PRIMARY KEY (task_id, id)
  );

  CREATE TABLE oauth_clients (
    client_id   TEXT PRIMARY KEY,
    info        TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE TABLE oauth_codes (
    hash            TEXT PRIMARY KEY,
    client_id       TEXT NOT NULL,
    participant     TEXT NOT NULL,
    code_challenge  TEXT NOT NULL,
    redirect_uri    TEXT NOT NULL,
    resource        TEXT,
    expires_at      TEXT NOT NULL,
    used_at         TEXT,
    family          TEXT
  );

  CREATE TABLE record (
    seq           INTEGER PRIMARY KEY,
    at            TEXT NOT NULL,
    actor         TEXT NOT NULL,
    on_behalf_of  TEXT,
    act           TEXT NOT NULL,
    task_id       TEXT,
    detail        TEXT NOT NULL,
    previous      TEXT NOT NULL,
    hash          TEXT NOT NULL UNIQUE
  );
  CREATE INDEX record_actor ON record(actor, at);
  CREATE INDEX record_task ON record(task_id, seq);
  CREATE TRIGGER record_is_never_changed BEFORE UPDATE ON record
    BEGIN SELECT RAISE(ABORT, 'the record is append-only'); END;
  CREATE TRIGGER record_is_never_deleted BEFORE DELETE ON record
    BEGIN SELECT RAISE(ABORT, 'the record is append-only'); END;
  `,
];

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version > MIGRATIONS.length) {
    db.close();
    throw new Error(`This database was made by a newer commons-for-a2a (schema ${version}). Update commons-for-a2a to open it.`);
  }
  for (let next = version; next < MIGRATIONS.length; next++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[next]!);
      db.exec(`PRAGMA user_version = ${next + 1}`);
    });
  }
  return db;
}

const open = new WeakSet<Db>();

export const transaction = <T>(db: Db, work: () => T): T => within(db, 'BEGIN IMMEDIATE', work);
export const snapshot = <T>(db: Db, work: () => T): T => within(db, 'BEGIN', work);

function within<T>(db: Db, begin: string, work: () => T): T {
  if (open.has(db)) return work();
  db.exec(begin);
  open.add(db);
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    open.delete(db);
  }
}
