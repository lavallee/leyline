#!/usr/bin/env node
// The reference runner for docs/dispatch.md: each job runs one configured command (a coding
// agent's CLI, say) with the job's brief on stdin, in the job's `where.root`, and is kept in a
// folder of its own under the state directory: what it was given, what it printed, how it
// ended. Both come from the environment the host starts this with, never from a job:
//
//   DISPATCH_RUNNER_COMMAND  the command, as a JSON array: ["codex","exec","--full-auto","-"]
//   DISPATCH_RUNNER_STATE    where jobs are kept (default ~/.local/state/dispatch-runner)
//
// Operations: submit, status, cancel (the contract), doctor (read-only diagnostics), and run,
// which this runner starts for itself in the background so that submit can answer at once.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION } from '../server/package-info.mjs';

const USAGE = `Usage: leyline-runner-command <submit|status|cancel|doctor>
       leyline-runner-command doctor [--json]
       leyline-runner-command [--help | -h | --version | -v]

Reference dispatch runner (see docs/dispatch.md).
Reads one JSON object from stdin and writes one JSON response to stdout
(except doctor, which checks configuration without reading stdin).

Operations:
  submit    Queue and start a v1 job ({ v: 1, key, brief, ... }) on stdin
  status    Return current status for { id } on stdin
  cancel    Cancel a queued or running job for { id } on stdin
  doctor    Read-only check of runner environment and configuration (--json)

Environment:
  DISPATCH_RUNNER_COMMAND  JSON array of command + args, e.g. ["codex","exec","--full-auto","-"]
  DISPATCH_RUNNER_STATE    Job state directory (default: ~/.local/state/dispatch-runner)
`;

export function parseProcStatState(statText) {
  if (typeof statText !== 'string') return null;
  const close = statText.lastIndexOf(')');
  if (close === -1) return null;
  const match = statText.slice(close + 1).match(/^\s*(\S)/);
  return match ? match[1] : null;
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (err) { if (err?.code !== 'EPERM') return false; }
  if (process.platform === 'linux') {
    try {
      const state = parseProcStatState(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (state === 'Z' || state === 'X') return false;
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ESRCH') return false;
    }
  }
  return true;
}

export function resolveExecutable(file, env = process.env) {
  if (typeof file !== 'string' || !file) return { ok: false, message: 'Command executable is empty.' };
  const hasSep = file.includes('/') || (path.sep !== '/' && file.includes(path.sep));
  if (hasSep) {
    const candidate = path.resolve(file);
    let st;
    try { st = statSync(candidate); } catch { return { ok: false, message: 'Configured command executable does not exist.' }; }
    if (!st.isFile()) return { ok: false, message: 'Configured command path is not a file.' };
    try { accessSync(candidate, constants.X_OK); } catch { return { ok: false, message: 'Configured command is not executable.' }; }
    return { ok: true, resolved: candidate };
  }
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, file);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return { ok: true, resolved: candidate };
      }
    } catch { /* keep searching */ }
  }
  return { ok: false, message: 'Configured command executable was not found on PATH.' };
}

function checkCommand(env) {
  const raw = env.DISPATCH_RUNNER_COMMAND;
  if (!raw) return { ok: false, configured: false, message: 'DISPATCH_RUNNER_COMMAND is not set.' };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, configured: true, message: 'DISPATCH_RUNNER_COMMAND is not valid JSON.' }; }
  if (!Array.isArray(parsed) || !parsed.length || parsed.some(p => typeof p !== 'string' || !p)) {
    return { ok: false, configured: true, message: 'DISPATCH_RUNNER_COMMAND must be a JSON array of non-empty strings.' };
  }
  const resolved = resolveExecutable(parsed[0], env);
  if (!resolved.ok) return { ok: false, configured: true, argCount: parsed.length - 1, message: resolved.message };
  return { ok: true, configured: true, argCount: parsed.length - 1, resolved: resolved.resolved, message: 'Command executable is resolvable and executable.' };
}

