import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { AgentCard, type Message, type Part, Role, type SendMessageRequest } from '@a2a-js/sdk';
import { type Client, ClientFactory, ClientFactoryOptions, JsonRpcTransportFactory, RestTransportFactory } from '@a2a-js/sdk/client';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Commons } from '../src/commons.ts';
import { APPROVAL } from '../src/names.ts';
import { type Running, serve, type ServeOptions } from '../src/server.ts';

export function folder(t: TestContext, files: Record<string, string> = {}): string {
  const path = mkdtempSync(join(tmpdir(), 'a2a-commons-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
  return path;
}

export function people(commons: Commons): Commons {
  commons.addParticipant({ name: 'kim', kind: 'person', title: 'Kim', owner: true });
  commons.addParticipant({ name: 'writer', kind: 'agent', title: 'Writer', actsFor: 'kim' });
  commons.addParticipant({ name: 'checker', kind: 'agent', title: 'Checker', actsFor: 'kim' });
  return commons;
}

export function inMemory(t: TestContext, now?: () => Date): Commons {
  const commons = new Commons({ path: ':memory:', ...(now ? { now } : {}) });
  t.after(() => commons.close());
  return people(commons);
}

export interface Rig {
  commons: Commons;
  running: Running;
  url: string;
  key(name: string): string;
  a2a(from: string, to: string, options?: { rest?: boolean; version?: '0.3' }): Promise<Client>;
  mcp(name: string): Promise<(tool: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean; content: { type: string }[] }>>;
  web(name: string): Browser;
}

export async function rig(t: TestContext, options: Partial<ServeOptions> = {}): Promise<Rig> {
  const commons = options.commons ?? people(new Commons({ path: ':memory:' }));
  const running = await serve({ port: 0, blockingMs: 300, allowPrivateWebhooks: true, webhookRetryMs: [20, 20, 20], ...options, commons });
  t.after(async () => {
    await running.close();
    commons.close();
  });
  const url = `http://localhost:${running.port}`;
  const key = (name: string): string => commons.issue(name, 'key').secret;
  return {
    commons, running, url, key,
    a2a: async (from, to, how = {}) => {
      const secret = key(from);
      const signed: typeof fetch = (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('authorization', `Bearer ${secret}`);
        return fetch(input, { ...init, headers });
      };
      const transports = [new JsonRpcTransportFactory({ fetchImpl: signed, legacyCompat: { enabled: true } }), new RestTransportFactory({ fetchImpl: signed })];
      const factory = new ClientFactory(
        ClientFactoryOptions.createFrom({ transports }, { transports, preferredTransports: how.rest ? ['HTTP+JSON'] : ['JSONRPC'] }),
      );
      const card = AgentCard.fromJSON(await (await fetch(`${url}/a/${to}/.well-known/agent-card.json`, { headers: { 'a2a-version': '1.0' } })).json());
      if (how.version) card.supportedInterfaces = card.supportedInterfaces.filter((i) => i.protocolVersion === how.version);
      return factory.createFromAgentCard(card);
    },
    mcp: async (name) => {
      const client = new McpClient({ name: 'test', version: '1' });
      const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key(name)}` } } });
      await client.connect(transport as Parameters<typeof client.connect>[0]);
      t.after(() => client.close());
      return async (tool, args = {}) => {
        const result = await client.callTool({ name: tool, arguments: args });
        const content = result.content as { type: string; text?: string }[];
        return { text: content.map((c) => c.text ?? '').join('\n'), isError: result.isError === true, content };
      };
    },
    web: (name) => {
      const session = commons.spendSignIn(commons.issue(name, 'sign_in').secret)!;
      return new Browser(url, `a2a_commons=${session.secret}`);
    },
  };
}

export class Browser {
  readonly url: string;
  cookie: string;
  constructor(url: string, cookie = '') {
    this.url = url;
    this.cookie = cookie;
  }
  async get(path: string): Promise<{ status: number; body: string; headers: Headers }> {
    const res = await fetch(`${this.url}${path}`, { headers: { cookie: this.cookie }, redirect: 'manual' });
    return { status: res.status, body: await res.text(), headers: res.headers };
  }
  async post(path: string, fields: Record<string, string>, origin: string | null = this.url): Promise<{ status: number; body: string; headers: Headers }> {
    const res = await fetch(`${this.url}${path}`, {
      method: 'POST',
      headers: { cookie: this.cookie, ...(origin ? { origin } : {}) },
      body: new URLSearchParams(fields),
      redirect: 'manual',
    });
    return { status: res.status, body: await res.text(), headers: res.headers };
  }
}

export const textPart = (value: string): Part => ({ content: { $case: 'text', value }, metadata: undefined, filename: '', mediaType: '' });
export const filePart = (name: string, value: string, mediaType = 'text/markdown'): Part => ({ content: { $case: 'raw', value: Buffer.from(value) }, metadata: undefined, filename: name, mediaType });

export function sending(parts: Part[], more: Partial<Message> = {}, now = true): SendMessageRequest {
  return {
    tenant: '',
    metadata: undefined,
    message: { messageId: randomUUID(), contextId: '', taskId: '', role: Role.ROLE_USER, parts, metadata: undefined, extensions: [], referenceTaskIds: [], ...more },
    configuration: { acceptedOutputModes: [], returnImmediately: now, taskPushNotificationConfig: undefined },
  };
}

export const asking = { metadata: { [APPROVAL]: {} } };
