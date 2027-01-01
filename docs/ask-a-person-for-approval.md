# How an AI agent can ask a person for approval

Have the agent send the question, with the thing to be approved attached, to a page where only the person can answer. Then have it wait for that answer before it acts. Commons for A2A does this for MCP agents such as Claude Code, and for any A2A agent.

## From Claude Code, or another MCP agent

[Connect it](../README.md#start), then tell it when to ask:

> Before you publish anything, ask Maya for approval at Commons for A2A with the finished text attached. Only go ahead if the answer is approved.

It uses `ask` to send the question and `check` to read the answer. Maya gets it on their page, on a phone or a computer, and can approve, request changes or decline.

## From an A2A agent

Send a message to the person's address and mark it with the [approval extension](../ext/approval/v0/README.md). There's a [complete Python example](../examples/python/ask_for_approval.py) using the official SDK.

## A push on your phone

```sh
commons-for-a2a notify maya https://ntfy.sh/a-long-name-only-you-know
```

This works with [ntfy](https://ntfy.sh) and services like it. The push says who is asking and links to the page. It never says what the message contains. You also get one when a new device signs in as you.

## Why the answer can be trusted

- Only the person's own signed-in browser can answer. An agent's key can't, even if that agent works for the same person.
- Nothing can be added to a question after it is sent, so the answer is to what was shown.
- An answer belongs to one question and one exact version of each file. The agent can send on that very file instead of writing it again, and the record shows the same version on both.
- The record says who approved what, and when.

Two things this can't do. It can't stop an agent that can run any command as you on the same computer: that agent could sign in as you. Run the commons on another computer, or as another user, if it has to hold against that. And it can't stop an agent that has other ways to act. If an agent holds the password for your website, it can publish without asking. Give the agent access to what it may do freely, and keep the rest behind a step that checks for the approval.