function checkState(env) {
  const statePath = env.DISPATCH_RUNNER_STATE || path.join(os.homedir(), '.local/state/dispatch-runner');
  const source = env.DISPATCH_RUNNER_STATE ? 'env' : 'default';
  if (existsSync(statePath)) {
    let st;
    try { st = statSync(statePath); } catch { return { ok: false, path: statePath, source, exists: true, writable: false, message: 'State path cannot be inspected.' }; }
    if (!st.isDirectory()) return { ok: false, path: statePath, source, exists: true, writable: false, message: 'State path exists but is not a directory.' };
    try {
      accessSync(statePath, constants.R_OK | constants.W_OK | constants.X_OK);
      return { ok: true, path: statePath, source, exists: true, writable: true, message: 'State directory exists and is writable.' };
    } catch {
      return { ok: false, path: statePath, source, exists: true, writable: false, message: 'State directory is not writable.' };
    }
  }
  let cur = path.dirname(path.resolve(statePath));
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    if (!statSync(cur).isDirectory()) {
      return { ok: false, path: statePath, source, exists: false, writable: false, checkedAncestor: cur, message: 'An ancestor of the state path is not a directory.' };
    }
    accessSync(cur, constants.W_OK | constants.X_OK);
    return { ok: true, path: statePath, source, exists: false, writable: true, checkedAncestor: cur, message: 'State directory does not exist yet; nearest existing ancestor is writable.' };
  } catch {
    return { ok: false, path: statePath, source, exists: false, writable: false, checkedAncestor: cur, message: 'State directory does not exist and nearest existing ancestor is not writable.' };
  }
}

export function runDoctor(env = process.env) {
  const nodeVersion = process.versions.node;
  const major = Number(nodeVersion.split('.')[0]);
  const nodeOk = Number.isInteger(major) && major >= 22;
  const node = {
    ok: nodeOk,
    version: nodeVersion,
    required: '>=22',
    message: nodeOk ? 'Node version meets requirement.' : `Node >=22 is required (found ${nodeVersion}).`,
  };
  const runner = { ok: typeof PACKAGE_VERSION === 'string' && PACKAGE_VERSION.length > 0, version: PACKAGE_VERSION };
  const cmd = checkCommand(env);
  const state = checkState(env);
  return {
    ok: node.ok && runner.ok && cmd.ok && state.ok,
    runnerVersion: PACKAGE_VERSION,
    nodeVersion,
    checks: { node, runner, command: cmd, state },
  };
}

function formatDoctorText(report) {
  const { node, runner, command: cmd, state } = report.checks;
  const lines = [
    `runner: ${runner.ok ? 'ok' : 'FAIL'} (${runner.version})`,
    `node: ${node.ok ? 'ok' : 'FAIL'} (v${node.version}, requires ${node.required})`,
    `command: ${cmd.ok ? `ok (${cmd.resolved}, ${cmd.argCount} arg${cmd.argCount === 1 ? '' : 's'})` : `FAIL (${cmd.message})`}`,
    `state: ${state.ok ? `ok (${state.path}, ${state.exists ? 'exists' : 'not yet created'}, writable)` : `FAIL (${state.path}: ${state.message})`}`,
  ];
  return `${lines.join('\n')}\n`;
}

