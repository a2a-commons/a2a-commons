import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { agentCardHandler, jsonRpcHandler, restHandler } from '@a2a-js/sdk/server/express';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from 'express';
import { Address, Caller, type WireOptions } from './a2a.ts';
import type { Commons, Participant, Task } from './commons.ts';
import { Refusal } from './errors.ts';
import { mcpFor } from './mcp.ts';
import { notifyPeople } from './notify.ts';
import { SignIn } from './oauth.ts';
import { connectGate, connectPage, personFrom, webPages } from './web.ts';
import { Webhooks } from './webhooks.ts';

export interface ServeOptions {
  commons: Commons;
  port: number;
  host?: string;
  publicUrl?: string;
  blockingMs?: number;
  allowPrivateWebhooks?: boolean;
  proxies?: number;
  webhookRetryMs?: readonly number[];
  log?: (line: string) => void;
}

export interface Running {
  url: string;
  port: number;
  close(): Promise<void>;
}

class Tries {
  readonly #limit: number;
  readonly #counts = new Map<string, { count: number; until: number }>();
  constructor(limit: number) {
    this.#limit = limit;
  }
  #of(key: string): { count: number; until: number } {
    const now = Date.now();
    const found = this.#counts.get(key);
    if (found && found.until > now) return found;
    if (this.#counts.size > 10_000) for (const [k, v] of this.#counts) if (v.until <= now) this.#counts.delete(k);
    const fresh = { count: 0, until: now + 60_000 };
    this.#counts.set(key, fresh);
    return fresh;
  }
  spent(key: string): boolean {
    return this.#of(key).count >= this.#limit;
  }
  add(key: string, times = 1): void {
    this.#of(key).count += times;
  }
}

type Signed = Request & { commonsMe?: Participant; commonsKey?: string };

const MAX_REQUESTS_PER_MINUTE = 600;
const MAX_OPEN_REQUESTS = 50;
const MAX_BATCH = 20;

