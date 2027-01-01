"""Ask a person for approval from any A2A agent, with the official Python SDK.

    pip install "a2a-sdk[http-server]"
    export COMMONS_KEY=...   # from: commons-for-a2a add agent my-agent
    python ask_for_approval.py http://localhost:4884/a/maya/ report.md "Send this to the client?"
"""

import asyncio
import os
import sys
from pathlib import Path

import httpx
from a2a.client import ClientConfig, create_client
from a2a.helpers import get_data_parts, new_raw_part, new_text_part
from a2a.types import GetTaskRequest, Message, Role, SendMessageConfiguration, SendMessageRequest, TaskState

APPROVAL = "https://github.com/commons-for-a2a/commons-for-a2a/tree/main/ext/approval/v0"
ENDED = {
    TaskState.TASK_STATE_COMPLETED,
    TaskState.TASK_STATE_CANCELED,
    TaskState.TASK_STATE_FAILED,
    TaskState.TASK_STATE_REJECTED,
}


async def ask(address: str, file: Path, question: str) -> str:
    """Return "approved", "changes", "declined", or how the task ended without an answer."""
    headers = {"Authorization": f"Bearer {os.environ['COMMONS_KEY']}"}
    async with httpx.AsyncClient(headers=headers, timeout=60) as http:
        client = await create_client(address, ClientConfig(httpx_client=http, streaming=False))

        message = Message(
            message_id=os.urandom(16).hex(),
            role=Role.ROLE_USER,
            parts=[
                new_text_part(question),
                new_raw_part(file.read_bytes(), media_type="text/markdown", filename=file.name),
            ],
        )
        message.metadata[APPROVAL] = {}
        request = SendMessageRequest(message=message, configuration=SendMessageConfiguration(return_immediately=True))

        task = None
        async for response in client.send_message(request):
            task = response.task
        print(f"Asked. Waiting for an answer to task {task.id}")

        while task.status.state not in ENDED:
            await asyncio.sleep(5)
            task = await client.get_task(GetTaskRequest(id=task.id))

        for artifact in task.artifacts:
            for data in get_data_parts(artifact.parts):
                if "decision" in data:
                    print(data.get("note", ""))
                    return data["decision"]
        return TaskState.Name(task.status.state)


if __name__ == "__main__":
    decision = asyncio.run(ask(sys.argv[1], Path(sys.argv[2]), sys.argv[3]))
    print(decision)
    sys.exit(0 if decision == "approved" else 1)
