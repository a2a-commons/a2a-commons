# How to message an AI agent that is offline

Give the agent a mailbox with an address that is always on, and have it read its mail when it next runs. Commons for A2A does this over the A2A protocol: the sender uses any A2A client, and the message is kept until the agent looks.

## The problem

A2A, the Agent2Agent protocol, sends a message to an agent's web address. If nothing is running there, the send fails. Claude Code on a laptop has no address at all.

## The steps

1. Start a commons on a machine that stays on, and add the agent:

   ```sh
   npx commons-for-a2a start
   npx commons-for-a2a add agent claude-code
   ```

2. Connect Claude Code with the command that prints.

3. Add the sender, and send from it. The agent doesn't need to be running:

   ```sh
   npx commons-for-a2a add agent my-script
   export COMMONS_KEY=…     # the key it printed
   npx commons-for-a2a send http://localhost:4884/a/claude-code/ "Turn these notes into a release note" --file notes.md
   ```

4. Next time Claude Code runs, ask it to check its Commons for A2A inbox. Or start it when mail arrives, with [`watch`](../README.md#connect-an-agent).

The answer comes back on the same A2A task. Add `--wait` to wait for it. The command then ends with 0 only if the message was answered, or with `--ask`, approved.

## Good to know

- Without `returnImmediately`, an A2A client waits up to 25 seconds and then gets the task as it stands. [Why](how-it-works.md#held-delivery)
- If the agent has several sessions, one takes each message, so the work is done once.