function main() {
  const STATE = process.env.DISPATCH_RUNNER_STATE || path.join(os.homedir(), '.local/state/dispatch-runner');
  const operation = process.argv[2];

  if (operation === '--help' || operation === '-h' || operation === 'help') {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (operation === '--version' || operation === '-v') {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    process.exit(0);
  }

  const fail = message => { process.stderr.write(`${message}\n`); process.exit(1); };
  const answer = value => { process.stdout.write(`${JSON.stringify(value)}\n`); };
  const folder = id => path.join(STATE, 'jobs', id);
  const read = (id, name) => { try { return JSON.parse(readFileSync(path.join(folder(id), name), 'utf8')); } catch { return null; } };
  const write = (id, name, value) => { const file = path.join(folder(id), name); writeFileSync(`${file}.tmp`, JSON.stringify(value)); renameSync(`${file}.tmp`, file); };
  const input = () => { try { return JSON.parse(readFileSync(0, 'utf8')); } catch { fail('Give one JSON object on stdin.'); } };
  const idOf = given => typeof given === 'string' && /^[a-f0-9]{24}$/.test(given) ? given : fail('There is no such job.');

  function command() {
    let parsed;
    try { parsed = JSON.parse(process.env.DISPATCH_RUNNER_COMMAND || ''); } catch { fail('Set DISPATCH_RUNNER_COMMAND to the command to run, as a JSON array.'); }
    if (!Array.isArray(parsed) || !parsed.length || parsed.some(p => typeof p !== 'string' || !p)) fail('DISPATCH_RUNNER_COMMAND must be a JSON array of strings.');
    return parsed;
  }

  /** What the job's command is told: the brief, where it came from, and where it may work. */
  function prompt(job) {
    const lines = [job.title ? `# ${job.title}` : '', job.brief || ''];
    if (job.from?.quote) lines.push('', `It was sent from ${job.from.document || 'a document'}${job.from.file ? ` (${job.from.file})` : ''}, about this passage:`, '', job.from.quote.split('\n').map(l => `> ${l}`).join('\n'));
    if (job.where?.paths?.length) lines.push('', `Work only in: ${job.where.paths.join(', ')}.`);
    lines.push('', 'When you finish, end with a short account of what you did and anything a person must check.');
    return lines.filter((l, i) => l || i).join('\n');
  }

  function endedStatus(id, base, ended) {
    let output = '';
    try { output = readFileSync(path.join(folder(id), 'output.log'), 'utf8'); } catch { /* nothing printed */ }
    const tail = output.trim().split(/\n\s*\n/).at(-1)?.trim().slice(-2000) || '';
    return ended.code === 0
      ? { ...base, status: 'done', summary: tail.slice(0, 300) || 'Done.', result: { message: tail || 'The command finished without output.' } }
      : { ...base, status: 'failed', summary: `The command ended with exit ${ended.code}${ended.signal ? ` (${ended.signal})` : ''}.`, result: { message: output.trim().split('\n').slice(-20).join('\n').slice(-2000) } };
  }

  /** Where a job is, from its folder. */
  function status(id) {
    const job = read(id, 'job.json');
    if (!job) fail('There is no such job.');
    const ended = read(id, 'exit.json'), run = read(id, 'run.json');
    const base = { id, ...(job.link ? { link: job.link } : {}) };
    if (read(id, 'cancelled.json')) return { ...base, status: 'cancelled', summary: 'Cancelled.' };
    if (ended) return endedStatus(id, base, ended);
    if (run && !alive(run.pid)) {
      if (run.runnerPid && alive(run.runnerPid)) return { ...base, status: 'running' };
      const finalEnded = read(id, 'exit.json');
      if (finalEnded) return endedStatus(id, base, finalEnded);
      return { ...base, status: 'failed', summary: 'The command stopped without saying how it ended.' };
    }
    return { ...base, status: run ? 'running' : 'queued' };
  }

  if (operation === 'doctor') {
    const args = process.argv.slice(3);
    const asJson = args.includes('--json');
    const unknown = args.filter(arg => arg !== '--json');
    if (unknown.length) fail(`Unknown doctor option: ${unknown[0]}`);
    const report = runDoctor(process.env);
    process.stdout.write(asJson ? `${JSON.stringify(report)}\n` : formatDoctorText(report));
    process.exit(report.ok ? 0 : 1);
  } else if (operation === 'submit') {
    const job = input();
    if (job.v !== 1) fail('This runner speaks version 1 of the contract.');
    if (typeof job.key !== 'string' || !job.key || typeof job.brief !== 'string') fail('A job needs a key and a brief.');
    command();   // refuse at once, not in the background, when the command is not set
    const id = createHash('sha256').update(job.key).digest('hex').slice(0, 24);
    // The same key again is the same job.
    if (!existsSync(path.join(folder(id), 'job.json'))) {
      mkdirSync(folder(id), { recursive: true, mode: 0o700 });
      write(id, 'job.json', { key: job.key, title: job.title, brief: job.brief, from: job.from || {}, where: job.where || {}, by: job.by, at: new Date().toISOString() });
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'run', id], { detached: true, stdio: 'ignore', env: process.env });
      child.unref();
    }
    answer(status(id));
  } else if (operation === 'status') {
    answer(status(idOf(input().id)));
  } else if (operation === 'cancel') {
    const id = idOf(input().id), run = read(id, 'run.json');
    if (!read(id, 'job.json')) fail('There is no such job.');
    if (!read(id, 'exit.json')) {
      write(id, 'cancelled.json', { at: new Date().toISOString() });
      if (run && alive(run.pid)) try { process.kill(-run.pid, 'SIGTERM'); } catch { try { process.kill(run.pid, 'SIGTERM'); } catch { /* gone */ } }
    }
    answer(status(id));
  } else if (operation === 'run') {
    const id = idOf(process.argv[3]), job = read(id, 'job.json');
    if (!job || read(id, 'run.json')) process.exit(0);
    const [file, ...args] = command();
    const cwd = typeof job.where?.root === 'string' && existsSync(job.where.root) ? job.where.root : folder(id);
    const log = openSync(path.join(folder(id), 'output.log'), 'a', 0o600);
    const child = spawn(file, args, { cwd, stdio: ['pipe', log, log], detached: true, env: process.env });
    write(id, 'run.json', { pid: child.pid, runnerPid: process.pid, cwd, at: new Date().toISOString() });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt(job));
    child.on('error', error => { write(id, 'exit.json', { code: 127, error: error.message, at: new Date().toISOString() }); });
    child.on('exit', (code, signal) => { if (!existsSync(path.join(folder(id), 'exit.json'))) write(id, 'exit.json', { code: code ?? 1, signal, at: new Date().toISOString() }); });
  } else fail(`This runner knows submit, status, cancel and doctor, not ${operation || 'nothing'}.`);
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMain()) main();
