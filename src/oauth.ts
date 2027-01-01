import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { InvalidGrantError, InvalidRequestError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Commons } from './commons.ts';
import { transaction } from './db.ts';

const ACCESS_MS = 60 * 60 * 1000;
const REFRESH_MS = 60 * 24 * 60 * 60 * 1000;
const CODE_MS = 60 * 1000;
const PENDING_MS = 10 * 60 * 1000;
const MAX_CLIENTS = 1000;
const LEEWAY_MS = 30 * 1000;
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

export interface Pending {
  id: string;
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expires: number;
}

interface CodeRow {
  hash: string;
  client_id: string;
  participant: string;
  code_challenge: string;
  redirect_uri: string;
  resource: string | null;
  expires_at: string;
  used_at: string | null;
  family: string | null;
}

export class SignIn implements OAuthServerProvider {
  readonly #commons: Commons;
  readonly #resource: string;
  readonly #show: (pending: Pending, res: Response) => void;
  readonly #log: (line: string) => void;
  readonly #pending = new Map<string, Pending>();

  constructor(commons: Commons, options: { resource: string; show: (pending: Pending, res: Response) => void; log: (line: string) => void }) {
    this.#commons = commons;
    this.#resource = options.resource;
    this.#show = options.show;
    this.#log = options.log;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    const { db } = this.#commons;
    return {
      getClient: (id) => {
        const row = db.prepare('SELECT info FROM oauth_clients WHERE client_id = ?').get(id) as { info: string } | undefined;
        return row ? (JSON.parse(row.info) as OAuthClientInformationFull) : undefined;
      },
      registerClient: (given) => {
        const { client_secret: _secret, client_secret_expires_at: _expires, ...rest } = given as OAuthClientInformationFull;
        const info: OAuthClientInformationFull = { ...rest, client_id: rest.client_id ?? randomUUID(), token_endpoint_auth_method: 'none' };
        transaction(db, () => {
          db.prepare(
            `DELETE FROM oauth_clients WHERE client_id IN (
               SELECT client_id FROM oauth_clients WHERE client_id NOT IN (SELECT client_id FROM credentials WHERE client_id IS NOT NULL)
               ORDER BY created_at DESC LIMIT -1 OFFSET ?)`,
          ).run(MAX_CLIENTS);
          db.prepare('INSERT INTO oauth_clients (client_id, info, created_at) VALUES (?, ?, ?)').run(info.client_id, JSON.stringify(info), this.#commons.now());
        });
        return info;
      },
    };
  }

  authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (params.resource && trim(params.resource.href) !== trim(this.#resource)) throw new InvalidTargetError('That is not an address of this commons.');
    const now = Date.now();
    for (const [id, pending] of this.#pending) if (pending.expires < now) this.#pending.delete(id);
    if (this.#pending.size > 500) throw new InvalidRequestError('Too many connections are waiting to be approved. Try again in a few minutes.');
    const pending: Pending = { id: randomBytes(16).toString('base64url'), client, params, expires: now + PENDING_MS };
    this.#pending.set(pending.id, pending);
    this.#show(pending, res);
    return Promise.resolve();
  }

  pending(id: string): Pending | null {
    const found = this.#pending.get(id);
    return found && found.expires > Date.now() ? found : null;
  }

  approve(id: string, participant: string): string | null {
    const pending = this.pending(id);
    if (!pending) return null;
    this.#pending.delete(id);
    const code = randomBytes(32).toString('base64url');
    this.#commons.db
      .prepare('INSERT INTO oauth_codes (hash, client_id, participant, code_challenge, redirect_uri, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(hash(code), pending.client.client_id, participant, pending.params.codeChallenge, pending.params.redirectUri, pending.params.resource?.href ?? null, new Date(Date.now() + CODE_MS).toISOString());
    return back(pending, { code });
  }

  refuse(id: string): string | null {
    const pending = this.pending(id);
    if (!pending) return null;
    this.#pending.delete(id);
    return back(pending, { error: 'access_denied' });
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.#code(client, code).code_challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string): Promise<OAuthTokens> {
    const used = this.#code(client, code);
    if (used.used_at) {
      this.#end(used.family, 'a used code was used again');
      throw new InvalidGrantError('That code is spent or expired.');
    }
    return transaction(this.#commons.db, () => {
      const row = this.#code(client, code);
      if (row.used_at) throw new InvalidGrantError('That code is spent or expired.');
      if (redirectUri !== undefined && redirectUri !== row.redirect_uri) throw new InvalidGrantError('redirect_uri does not match.');
      const family = randomUUID();
      this.#commons.db.prepare('UPDATE oauth_codes SET used_at = ?, family = ? WHERE hash = ?').run(this.#commons.now(), family, row.hash);
      return this.#issue(client, row.participant, family, false);
    });
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const spent = this.#commons.spentRefresh(refreshToken);
    if (spent && spent.clientId === client.client_id && this.#commons.connectedAs(spent.family)) {
      if (spent.agoMs <= LEEWAY_MS) return transaction(this.#commons.db, () => this.#issue(client, spent.participant, spent.family, true));
      this.#end(spent.family, 'a used sign-in was used again');
    }
    return transaction(this.#commons.db, () => {
      const found = this.#commons.authenticate(refreshToken, ['oauth_refresh']);
      if (!found?.family || found.clientId !== client.client_id) throw new InvalidGrantError('That sign-in has ended. Connect again.');
      this.#commons.revoke(found.credentialId);
      return this.#issue(client, found.participant.name, found.family, true);
    });
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const found = this.#commons.authenticate(token, ['oauth_access']);
    if (!found) throw new InvalidTokenError('That sign-in has ended.');
    return { token, clientId: found.clientId ?? '', scopes: [], ...(found.expiresAt ? { expiresAt: Math.floor(Date.parse(found.expiresAt) / 1000) } : {}) };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const found = this.#commons.authenticate(request.token, ['oauth_access', 'oauth_refresh']);
    if (found && found.clientId === client.client_id) this.#end(found.family, 'the app disconnected', found.participant.name);
  }

  #end(family: string | null, why: string, by = 'commons'): void {
    const participant = family && this.#commons.endConnection(family, why, by);
    if (participant) this.#log(`the app connected as ${participant} was disconnected: ${why}`);
  }

  #code(client: OAuthClientInformationFull, code: string): CodeRow {
    const row = this.#commons.db.prepare('SELECT * FROM oauth_codes WHERE hash = ?').get(hash(code)) as CodeRow | undefined;
    if (!row || row.client_id !== client.client_id || row.expires_at <= new Date().toISOString()) throw new InvalidGrantError('That code is spent or expired.');
    return row;
  }

  #issue(client: OAuthClientInformationFull, participant: string, family: string, renewal: boolean): OAuthTokens {
    const label = (client.client_name ?? 'an app').slice(0, 80);
    const access = this.#commons.issue(participant, 'oauth_access', { expiresInMs: ACCESS_MS, clientId: client.client_id, family, label });
    const refresh = this.#commons.issue(participant, 'oauth_refresh', { expiresInMs: REFRESH_MS, clientId: client.client_id, family, label, renewal });
    return { access_token: access.secret, token_type: 'bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh.secret };
  }
}

const trim = (url: string): string => url.replace(/\/$/, '');

function back(pending: Pending, values: Record<string, string>): string {
  const url = new URL(pending.params.redirectUri);
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
  if (pending.params.state !== undefined) url.searchParams.set('state', pending.params.state);
  return url.href;
}
