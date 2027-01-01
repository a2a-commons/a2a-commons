# Attribution, v0

An A2A extension that says who a task is from, for whom, and which version of each file it carries. Status: draft.

**URI:** `https://github.com/commons-for-a2a/commons-for-a2a/tree/main/ext/attribution/v0`

## On a task

```json
"metadata": {
  "https://github.com/commons-for-a2a/commons-for-a2a/tree/main/ext/attribution/v0": {
    "from": "claude-code",
    "onBehalfOf": "maya",
    "to": "jon"
  }
}
```

`from` is the signed-in sender. `onBehalfOf` is the person they act for, or `null`. The server sets both. What a message claims about itself is never used.

## On a file part

```json
"metadata": {
  "https://github.com/commons-for-a2a/commons-for-a2a/tree/main/ext/attribution/v0": {
    "sha256": "7d56a2736e6b…",
    "size": 276
  }
}
```

`sha256` is of the file's contents, so two parts with the same value carry the same file.
