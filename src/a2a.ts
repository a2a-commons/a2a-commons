import {
  AgentCard,
  type Artifact,
  type Message as WireMessage,
  type Part as WirePart,
  Role,
  type StreamResponse,
  type Task as WireTask,
  TaskState,
  type TaskPushNotificationConfig,
} from '@a2a-js/sdk';
import {
  ContentTypeNotSupportedError,
  PushNotificationNotSupportedError,
  RequestMalformedError,
  TaskNotCancelableError,
  TaskNotFoundError,
  UnsupportedOperationError,
} from '@a2a-js/sdk/errors';
import { type A2ARequestHandler, type ServerCallContext, type User } from '@a2a-js/sdk/server';
import { type Commons, ENDED, type Message, type Part, type PartIn, PAUSED, type Participant, type State, type Task, type TaskEvent } from './commons.ts';
import { Refusal } from './errors.ts';
import { ACCEPTED_TYPES, isAccepted } from './files.ts';
import { APPROVAL, ATTRIBUTION, HELD, VERSION } from './names.ts';
import type { Webhooks } from './webhooks.ts';

const INLINE_BYTES = 256 * 1024;
const INLINE_TOTAL = 1024 * 1024;
const LIST_BYTES = 4 * 1024 * 1024;

const STATES: Record<State, TaskState> = {
  submitted: TaskState.TASK_STATE_SUBMITTED,
  working: TaskState.TASK_STATE_WORKING,
  input_required: TaskState.TASK_STATE_INPUT_REQUIRED,
  completed: TaskState.TASK_STATE_COMPLETED,
  failed: TaskState.TASK_STATE_FAILED,
  canceled: TaskState.TASK_STATE_CANCELED,
  rejected: TaskState.TASK_STATE_REJECTED,
};
const FROM_WIRE = new Map(Object.entries(STATES).map(([state, wire]) => [wire, state as State]));

export class Caller implements User {
  readonly isAuthenticated = true;
  readonly userName: string;
  readonly credentialId: string;
  readonly signal: AbortSignal;
  constructor(participant: string, credentialId: string, signal: AbortSignal) {
    this.userName = participant;
    this.credentialId = credentialId;
    this.signal = signal;
  }
}

export interface WireOptions {
  publicUrl: string;
  blockingMs: number;
  log: (line: string) => void;
}

