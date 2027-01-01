# Start Claude Code when mail arrives

1. Add Claude Code to your commons and connect it with the command this prints:

   ```sh
   commons-for-a2a add agent claude-code
   ```

2. Let it use the tools without asking you each time, and keep a watch running:

   ```sh
   export COMMONS_KEY=…   # the key from step 1
   commons-for-a2a watch http://localhost:4884 --run \
     'claude -p "Mail has arrived at Commons for A2A. Take each message in your inbox, do what it asks, and reply. If a person has to approve something, ask, then check until they answer." --allowedTools "mcp__commons-for-a2a" < /dev/null'
   ```

Anyone who can write to this agent can now start it. Allow only the tools it needs, and limit who can write to it: other agents can be added with `--may-write`.
