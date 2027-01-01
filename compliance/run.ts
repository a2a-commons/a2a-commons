import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { allow: { type: 'string', default: '' } } });
const [suite, python = 'python3'] = positionals;
const allowed = values.allow.split(',').filter(Boolean);
if (!suite) {
  console.error('Usage: node compliance/run.ts <folder of a2aproject/a2a-tck> [python] [--allow REQUIREMENT,…]');
  process.exit(2);
}
const PORT = 9999;
const WORKERS = availableParallelism();
const reports = mkdtempSync(join(tmpdir(), 'a2a-compliance-'));
const pytest = (args: string[]): Promise<{ code: number; out: string }> =>
  new Promise((done) =>
    execFile(
      python, ['-m', 'pytest', '-p', 'no:cacheprovider', '--tb=short', `--sut-host=http://localhost:${PORT}`, '--media-type-spec-version=1.0.1', ...args],
      { cwd: resolve(suite), maxBuffer: 64 * 1024 * 1024 },
      (error, out, err) => done({ code: error ? Number(error.code) : 0, out: out + err }),
    ),
  );

const agent = spawn(process.execPath, [join(import.meta.dirname, 'agent.ts')], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PORT: String(PORT) } });
await new Promise<void>((done, fail) => {
  agent.stdout.once('data', () => done());
  agent.once('exit', () => fail(new Error('The agent did not start.')));
});

interface Requirement {
  level: string;
  status: string;
  errors: string[];
}
const RANK = ['FAIL', 'PASS', 'SKIPPED', 'MANUAL', 'NOT TESTED'];
const found = new Map<string, Requirement>();
let problems = 0;
try {
  const { out } = await pytest(['tests/compatibility', '--transport=jsonrpc,http_json', '--collect-only', '-q']);
  const tests = out.split('\n').filter((line) => line.startsWith('tests/') && line.includes('::') && !/\[(.*-)?grpc\]$/.test(line) && !line.includes('compatibility/grpc/'));
  const passed = new Set<string>();
  const inParallel = async <T>(items: T[], work: (item: T, index: number) => Promise<void>): Promise<void> => {
    const queue = items.entries();
    await Promise.all(Array.from({ length: WORKERS }, async () => {
      for (const [index, item] of queue) await work(item, index);
    }));
  };
  const waits = (name: string): boolean => name.includes('test_multi_stream.py');
  const files = [...new Set(tests.filter((name) => !waits(name)).map((name) => name.split('::')[0]!))];
  await inParallel([...tests.filter(waits), ...files], async (file, index) => {
    const { out: said } = await pytest([file, '--transport=jsonrpc,http_json', '-q', '-rp', `--compatibility-report=${join(reports, `file-${index}`)}`]);
    for (const [, name] of said.matchAll(/^PASSED (\S+)/gm)) passed.add(name!);
    rmSync(join(reports, `file-${index}.html`), { force: true });
  });
  const rest = tests.filter((name) => !passed.has(name));
  console.log(`${tests.length} checks: ${passed.size} passed in shared sessions, ${rest.length} now run again in a session of their own`);
  await inParallel(rest, async (name, index) => {
    const { code, out: said } = await pytest([name, '--transport=jsonrpc,http_json', '-q', `--compatibility-report=${join(reports, `own-${index}`)}`]);
    if (code === 0) return;
    problems += 1;
    console.log(`FAILED ${name}\n${said.split('\n').filter((line) => line.startsWith('E  ')).slice(0, 3).join('\n')}`);
  });
  for (const file of readdirSync(reports).filter((name) => name.endsWith('.json')).sort()) {
    const own = file.startsWith('own-');
    const { per_requirement } = JSON.parse(readFileSync(join(reports, file), 'utf8')) as { per_requirement: Record<string, Requirement> };
    for (const [id, next] of Object.entries(per_requirement)) {
      const before = found.get(id);
      if (!own && next.status === 'FAIL') continue;
      if (!before || RANK.indexOf(next.status) < RANK.indexOf(before.status)) found.set(id, next);
    }
  }
} finally {
  agent.kill();
  rmSync(reports, { recursive: true, force: true });
}

for (const status of RANK) {
  const ids = [...found].filter(([, r]) => r.status === status);
  if (!ids.length) continue;
  console.log(`${status}: ${ids.length}`);
  if (status !== 'PASS') console.log(`  ${ids.map(([id]) => id).sort().join(', ')}`);
}
const failed = [...found].filter(([, r]) => r.status === 'FAIL').map(([id]) => id);
const surprises = failed.filter((id) => !allowed.includes(id));
console.log(`${problems} checks failed`);
if (surprises.length || (problems > 0 && !failed.length) || ![...found.values()].some((r) => r.status === 'PASS')) process.exitCode = 1;
