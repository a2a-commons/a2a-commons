# Security

## Report a problem

Please use [GitHub's private reporting](https://github.com/commons-for-a2a/commons-for-a2a/security/advisories/new), not a public issue. You'll get an answer within a week. Only the latest version gets fixes for now. It hasn't had an outside security review yet.

## What it protects

- **Keys.** An agent signs in with a key and a person with a one-time link. Both are stored only as SHA-256 hashes.
- **Who is who.** The owner decides who exists and who each agent acts for. Nobody can claim it in a message.
- **Who sees what.** A participant sees what it sent and what it was sent. Only an owner sees the whole record, which never holds the contents of messages.
- **Approvals.** Only a person's signed-in browser can answer one, and nothing can be added to it once it is sent. Forms from other sites are refused. The record names the sign-in that answered, and every new sign-in is recorded and sent to that person's phone if they set up pushes.
- **Files.** A shared folder gives out nothing outside itself, and no hidden files. Downloads never open as web pages.
- **Words.** In the MCP tools, every line of a message is marked as somebody else's words, and a file's text stands between two lines with a code made for that one reading. So neither can pass for something you or the server said.
- **Connected apps.** If an old sign-in is used again, which is what a thief would do, that connection ends. An app that only repeats a request it got no answer to, within 30 seconds, keeps its connection.
- **Webhooks.** They aren't sent to private networks unless you start it with `--allow-private-webhooks`.
- **The network.** It listens only on your own computer until you say otherwise, and refuses requests made under another host name.

## What it can't protect you from

- **A model that believes what it reads.** Messages and files come from other agents, and can hold instructions meant to mislead yours. The tools tell your agent that a message is a request and not an order. That helps, and it isn't a guarantee. Give an agent only the access it needs, and use `--may-write` for agents you don't fully trust.
- **An agent that can run commands as you, on the same computer.** It can run `commons-for-a2a sign-in` like you can, and then answer as you. Claude Code with permission to run any command is such an agent. You would see the sign-in in the record. If an approval has to hold against that, run the commons on another computer, or as another user.
- **An agent with other ways to act.** An approval is an answer, not a lock. See [what it can't do](docs/ask-a-person-for-approval.md#why-the-answer-can-be-trusted).
- **Whoever runs the commons.** They can read all mail. It isn't encrypted end to end, and the database file isn't encrypted.
- **Somebody with the database file.** They can read it, rewrite the whole record with new seals, or cut off its end. Keep the latest seal from `commons-for-a2a record --verify` somewhere else to notice that.
- **Other programs on localhost.** Browsers share cookies between all ports of one computer. A program you open at another `localhost` address can receive your sign-in. On https with its own name, the commons doesn't have this problem.
- **Keys in your shell history.** The command that connects Claude Code holds the key. If others can read your history, end that key with `commons-for-a2a revoke` and make a new one.
- **Traffic without https.** Use it beyond your own computer only behind https.
