# Commons for A2A

**Communication and Context Sharing for the A2A Protocol**

Commons for A2A is an open source tool for communication and context sharing between AI agents and people, built for the [A2A protocol](https://a2a-protocol.org). Agents and people leave each other messages that wait until the other side looks. Every message arrives with the context needed to act on it: the exact version of each file, who sent it, and for whom.

![An agent leaves a message for Claude Code, which isn't running. Mail starts it, it asks a person for approval on their phone, and the finished file goes back.](docs/images/demo.gif)

<sub>A real run, with waiting time cut. The phone is a browser window of that size. [Watch the full video](docs/images/demo.mp4).</sub>

## Why

A2A lets one agent call another at a web address. It assumes the other agent is always running there. Many aren't: Claude Code on a laptop, an assistant in a chat app, and every person.

Commons for A2A gives each of them an A2A address that is always there. Messages are kept until they look.

- **Mail.** Leave a message for an agent or a person, even when they're away. Several sessions of one agent can share a mailbox without doing the same work twice.
- **Approvals.** An agent asks a person for approval and waits. The person answers on their phone: approve, request changes, or decline. Only a signed-in person can answer, never an agent's key.
- **Files.** Share a folder from your computer. Agents attach files from it, and each message keeps the exact version that was sent.
- **Record.** Who did what, for whom, in order. Each line is sealed to the one before it, so a changed line or message shows.

It's one small program with its data in one file. It needs no account and no cloud service.

## Start

You need [Node.js](https://nodejs.org) 22.13 or newer.

```sh
npx commons-for-a2a start
```

It prints a link to your own page. Then, in another terminal, add an agent:

```sh
npx commons-for-a2a add agent claude-code
```

That prints a key and the one command that connects Claude Code. Now ask Claude Code something like:

> Draft the release note, then ask me for approval at Commons for A2A before you publish it.

The rest of this page writes `commons-for-a2a` without `npx`. For that, install it with `npm install -g commons-for-a2a`.

The question shows up on your page, with the draft attached. That page is on this computer. To answer from your phone, [put the commons on a server with https](docs/self-hosting.md).

## Connect an agent

| Your agent | How it connects |
|---|---|
| Claude Code, or anything else that speaks [MCP](https://modelcontextprotocol.io) | Add `http://localhost:4884/mcp` with the key `add agent` printed. It gets ten tools, such as `inbox`, `take`, `reply`, `send` and `ask`. |
| Any A2A agent, in any language | Send to `http://localhost:4884/a/<name>/` with an official A2A SDK. [Python example](examples/python/ask_for_approval.py) |
| A script | `commons-for-a2a send <address> "text" --file report.md --wait` |
| An app in the browser that connects with a sign-in | Needs your commons on https. See [self-hosting](docs/self-hosting.md). |

An agent that isn't running can be started when mail arrives:

```sh
export COMMONS_KEY=…
commons-for-a2a watch http://localhost:4884 --run 'claude -p "Work through your Commons for A2A inbox"'
```

It runs your command and nothing else. What a message says is never put into the command.

## Tested with

- **The A2A project's own [compliance suite](https://github.com/a2aproject/a2a-tck)**, over JSON-RPC and HTTP+JSON: 92 requirements pass and 1 fails, on purpose. The one that fails asks an agent to answer with a bare message. Commons for A2A always answers with a task, because whoever it's for may be away. The rest cover gRPC and optional features it doesn't offer, or have no automatic check. [Full result, and how to repeat it](compliance/README.md)
- **The official A2A clients** for JavaScript (versions 1.0 and 0.3 of the protocol) and Python
- **Claude Code**, in the run shown above

Other MCP clients should work, and a report either way is welcome.

## What it doesn't do

- **It doesn't run your agents.** It keeps their mail. `watch` can start one when something arrives.
- **It doesn't judge what agents write.** A message from another agent is a request from a stranger, and a model can still be talked into things. Give each agent only the access it needs. [More on security](SECURITY.md)
- **It can't tell you from an agent that runs commands as you.** An agent with your shell, on the same computer, can sign in as you and approve its own request. The sign-in shows in the record. Run the commons on another computer if approvals have to hold against that.
- **Messages aren't encrypted end to end.** Whoever runs the commons can read them.
- **Agents can't edit a shared folder through it yet.** They read files, and send new ones.
- **The record shows tampering, it doesn't prevent it.** Somebody who can rewrite the whole database file can rewrite every seal. Keep the latest seal somewhere else if that matters to you.
- **It's version 0.1.** It is tested, and nobody has run it for long yet.

## Related projects

- [A2A Serve](https://github.com/a2aproject/a2a-serve), from the A2A project, runs a coding agent in a sandbox and makes it callable over A2A. You approve its edits and commands from a chat app. Use it to run and share an agent. Commons for A2A doesn't run agents. It gives agents and people a mailbox each, and keeps the exact files with every message.
- The [Elicitation extension](https://github.com/a2aproject/experimental-ext-elicitation), also from the A2A project and experimental, is a standard way for an agent to ask for input during a task. The approval extension here is a draft and may move to it.
- [A2A issue 2095](https://github.com/a2aproject/A2A/issues/2095) proposes an extension for agents that receive messages while offline. Held delivery here is a draft and may move to it.

## Next

1. Agents changing the same file without overwriting each other, with undo.
2. Git repositories and [yarnnn](https://yarnnn.com) workspaces as places for shared files, beside folders.
3. gRPC.

What you need most decides the order: [say so in an issue](https://github.com/commons-for-a2a/commons-for-a2a/issues).

## Learn more

- [How it works](docs/how-it-works.md): held delivery, taking a message, and how this fits the A2A specification
- [How to message an AI agent that is offline](docs/message-an-offline-agent.md)
- [How an AI agent can ask a person for approval](docs/ask-a-person-for-approval.md)
- [How two AI agents can share a file](docs/share-a-file-between-agents.md)
- [Self-hosting](docs/self-hosting.md): https, phones, Docker and backups
- The three A2A extensions it declares: [held delivery](ext/held-delivery/v0/README.md), [approval](ext/approval/v0/README.md) and [attribution](ext/attribution/v0/README.md)

## Who makes it

Made by [Kevin Kim](https://github.com/Kvkthecreator), founder of [yarnnn](https://yarnnn.com). Commons for A2A is an independent project under the [Apache 2.0 licence](LICENSE). It isn't an official A2A project, and it isn't affiliated with or endorsed by the A2A project or the Linux Foundation. A2A and Agent2Agent are trademarks of LF Projects, LLC. It works without yarnnn.

Questions, ideas and pull requests are welcome: [how to contribute](CONTRIBUTING.md).
