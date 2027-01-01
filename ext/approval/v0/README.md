# Approval, v0

An A2A extension for asking a person to approve something. Status: draft.

**URI:** `https://github.com/commons-for-a2a/commons-for-a2a/tree/main/ext/approval/v0`

An agent declares this extension when its address belongs to a person who can be asked.

## Asking

Add the URI to the message's `metadata`, with an empty object:

```json
{
  "message": {
    "messageId": "5f1c…",
    "role": "ROLE_USER",
    "parts": [
      { "text": "Send this to the client?" },
      { "raw": "IyBSZXBvcnQ=", "filename": "report.md", "mediaType": "text/markdown" }
    ],
    "metadata": { "https://github.com/commons-for-a2a/commons-for-a2a/tree/main/ext/approval/v0": {} }
  },
  "configuration": { "returnImmediately": true }
}
```

Naming the URI in the message's `extensions` has the same effect. Attach exactly what would be approved.

## The answer

The task ends in `TASK_STATE_COMPLETED`, with one artifact holding a data part:

```json
{ "data": { "decision": "changes", "note": "Shorter, please" } }
```

| `decision` | Meaning |
|---|---|
| `approved` | Yes, to exactly what was sent |
| `changes` | Not yet. `note` says what should change. Ask again with the new version. |
| `declined` | No |

## Rules

- `TASK_STATE_COMPLETED` means the question was answered. It doesn't mean yes. Read `decision`.
- Nothing is added to an approval after it is sent. A follow-up to its task is refused.
- A missing, late or unreadable answer is not a yes.
- Whoever implements this has to make sure that only the person can answer. An agent acting for them can't.