export async function serve(options: ServeOptions): Promise<Running> {
  const { commons } = options;
  const host = options.host ?? '127.0.0.1';
  const log = options.log ?? (() => {});
  const app = express();
  const http: Server = createServer({ requestTimeout: 300_000 }, app);
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, host, () => resolve());
  });
  const { port } = http.address() as AddressInfo;
  const publicUrl = (options.publicUrl ?? `http://localhost:${port}`).replace(/\/+$/, '');
  const home = new URL(publicUrl);
  const secure = home.protocol === 'https:';
  const wire: WireOptions = { publicUrl, blockingMs: options.blockingMs ?? 25_000, log };

  const addresses = new Map<string, Address>();
  const webhooks: Webhooks = new Webhooks(commons, {
    allowPrivate: options.allowPrivateWebhooks ?? false,
    render: (event, task) => addressOf(task.recipient).event(event, task),
    ...(options.webhookRetryMs ? { retryMs: options.webhookRetryMs } : {}),
    log,
  });
  const addressOf = (name: string): Address => {
    let found = addresses.get(name);
    if (!found) addresses.set(name, (found = new Address(commons, webhooks, name, wire)));
    return found;
  };
  const stopNotifying = notifyPeople(commons, { publicUrl, log });
  webhooks.resume();

  const failures = new Tries(20);
  const requests = new Tries(MAX_REQUESTS_PER_MINUTE);
  const openNow = new Map<string, number>();
  const hosts = new Set([home.host, `localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);

  app.disable('x-powered-by');
  app.set('trust proxy', options.proxies ?? 0);
  app.get('/healthz', (_req, res) => void res.json({ ok: true }));
  app.use((req, res, next) => {
    if (!hosts.has(req.headers.host ?? '')) {
      res.status(421).json({ error: `This commons answers at ${publicUrl}. Start it with --public-url to use another address.` });
      return;
    }
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'same-origin');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    if (secure) res.setHeader('strict-transport-security', 'max-age=31536000');
    next();
  });

  const signIn = (kinds: ('key' | 'oauth_access')[], challenge: string) => (req: Request, res: Response, next: NextFunction): void => {
    const from = req.ip ?? '';
    const given = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const found = commons.authenticate(given, kinds);
    if (!found) {
      const guessed = given !== undefined && !commons.everIssued(given);
      if (guessed && failures.spent(from)) return void res.status(429).setHeader('retry-after', '60').json({ error: 'Too many wrong keys. Wait a minute.' });
      if (guessed) {
        failures.add(from);
        log(`a key was refused from ${from}`);
      }
      return void res.status(401).setHeader('www-authenticate', challenge).json({ error: given ? 'That key is not valid here.' : 'A key is needed: send it as "Authorization: Bearer …".' });
    }
    const { name } = found.participant;
    if (requests.spent(name)) return void res.status(429).setHeader('retry-after', '60').json({ error: 'Too many requests. Slow down.' });
    const already = openNow.get(name) ?? 0;
    if (already >= MAX_OPEN_REQUESTS) return void res.status(429).setHeader('retry-after', '5').json({ error: `${MAX_OPEN_REQUESTS} of your requests are still open. Wait for one to end.` });
    requests.add(name);
    openNow.set(name, already + 1);
    res.once('close', () => {
      const left = (openNow.get(name) ?? 1) - 1;
      if (left > 0) openNow.set(name, left);
      else openNow.delete(name);
    });
    (req as Signed).commonsMe = found.participant;
    (req as Signed).commonsKey = found.credentialId;
    next();
  };
  const bearer = signIn(['key', 'oauth_access'], 'Bearer realm="commons-for-a2a"');
  const json = express.json({ limit: '20mb', type: ['application/json', 'application/a2a+json'] });

  const reachable = (still: boolean) => (req: Request, res: Response, next: NextFunction): void => {
    const name = String(req.params['name']);
    if (commons.everKnown(name) && (!still || commons.participants().some((p) => p.name === name))) return next();
    res.status(404).json({ error: 'Nobody here has that name.' });
  };
  const mayWrite = (req: Request, res: Response, next: NextFunction): void => {
    const me = (req as Signed).commonsMe!;
    if (me.mayWrite && !me.mayWrite.includes(String(req.params['name']))) return void res.status(403).json({ error: `${me.title} isn't allowed to write to that address.` });
    next();
  };
  const caller = async (req: Request): Promise<Caller> => {
    const gone = new AbortController();
    req.res?.on('close', () => gone.abort());
    return new Caller((req as Signed).commonsMe!.name, (req as Signed).commonsKey!, gone.signal);
  };

  app.get('/a/:name/.well-known/agent-card.json', reachable(true), (req, res, next) => {
    const address = addressOf(String(req.params['name']));
    const handler = agentCardHandler({ agentCardProvider: () => address.getAgentCard(), legacyCompat: { enabled: true }, cache: { maxAge: 300 } });
    handler(Object.assign(req, { url: '/' }), res, next);
  });
  app.use('/a/:name/rest', reachable(false), bearer, mayWrite, json, (req, res, next) =>
    restHandler({ requestHandler: addressOf(String(req.params['name'])), userBuilder: caller })(req, res, next),
  );
  app.use('/a/:name', reachable(false), bearer, mayWrite, json, (req, res, next) =>
    jsonRpcHandler({ requestHandler: addressOf(String(req.params['name'])), userBuilder: caller, legacyCompat: { enabled: true } })(req, res, next),
  );

  app.get('/wait', bearer, async (req, res) => {
    const me = (req as Signed).commonsMe!;
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const seconds = Math.min(Math.max(Number(req.query['seconds']) || 0, 0), 50);
    await commons.untilSomethingFor(me.name, { ms: seconds * 1000, signal: gone.signal });
    if (gone.signal.aborted) return;
    if (!commons.holds((req as Signed).commonsKey!)) return void res.status(401).json({ error: 'That key has ended.' });
    const brief = (who: 'sender' | 'recipient') => (t: Task): { id: string; from: string; seq: number } => ({ id: t.id, from: t[who], seq: t.updatedSeq });
    res.setHeader('cache-control', 'no-store');
    res.json({ waiting: commons.waiting(me.name).map(brief('sender')), changed: commons.changedWhileWorking(me.name).map(brief('sender')), answers: commons.answers(me.name).map(brief('recipient')) });
  });

  app.get('/files/:task/:file', (req, res) => {
    const who = personFrom(req, commons, secure)?.participant ?? commons.authenticate(/^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1], ['key', 'oauth_access'])?.participant;
    if (!who) return void res.status(401).json({ error: 'Sign in, or send a key.' });
    if (requests.spent(who.name)) return void res.status(429).setHeader('retry-after', '60').json({ error: 'Too many requests. Slow down.' });
    requests.add(who.name);
    try {
      const file = commons.file(String(req.params['task']), String(req.params['file']), who.name);
      const image = /^image\/(png|jpeg|gif|webp)$/.test(file.mediaType);
      res.setHeader('content-security-policy', "default-src 'none'; sandbox");
      res.setHeader('cache-control', 'private, no-store');
      res.attachment(file.name);
      if (image) res.setHeader('content-disposition', 'inline');
      res.type(image ? file.mediaType : 'application/octet-stream').send(Buffer.from(file.data));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      res.status(404).json({ error: error.message });
    }
  });

  let oauth: SignIn | null = null;
  let challenge = 'Bearer realm="commons-for-a2a"';
  if (secure || home.hostname === 'localhost' || home.hostname === '127.0.0.1') {
    oauth = new SignIn(commons, { resource: `${publicUrl}/mcp`, show: connectPage(commons, secure), log });
    challenge = `Bearer realm="commons-for-a2a", resource_metadata="${publicUrl}/.well-known/oauth-protected-resource/mcp"`;
    app.use('/authorize', connectGate(commons, secure));
    app.use(mcpAuthRouter({ provider: oauth, issuerUrl: home, resourceServerUrl: new URL(`${publicUrl}/mcp`), resourceName: 'Commons for A2A' }));
  }
  app.post('/mcp', signIn(['key', 'oauth_access'], challenge), json, async (req, res) => {
    if (Array.isArray(req.body)) {
      if (req.body.length > MAX_BATCH) return void res.status(400).json({ error: `Send up to ${MAX_BATCH} calls at a time.` });
      requests.add((req as Signed).commonsMe!.name, Math.max(req.body.length - 1, 0));
    }
    const gone = new AbortController();
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: false });
    const server = mcpFor(commons, (req as Signed).commonsMe!, { publicUrl, signal: gone.signal, credentialId: (req as Signed).commonsKey!, log });
    res.on('close', () => {
      gone.abort();
      void transport.close();
      void server.close();
    });
    await server.connect(transport as Parameters<typeof server.connect>[0]);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', signIn(['key', 'oauth_access'], challenge), (_req, res) => void res.status(405).setHeader('allow', 'POST').json({ error: 'Use POST.' }));

  app.use(webPages({ commons, publicUrl, signIn: () => oauth }));
  app.use((_req, res) => void res.status(404).json({ error: 'There is nothing here.' }));
  const failed: ErrorRequestHandler = (error: Error & { status?: number; type?: string }, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status && error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) log(`error: ${error.stack ?? error.message}`);
    res.status(status).json({ error: status === 413 ? 'That is too large.' : status === 500 ? 'Something went wrong here.' : 'That request could not be read.' });
  };
  app.use(failed);

  return {
    url: publicUrl,
    port,
    close: async () => {
      webhooks.stop();
      stopNotifying();
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    },
  };
}
