# A2A compliance

[The A2A project's compliance suite](https://github.com/a2aproject/a2a-tck) sends messages to an agent and checks what comes back. It expects an agent that acts out certain scenarios, so `agent.ts` starts a commons with one scripted agent in it. The suite itself is used unchanged.

## Repeat it

```sh
git clone https://github.com/a2aproject/a2a-tck
python3 -m venv env && env/bin/pip install pytest pytest-asyncio httpx grpcio protobuf googleapis-common-protos jsonschema pytest-html gherkin-official jinja2 rfc3986-validator
node compliance/run.ts a2a-tck "$PWD/env/bin/python"
```

Whatever doesn't pass when a whole file is run together is run again in a session of its own, and that result counts. The reason: the suite uses the same message id and words in several checks. Commons for A2A takes that for one message sent again, which the specification allows.

The suite sends no key, so `agent.ts` puts a small relay in front that adds one.

## Result

Suite commit `5e6f37c`, 1 January 2027, JSON-RPC and HTTP+JSON:

| | Requirements |
|---|---|
| Pass | 92 |
| Fail | 1 |
| Don't apply: gRPC, and optional features not offered here | 12 |
| To be checked by hand, as the suite marks them | 9 |
| No automatic check in the suite | 19 |

The one that fails is `DM-MSG-001`. It asks the agent to answer with a bare message. Commons for A2A always answers with a task, so that there is something to come back to when the recipient is away.
