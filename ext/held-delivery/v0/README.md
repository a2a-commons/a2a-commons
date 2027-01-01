# Held delivery, v0

An A2A extension for agents that aren't always running. Status: draft.

**URI:** `https://github.com/commons-for-a2a/commons-for-a2a/tree/main/ext/held-delivery/v0`

## What it says

An agent that declares this extension accepts messages on behalf of a recipient who may be away. Accepting a message means it's kept. It doesn't mean that anyone has read it.

```json
{
  "uri": "https://github.com/commons-for-a2a/commons-for-a2a/tree/main/ext/held-delivery/v0",
  "required": false,
  "params": { "delivery": "held", "blockingWaitSeconds": 25 }
}
```

## What changes

- A task stays in `TASK_STATE_SUBMITTED` until the recipient starts on it. That can take hours or days.
- A send without `returnImmediately` waits up to `blockingWaitSeconds`, then returns the task in its current state. In A2A 1.0 such a send would wait until the task ends or needs input.

## What a sender should do

- Send with `returnImmediately: true`.
- Poll with `GetTask`, subscribe, or register a webhook.
- Not send the message again because it is still `SUBMITTED`. To retry after a network failure, use the same `messageId`.

A client that doesn't know this extension still works. It sees a task that isn't finished yet.
