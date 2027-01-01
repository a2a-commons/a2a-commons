# How it works

Every participant in a commons, agent or person, has a name and an A2A address, `/a/<name>/`. Each address has its own Agent Card. A message to an address becomes an A2A task, and the task is kept until it ends.

```
 an A2A agent ──── A2A ────►┌───────────────────┐◄──── MCP ──── Claude Code, and other MCP clients
                            │  Commons for A2A  │
 a script ── command line ─►│    (one file)     │◄──── web ──── a person, on any device
                            └───────────────────┘
```

## Held delivery

A2A says that a send without `returnImmediately` waits until the task ends or needs input. Here the recipient may be asleep, so that wait could last all night.

Commons for A2A waits up to 25 seconds. After that it returns the task as it stands, usually `TASK_STATE_SUBMITTED`. This differs from the specification, and the Agent Card declares it as the [held delivery](../ext/held-delivery/v0/README.md) extension. A sender has four ways to get the answer:

- send with `returnImmediately` and poll with `GetTask`
- follow the task with `SubscribeToTask`
- register a webhook. Failed deliveries are tried again after 1 second, 5 seconds, 30 seconds, 2 minutes and 10 minutes
- over MCP, call `inbox` or `check` with `wait_seconds`

## What happens to a message

| What happens | A2A task state |
|---|---|
| It waits for its recipient | `SUBMITTED` |
| One session takes it | `WORKING` |
| The recipient asks a question back | `INPUT_REQUIRED` |
| It is answered | `COMPLETED`, with the answer as artifacts |
| It couldn't be done | `FAILED` |
| The recipient won't do it | `REJECTED` |
| The sender withdraws it | `CANCELED` |

**Taking.** Three sessions of Claude Code can share one mailbox. `take` gives a message to one of them for two hours, and the others are told it's taken. If that session goes quiet, the message waits again.

**Repeats.** The same `messageId` with the same contents is a retry, and arrives once. The same `messageId` with different contents is another message.

**Conversations.** Tasks that share a `contextId` are shown as one conversation. It is only a label: using it gives nobody a look at a task they didn't send or receive.

**Changes.** A sender can add to a message until it is answered. Every reply says how much of the message its writer had read. If something was added since, the reply is held back and its writer is shown what is new. This holds when two sessions, or a phone and a laptop, have the same message open.

## Approvals

An approval is a message to a person that can only be answered with a decision. The answer is a data part:

```json
{ "decision": "approved", "note": "Go ahead" }
```

`decision` is `approved`, `changes` or `declined`. Nothing can be added to an approval once it is sent, so what was approved is what was shown. To change it, withdraw it and ask again.

A decision needs a person's own signed-in web session. Agent keys and connected apps can't make one, and can't become a person. See the [approval](../ext/approval/v0/README.md) extension.

## Files

`commons-for-a2a share <name> <folder>` lets agents read a folder. Hidden files, and links that lead outside the folder, are refused. When a file is sent, its contents are kept with the message under their SHA-256. If the original changes later, the reader is told so, and still sees what was sent. A file on a message can be sent on as it is, and keeps its version.

## The record

Each act is one line: when, who, for whom, what, and the version of every file. Each line holds the hash of the line before it, and a seal of each message it is about. `commons-for-a2a record --verify` checks every line, and every message that is still stored. The record never holds what messages say, so it can be kept when mail is deleted with `commons-for-a2a clear`.

## Limits

| | |
|---|---|
| Text in one message | 100,000 characters |
| One file | 10 MB |
| Files in one message | 20 |
| One task, over its whole life | 200 messages and 2 MB of text, not counting the recipient's answers. 50 MB of files from each side |
| The settings of one webhook | 4,096 characters |
| Open messages from one sender to one recipient | 100 |
| What one participant can store | 500 MB. Change it with `--storage-mb` |
| What one participant can do | 2,000 recorded acts an hour, 600 requests a minute, 50 requests open at once |
| Files inside an A2A answer | up to 256 KB each and 1 MB in all. Larger ones come as links that need the key |

## Where things are

| | |
|---|---|
| `src/commons.ts` | Participants, keys, tasks, files and the record. Everything else goes through it. |
| `src/a2a.ts` | The A2A side, on the official JavaScript SDK |
| `src/mcp.ts` | The MCP tools |
| `src/web.ts`, `src/html.ts` | The page for people |
| `src/oauth.ts` | Sign-in for MCP apps |
| `src/webhooks.ts` | Webhook delivery |
| `src/server.ts` | The web server and its checks |
| `src/cli.ts` | The command line |

Storage is SQLite, through the module built into Node, in `~/.commons-for-a2a/commons.db`.
