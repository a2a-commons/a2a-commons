import { randomUUID } from 'node:crypto';
import { lookup as resolveName } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { StreamResponse, TaskPushNotificationConfig } from '@a2a-js/sdk';
import { type Commons, type Task, type TaskEvent } from './commons.ts';
import { Refusal } from './errors.ts';

const inside = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.168.0.0', 16], ['192.0.2.0', 24], ['192.88.99.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['168.63.129.16', 32], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) inside.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) inside.addSubnet(net, bits, 'ipv6');

export function isPrivate(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return inside.check(mapped[1]!, 'ipv4');
  return inside.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

const publicOnly: LookupFunction = (hostname, options, callback) => {
  resolveName(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    const refused = addresses.find((a) => isPrivate(a.address));
    if (refused || !addresses[0]) return callback(Object.assign(new Error(`${hostname} is on a private network`), { code: 'EPRIVATE' }), '', 0);
    if (options.all) return (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

export async function post(url: string, body: string, headers: Record<string, string>, options: { allowPrivate: boolean; timeoutMs?: number }): Promise<number> {
  const target = new URL(url);
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (!options.allowPrivate && isIP(host) && isPrivate(host)) return Promise.reject(new Error(`${host} is on a private network`));
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = send(
      target,
      {
        method: 'POST',
        agent: false,
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
        ...(options.allowPrivate ? {} : { lookup: publicOnly }),
      },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode ?? 0));
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

const RETRY_MS = [1_000, 5_000, 30_000, 120_000, 600_000];
const MAX_CONFIG = 4096;
const MAX_PER_TASK = 10;

interface Row {
  id: string;
  task_id: string;
  config: string;
  sent_seq: number;
}

export interface WebhookOptions {
  allowPrivate: boolean;
  render: (event: TaskEvent, task: Task) => StreamResponse;
  retryMs?: readonly number[];
  log?: (line: string) => void;
}

export class Webhooks {
  readonly #commons: Commons;
  readonly #options: WebhookOptions;
  readonly #busy = new Set<string>();
  readonly #later = new Map<string, NodeJS.Timeout>();
  readonly #sweep: NodeJS.Timeout;
  readonly #stop: () => void;
  #stopped = false;

  constructor(commons: Commons, options: WebhookOptions) {
    this.#commons = commons;
    this.#options = options;
    this.#stop = commons.on('task', (task) => this.#deliver(task.id));
    this.#sweep = setInterval(() => this.#safely(() => this.resume()), 60_000);
    this.#sweep.unref();
  }

  resume(): void {
    const rows = this.#commons.db.prepare('SELECT DISTINCT task_id FROM webhooks WHERE gave_up_at IS NULL').all() as { task_id: string }[];
    for (const row of rows) this.#deliver(row.task_id);
  }

  stop(): void {
    this.#stopped = true;
    this.#stop();
    clearInterval(this.#sweep);
    for (const timer of this.#later.values()) clearTimeout(timer);
  }

  #safely(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.#options.log?.(`webhooks: ${(error as Error).message}`);
    }
  }

  check(given: TaskPushNotificationConfig, taskId: string | null): void {
    let url: URL;
    try {
      url = new URL(given.url);
    } catch {
      throw new Refusal('invalid', 'The webhook needs a full web address.');
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Refusal('invalid', 'The webhook has to be a web address.');
    if (!this.#options.allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || (isIP(host) && isPrivate(host)))) {
      throw new Refusal('invalid', 'The webhook is on a private network, which this commons does not call.');
    }
    if (JSON.stringify(TaskPushNotificationConfig.toJSON(given)).length > MAX_CONFIG) throw new Refusal('too_large', 'The webhook, with its token, can be up to 4,096 characters.');
    if (!taskId) return;
    const { count } = this.#commons.db.prepare('SELECT count(*) AS count FROM webhooks WHERE task_id = ? AND id != ?').get(taskId, given.id) as { count: number };
    if (count >= MAX_PER_TASK) throw new Refusal('too_many', `A task can have up to ${MAX_PER_TASK} webhooks.`);
  }

  add(taskId: string, owner: { name: string; credentialId: string | null }, given: TaskPushNotificationConfig): TaskPushNotificationConfig {
    const wire = (config: TaskPushNotificationConfig): string => JSON.stringify(TaskPushNotificationConfig.toJSON(config));
    const filled = (id: string): TaskPushNotificationConfig => ({ ...given, id, taskId, tenant: '' });
    const working = this.#commons.db.prepare('SELECT config FROM webhooks WHERE task_id = ? AND credential IS ? AND gave_up_at IS NULL').all(taskId, owner.credentialId) as { config: string }[];
    const same = working.map((row) => TaskPushNotificationConfig.fromJSON(JSON.parse(row.config))).find((found) => wire(found) === wire(filled(given.id || found.id)));
    if (same) return same;
    this.check(given, taskId);
    const id = given.id || randomUUID();
    const config = filled(id);
    this.#commons.db
      .prepare('INSERT OR REPLACE INTO webhooks (id, task_id, owner, credential, config, sent_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, taskId, owner.name, owner.credentialId, wire(config), this.#commons.lastSeq(taskId), this.#commons.now());
    return config;
  }

  list(taskId: string): TaskPushNotificationConfig[] {
    const rows = this.#commons.db.prepare('SELECT config FROM webhooks WHERE task_id = ? ORDER BY created_at, id').all(taskId) as { config: string }[];
    return rows.map((row) => TaskPushNotificationConfig.fromJSON(JSON.parse(row.config)));
  }

  remove(taskId: string, id: string): void {
    this.#commons.db.prepare('DELETE FROM webhooks WHERE task_id = ? AND id = ?').run(taskId, id);
  }

  #deliver(taskId: string): void {
    const rows = this.#commons.db.prepare('SELECT id, task_id, config, sent_seq FROM webhooks WHERE task_id = ? AND gave_up_at IS NULL').all(taskId) as unknown as Row[];
    for (const row of rows) void this.#drain(row.task_id, row.id, 0);
  }

  async #drain(taskId: string, id: string, attempt: number): Promise<void> {
    const key = `${taskId}/${id}`;
    if (this.#busy.has(key) || this.#later.has(key) || this.#stopped) return;
    this.#busy.add(key);
    let again: number | null = null;
    try {
      for (;;) {
        const row = this.#commons.db.prepare('SELECT id, task_id, config, sent_seq FROM webhooks WHERE task_id = ? AND id = ? AND gave_up_at IS NULL').get(taskId, id) as unknown as Row | undefined;
        if (!row) return;
        const event = this.#commons.events(taskId, row.sent_seq)[0];
        if (!event) return;
        const config = TaskPushNotificationConfig.fromJSON(JSON.parse(row.config));
        const body = JSON.stringify(StreamResponse.toJSON(this.#options.render(event, this.#commons.task(taskId))));
        const headers: Record<string, string> = { 'content-type': 'application/a2a+json', 'a2a-version': '1.0' };
        if (config.token) headers['x-a2a-notification-token'] = config.token;
        if (config.authentication?.scheme) headers['authorization'] = `${config.authentication.scheme} ${config.authentication.credentials}`;
        let status = 0;
        try {
          status = await post(config.url, body, headers, { allowPrivate: this.#options.allowPrivate });
        } catch {
          status = 0;
        }
        if (this.#stopped) return;
        if (status < 200 || status > 299) {
          const delays = this.#options.retryMs ?? RETRY_MS;
          if (attempt < delays.length) {
            again = delays[attempt]!;
          } else {
            this.#commons.db.prepare('UPDATE webhooks SET gave_up_at = ? WHERE task_id = ? AND id = ?').run(this.#commons.now(), taskId, id);
            this.#options.log?.(`gave up on the webhook ${id} of task ${taskId} after ${delays.length + 1} tries`);
          }
          return;
        }
        attempt = 0;
        this.#commons.db.prepare('UPDATE webhooks SET sent_seq = ? WHERE task_id = ? AND id = ?').run(event.seq, taskId, id);
      }
    } catch (error) {
      again = 5_000;
      attempt -= 1;
      this.#options.log?.(`webhooks: ${(error as Error).message}. Trying again.`);
    } finally {
      this.#busy.delete(key);
      if (again !== null && !this.#stopped) {
        const timer = setTimeout(() => {
          this.#later.delete(key);
          void this.#drain(taskId, id, attempt + 1);
        }, again);
        timer.unref();
        this.#later.set(key, timer);
      }
    }
  }
}
