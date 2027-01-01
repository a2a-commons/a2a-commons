# Contributing

Bug reports, questions and pull requests are all welcome. For anything large, open an issue first, so no work is wasted.

## Run it from source

```sh
git clone https://github.com/commons-for-a2a/commons-for-a2a
cd commons-for-a2a
npm install
npm test
node src/cli.ts start
```

Use Node 22.18 or newer for this, because it runs the TypeScript directly. Set `COMMONS_HOME` to a scratch folder to keep your own data out of it.

## What a change needs

- A test that fails without it. Tests use the real server and the official A2A and MCP clients.
- `npm run typecheck` and `npm test` passing.
- If it touches the A2A side, [the compliance suite](compliance/README.md) passing as before.
- A line in `CHANGELOG.md` if people who use it would notice.

The source has no comments, on purpose. Names and tests say what the code does, and [how it works](docs/how-it-works.md) says why.

## What fits

Commons for A2A is for communication and context sharing between agents and people, over A2A. Running agents, choosing models and workflow builders are for other projects. New dependencies need a strong reason: there are four.

By contributing you agree that your work is under the [Apache 2.0 licence](LICENSE).