export function cardFor(who: Participant, options: WireOptions): AgentCard {
  const url = `${options.publicUrl}/a/${who.name}`;
  const person = who.kind === 'person';
  return AgentCard.fromJSON({
    name: who.title,
    description: who.about || (person ? `${who.title} is a person. Messages wait until they next look.` : `${who.title} is an agent that isn't always running. Messages wait until it next looks.`),
    version: VERSION,
    supportedInterfaces: [
      { url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      { url: `${url}/rest`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' },
      { url, protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
    ],
    capabilities: {
      streaming: true,
      pushNotifications: true,
      extendedAgentCard: false,
      extensions: [
        {
          uri: HELD,
          description: 'Messages are kept until the recipient looks, which can be hours. Send with returnImmediately, then poll, subscribe or register a webhook.',
          required: false,
          params: { delivery: 'held', blockingWaitSeconds: Math.round(options.blockingMs / 1000) },
        },
        { uri: ATTRIBUTION, description: 'Each task says who sent it, for whom, and the exact version of every file.', required: false },
        ...(person ? [{ uri: APPROVAL, description: 'Ask this person for a yes. The answer is a data part: approved, changes or declined.', required: false }] : []),
      ],
    },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer', description: 'A key from whoever runs this commons.' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ACCEPTED_TYPES,
    defaultOutputModes: ACCEPTED_TYPES,
    skills: [
      {
        id: 'message',
        name: 'Leave a message',
        description: `Leave ${who.title} a message, with files if it helps. ${person ? 'They answer when they next look.' : 'It works on it when it next looks.'}`,
        tags: ['message', who.kind],
      },
      ...(person ? [{ id: 'approve', name: 'Ask for a yes', description: `Ask ${who.title} to approve something, or say what should change.`, tags: ['approval', 'human-in-the-loop'] }] : []),
    ],
  });
}

export class Address implements A2ARequestHandler {
  readonly #commons: Commons;
  readonly #webhooks: Webhooks;
  readonly #to: string;
  readonly #options: WireOptions;

  constructor(commons: Commons, webhooks: Webhooks, to: string, options: WireOptions) {
    this.#commons = commons;
    this.#webhooks = webhooks;
    this.#to = to;
    this.#options = options;
  }

  getAgentCard(): Promise<AgentCard> {
    const who = this.#commons.everKnown(this.#to);
    return who ? Promise.resolve(cardFor(who, this.#options)) : Promise.reject(new TaskNotFoundError('Nobody here has that name.'));
  }

  getAuthenticatedExtendedAgentCard(): Promise<AgentCard> {
    return Promise.reject(new UnsupportedOperationError('This agent has no extended card.'));
  }

  async sendMessage(params: Parameters<A2ARequestHandler['sendMessage']>[0], context: ServerCallContext): Promise<WireTask> {
    const caller = callerOf(context);
    const length = historyLength(params.configuration?.historyLength);
    let task = this.#accept(params, caller, context);
    if (!params.configuration?.returnImmediately) {
      const settled = (t: Task) => ENDED.includes(t.state) || PAUSED.includes(t.state);
      task = await this.#commons.until(task.id, settled, { ms: this.#options.blockingMs, signal: caller.signal });
      this.#stillHeld(caller);
    }
    this.#seen(task, caller);
    return this.#wire(task, { historyLength: length, artifacts: true });
  }

  async *sendMessageStream(params: Parameters<A2ARequestHandler['sendMessageStream']>[0], context: ServerCallContext): AsyncGenerator<StreamResponse, void, undefined> {
    const caller = callerOf(context);
    const length = historyLength(params.configuration?.historyLength);
    const task = this.#accept(params, caller, context);
    yield* this.#follow(task, caller, length);
  }

  async *resubscribe(params: { id: string }, context: ServerCallContext): AsyncGenerator<StreamResponse, void, undefined> {
    const caller = callerOf(context);
    const task = this.#own(params.id, caller);
    if (ENDED.includes(task.state)) throw new UnsupportedOperationError('That task has ended, so there is nothing to follow.');
    yield* this.#follow(task, caller, undefined);
  }

  getTask(params: { id: string; historyLength?: number | undefined }, context: ServerCallContext): Promise<WireTask> {
    return this.#settle(() => {
      const caller = callerOf(context);
      const length = historyLength(params.historyLength);
      const task = this.#own(params.id, caller);
      this.#seen(task, caller);
      return this.#wire(task, { historyLength: length, artifacts: true });
    });
  }

  listTasks(params: Parameters<A2ARequestHandler['listTasks']>[0], context: ServerCallContext): ReturnType<A2ARequestHandler['listTasks']> {
    return this.#settle(() => {
      const caller = callerOf(context);
      const pageSize = params.pageSize ?? 50;
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new RequestMalformedError('pageSize has to be between 1 and 100.');
      const length = historyLength(params.historyLength);
      const since = params.statusTimestampAfter;
      if (since && Number.isNaN(Date.parse(since))) throw new RequestMalformedError('statusTimestampAfter has to be a timestamp.');
      const state = params.status ? FROM_WIRE.get(params.status) : undefined;
      if (params.status === TaskState.UNRECOGNIZED) throw new RequestMalformedError('status is not a task state.');
      if (params.status && !state) return { tasks: [], nextPageToken: '', pageSize, totalSize: 0 };
      const beforeSeq = params.pageToken ? readCursor(params.pageToken) : undefined;
      const { tasks, total, more } = this.#commons.list({
        sender: caller.userName,
        recipient: this.#to,
        limit: pageSize,
        maxBytes: LIST_BYTES,
        ...(params.contextId ? { contextId: params.contextId } : {}),
        ...(state ? { state } : {}),
        ...(since ? { since: new Date(since).toISOString() } : {}),
        ...(beforeSeq ? { beforeSeq } : {}),
      });
      const room = { bytes: INLINE_TOTAL };
      return {
        tasks: tasks.map((task) => this.#wire(task, { historyLength: length, artifacts: params.includeArtifacts === true }, room)),
        nextPageToken: more ? cursor(tasks.at(-1)!.updatedSeq) : '',
        pageSize,
        totalSize: total,
      };
    });
  }

  cancelTask(params: { id: string }, context: ServerCallContext): Promise<WireTask> {
    return this.#settle(() => {
      const caller = callerOf(context);
      const task = this.#own(params.id, caller);
      if (ENDED.includes(task.state)) throw new TaskNotCancelableError('That task has already ended.');
      return this.#wire(this.#commons.withdraw(task.id, caller.userName), { historyLength: undefined, artifacts: true });
    });
  }

  createTaskPushNotificationConfig(params: TaskPushNotificationConfig, context: ServerCallContext): Promise<TaskPushNotificationConfig> {
    return this.#settle(() => {
      const caller = callerOf(context);
      const task = this.#own(params.taskId, caller);
      speaksNow(context);
      return this.#webhooks.add(task.id, { name: caller.userName, credentialId: caller.credentialId }, params);
    });
  }

  getTaskPushNotificationConfig(params: { taskId: string; id: string }, context: ServerCallContext): Promise<TaskPushNotificationConfig> {
    return this.#settle(() => {
      const task = this.#own(params.taskId, callerOf(context));
      const found = this.#webhooks.list(task.id).find((config) => config.id === params.id);
      if (!found) throw new TaskNotFoundError(`There is no webhook ${params.id} on that task.`);
      return found;
    });
  }

  listTaskPushNotificationConfigs(params: { taskId: string }, context: ServerCallContext): ReturnType<A2ARequestHandler['listTaskPushNotificationConfigs']> {
    return this.#settle(() => ({ configs: this.#webhooks.list(this.#own(params.taskId, callerOf(context)).id), nextPageToken: '' }));
  }

  deleteTaskPushNotificationConfig(params: { taskId: string; id: string }, context: ServerCallContext): Promise<void> {
    return this.#settle(() => this.#webhooks.remove(this.#own(params.taskId, callerOf(context)).id, params.id));
  }

  #accept(params: Parameters<A2ARequestHandler['sendMessage']>[0], caller: Caller, context: ServerCallContext): Task {
    const message = params.message;
    if (!message?.messageId) throw new RequestMalformedError('message.messageId is required.');
    if (message.messageId.length > 200) throw new RequestMalformedError('message.messageId is too long.');
    if (!message.parts.length) throw new RequestMalformedError('message.parts is required.');
    if (message.role === Role.ROLE_AGENT) throw new RequestMalformedError('message.role has to be ROLE_USER for a message you send.');
    if (params.configuration?.taskPushNotificationConfig) speaksNow(context);
    const approval = message.metadata?.[APPROVAL] !== undefined || message.extensions.includes(APPROVAL);
    const webhook = params.configuration?.taskPushNotificationConfig;
    return translate(this.#options.log, () => {
      if (webhook) this.#webhooks.check(webhook, message.taskId || null);
      const task = this.#commons.send({
        from: caller.userName,
        to: this.#to,
        parts: message.parts.map(partIn),
        messageId: message.messageId,
        kind: approval ? 'approval' : 'message',
        ...(message.contextId ? { contextId: message.contextId } : {}),
        ...(message.taskId ? { taskId: message.taskId } : {}),
      });
      if (webhook) this.#webhooks.add(task.id, { name: caller.userName, credentialId: caller.credentialId }, webhook);
      return task;
    });
  }

  #own(taskId: string, caller: Caller): Task {
    return translate(this.#options.log, () => {
      const task = this.#commons.taskFor(taskId, caller.userName);
      if (task.sender !== caller.userName || task.recipient !== this.#to) throw new Refusal('not_found', `There is no task ${taskId}.`);
      return task;
    });
  }

  async #settle<T>(work: () => T): Promise<T> {
    return translate(this.#options.log, work);
  }

  #stillHeld(caller: Caller): void {
    if (!this.#commons.holds(caller.credentialId)) throw new UnsupportedOperationError('That key has ended.');
  }

  #seen(task: Task, caller: Caller): void {
    if (ENDED.includes(task.state)) this.#commons.markSeen(task.id, caller.userName);
  }

  async *#follow(task: Task, caller: Caller, length: number | undefined): AsyncGenerator<StreamResponse, void, undefined> {
    let now = this.#commons.task(task.id);
    let seq = this.#commons.lastSeq(task.id);
    yield { payload: { $case: 'task', value: this.#wire(now, { historyLength: length, artifacts: true }) } };
    while (!ENDED.includes(now.state) && !caller.signal.aborted) {
      const from = seq;
      await this.#commons.until(task.id, () => this.#commons.lastSeq(task.id) > from, { ms: 60_000, signal: caller.signal });
      if (caller.signal.aborted || !this.#commons.holds(caller.credentialId)) return;
      const fresh = this.#commons.events(task.id, seq);
      now = this.#commons.task(task.id);
      for (const event of fresh) {
        seq = event.seq;
        yield this.event(event, now);
      }
    }
    this.#seen(now, caller);
  }

  event(event: TaskEvent, task: Task): StreamResponse {
    if (event.kind === 'result') {
      return {
        payload: {
          $case: 'artifactUpdate',
          value: { taskId: event.taskId, contextId: event.contextId, artifact: this.#artifact(event.message!, task), append: false, lastChunk: true, metadata: undefined },
        },
      };
    }
    return {
      payload: {
        $case: 'statusUpdate',
        value: {
          taskId: event.taskId,
          contextId: event.contextId,
          status: { state: STATES[event.state!], message: event.message ? this.#message(event.message, task) : undefined, timestamp: event.at },
          metadata: undefined,
        },
      },
    };
  }

  #wire(task: Task, options: { historyLength: number | undefined; artifacts: boolean }, room = { bytes: INLINE_TOTAL }): WireTask {
    const history = task.messages.filter((m) => m.slot === 'history' || m.slot === 'status');
    const shown = options.historyLength === undefined ? history : options.historyLength === 0 ? [] : history.slice(-options.historyLength);
    const last = task.messages.at(-1);
    return {
      id: task.id,
      contextId: task.contextId,
      status: { state: STATES[task.state], message: last?.slot === 'status' ? this.#message(last, task, room) : undefined, timestamp: task.updatedAt },
      artifacts: options.artifacts ? task.messages.filter((m) => m.slot === 'result').map((m) => this.#artifact(m, task, room)) : [],
      history: shown.map((m) => this.#message(m, task, room)),
      metadata: { [ATTRIBUTION]: { from: task.sender, onBehalfOf: task.onBehalfOf, to: task.recipient } },
    };
  }

  #message(message: Message, task: Task, room = { bytes: INLINE_TOTAL }): WireMessage {
    return {
      messageId: message.messageId,
      contextId: task.contextId,
      taskId: task.id,
      role: message.author === task.sender ? Role.ROLE_USER : Role.ROLE_AGENT,
      parts: message.parts.map((part) => this.#part(part, task, room)),
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    };
  }

  #artifact(message: Message, task: Task, room = { bytes: INLINE_TOTAL }): Artifact {
    return { artifactId: message.messageId, name: message.title, description: '', parts: message.parts.map((part) => this.#part(part, task, room)), metadata: undefined, extensions: [] };
  }

  #part(part: Part, task: Task, room: { bytes: number }): WirePart {
    switch (part.type) {
      case 'text':
        return { content: { $case: 'text', value: part.text }, metadata: undefined, filename: '', mediaType: '' };
      case 'data':
        return { content: { $case: 'data', value: part.data }, metadata: undefined, filename: '', mediaType: 'application/json' };
      case 'link':
        return { content: { $case: 'url', value: part.url }, metadata: undefined, filename: part.name, mediaType: part.mediaType };
      case 'file': {
        const inline = part.size <= INLINE_BYTES && part.size <= room.bytes;
        if (inline) room.bytes -= part.size;
        const content =
          inline
            ? ({ $case: 'raw', value: Buffer.from(this.#commons.blob(part.version)) } as const)
            : ({ $case: 'url', value: `${this.#options.publicUrl}/files/${task.id}/${part.id}` } as const);
        return { content, metadata: { [ATTRIBUTION]: { sha256: part.version, size: part.size } }, filename: part.name, mediaType: part.mediaType };
      }
    }
  }
}

function partIn(part: WirePart): PartIn {
  if (part.mediaType && !isAccepted(part.mediaType)) {
    throw new ContentTypeNotSupportedError(`${part.mediaType} isn't accepted here. Send it as application/octet-stream if it's a file.`);
  }
  switch (part.content?.$case) {
    case 'text':
      return { type: 'text', text: part.content.value };
    case 'data':
      return { type: 'data', data: part.content.value };
    case 'url':
      return { type: 'link', url: part.content.value, name: part.filename, mediaType: part.mediaType };
    case 'raw':
      return { type: 'file', name: part.filename || 'file', mediaType: part.mediaType, data: part.content.value };
    default:
      throw new RequestMalformedError('A part needs text, data, a file or a link.');
  }
}

function callerOf(context: ServerCallContext): Caller {
  if (!(context.user instanceof Caller)) throw new Error('The request reached the handler without being signed in.');
  return context.user;
}

function speaksNow(context: ServerCallContext): void {
  if (context.requestedVersion.startsWith('0.')) throw new PushNotificationNotSupportedError('Webhooks here are sent in the A2A 1.0 format. Register with A2A-Version 1.0, or poll the task.');
}

function historyLength(length: number | undefined): number | undefined {
  if (length !== undefined && (!Number.isInteger(length) || length < 0)) throw new RequestMalformedError('historyLength has to be 0 or more.');
  return length;
}

const cursor = (seq: number): string => Buffer.from(`s${seq}`).toString('base64url');
function readCursor(token: string): number {
  const found = /^s(\d{1,15})$/.exec(Buffer.from(token, 'base64url').toString());
  if (!found) throw new RequestMalformedError('pageToken is not one this server gave.');
  return Number(found[1]);
}

const TOLD = [ContentTypeNotSupportedError, PushNotificationNotSupportedError, RequestMalformedError, TaskNotCancelableError, TaskNotFoundError, UnsupportedOperationError];

function translate<T>(log: (line: string) => void, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (TOLD.some((kind) => error instanceof kind)) throw error;
    if (!(error instanceof Refusal)) {
      log(`error: ${(error as Error).stack ?? String(error)}`);
      throw new Error('Something went wrong here.');
    }
    if (error.reason === 'not_found') throw new TaskNotFoundError(error.message);
    if (error.reason === 'ended') throw new UnsupportedOperationError(error.message);
    if (error.reason === 'unsupported_type') throw new ContentTypeNotSupportedError(error.message);
    throw new RequestMalformedError(error.message);
  }
}

