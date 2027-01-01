import { type Commons, ENDED } from './commons.ts';
import { post } from './webhooks.ts';

const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 10;

export function notifyPeople(commons: Commons, options: { publicUrl: string; log?: (line: string) => void }): () => void {
  const sent = new Map<string, { count: number; until: number }>();
  const quiet = (key: string): boolean => {
    const now = Date.now();
    if (sent.size > 1000) for (const [k, v] of sent) if (v.until < now) sent.delete(k);
    const found = sent.get(key);
    if (!found || found.until < now) return sent.set(key, { count: 1, until: now + WINDOW_MS }), false;
    found.count += 1;
    return found.count > MAX_PER_WINDOW;
  };
  const tell = (name: string, from: string, about: string, line: string, path: string): void => {
    let to: string | null = null;
    try {
      const who = commons.participant(name);
      if (who.kind === 'person') to = who.notify;
    } catch {
      return;
    }
    if (!to || quiet(`${name}/${from}/${about}`)) return;
    const headers = { 'content-type': 'text/plain; charset=utf-8', title: 'Commons for A2A', click: `${options.publicUrl}${path}` };
    post(to, line, headers, { allowPrivate: true }).then(
      (status) => {
        if (status < 200 || status > 299) options.log?.(`the notification for ${name} was answered with ${status}`);
      },
      (error: Error) => options.log?.(`the notification for ${name} didn't go out: ${error.message}`),
    );
  };
  const title = (name: string): string => {
    try {
      return commons.participant(name).title;
    } catch {
      return name;
    }
  };
  const offArrival = commons.on('arrival', (task) => {
    if (task.state !== 'submitted') return;
    tell(task.recipient, task.sender, task.kind, task.kind === 'approval' ? `${title(task.sender)} is asking for your approval` : `${title(task.sender)} sent you a message`, `/t/${task.id}`);
  });
  const offAnswer = commons.on('task', (task) => {
    if (task.seenBySender || !(ENDED.includes(task.state) || task.state === 'input_required')) return;
    tell(task.sender, task.recipient, 'answer', task.state === 'input_required' ? `${title(task.recipient)} has a question for you` : `${title(task.recipient)} answered you`, `/t/${task.id}`);
  });
  const offSignIn = commons.onSignIn((name) => tell(name, name, 'sign-in', 'Somebody signed in as you on a new device', '/'));
  return () => {
    offArrival();
    offAnswer();
    offSignIn();
  };
}
