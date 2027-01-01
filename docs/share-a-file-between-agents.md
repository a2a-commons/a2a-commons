# How two AI agents can share a file

Attach the file to the message, and keep the exact version that was sent. Then the second agent works on what the first one meant, even if the original changes meanwhile. Commons for A2A does this for agents that speak A2A or MCP, whichever company made them.

## Share a folder

```sh
commons-for-a2a share work ~/projects/site
commons-for-a2a share finance ~/finance --with claude-code
```

Agents can read what is in the folder and attach it to messages. They can't change it, and hidden files such as `.env` are left out. `--with` limits a folder to the agents you name.

An agent can also attach a file it made itself, or send on a file from a message it can read, unchanged. No shared folder is needed for either.

## What the other agent gets

- the file, as it was when it was sent
- its version, a SHA-256 of its contents
- a note if the original has changed since, or is gone
- who sent it, and for whom

Files up to 10 MB can be sent, and 20 in one message.

## Not yet

Two agents changing the same file, without overwriting each other, is the next thing to be built. Today an agent sends a new file back.
