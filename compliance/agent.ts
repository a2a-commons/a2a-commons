import { createServer, request } from 'node:http';
import { Commons, type PartIn, type Task } from '../src/commons.ts';
import { serve } from '../src/server.ts';

const PORT = Number(process.env['PORT'] ?? 9999);
const commons = new Commons({ path: ':memory:' });
commons.addParticipant({ name: 'maker', kind: 'person', owner: true });
commons.addParticipant({ name: 'tck', kind: 'agent', title: 'Compliance agent', about: 'Acts out the scenarios of the A2A compliance suite.', actsFor: 'maker' });
commons.addParticipant({ name: 'suite', kind: 'agent', title: 'Compliance suite', actsFor: 'maker' });
const key = commons.issue('suite', 'key').secret;
const running = await serve({ commons, port: 0, publicUrl: `http://localhost:${PORT}`, blockingMs: 2000, allowPrivateWebhooks: true });

const text = (value: string): PartIn => ({ type: 'text', text: value });
const file: PartIn = { type: 'file', name: 'output.txt', mediaType: 'text/plain', data: Buffer.from('File from TCK') };
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function act(task: Task): Promise<void> {
  const id = task.messages.findLast((m) => m.author === 'suite')!.messageId;
  const starts = (...prefixes: string[]): boolean => prefixes.some((prefix) => id.startsWith(prefix));
  const finish = (title: string, ...parts: PartIn[]): void => void commons.reply({ taskId: task.id, by: 'tck', results: [{ title, parts }] });
  await wait(30);
  if (starts('tck-input-required')) return void commons.reply({ taskId: task.id, by: 'tck', outcome: 'question', text: 'What next?' });
  if (starts('tck-reject-task')) return void commons.reply({ taskId: task.id, by: 'tck', outcome: 'declined', text: 'rejected' });
  if (starts('tck-artifact-text')) return finish('text', text('Generated text content'));
  if (starts('tck-artifact-file-url')) return finish('link', { type: 'link', url: 'https://example.com/output.txt', name: 'output.txt', mediaType: 'text/plain' });
  if (starts('tck-artifact-file')) return finish('file', file);
  if (starts('tck-artifact-data')) return finish('data', { type: 'data', data: { key: 'value', count: 42 } });
  if (starts('tck-stream', 'test-resubscribe')) {
    commons.take(task.id, 'tck');
    await wait(starts('test-resubscribe') ? 4000 : 50);
    if (starts('tck-stream-artifact-file')) return finish('file', file);
    if (starts('tck-stream-artifact-chunked')) return finish('text', text('chunk-1 chunk-2'));
    return finish('text', text(starts('tck-stream-artifact-text') ? 'Streamed text content' : 'Stream hello from TCK'));
  }
  commons.reply({ taskId: task.id, by: 'tck', text: 'Hello from TCK' });
}
commons.on('arrival', (task) => void act(task).catch((error: Error) => console.error(task.messages[0]?.messageId, error.message)));

createServer((req, res) => {
  const path = req.url === '/.well-known/agent-card.json' ? '/a/tck/.well-known/agent-card.json' : req.url!;
  const onward = request(
    { host: '127.0.0.1', port: running.port, method: req.method, path, headers: { ...req.headers, authorization: `Bearer ${key}` } },
    (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    },
  );
  onward.on('error', () => res.destroy());
  res.on('close', () => onward.destroy());
  req.pipe(onward);
}).listen(PORT, () => console.log(`ready on ${PORT}`));
