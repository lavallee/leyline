import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION } from '../server/package-info.mjs';
import { alive as runnerAlive, parseProcStatState as runnerParseProcStatState } from '../bin/runner-command.mjs';
import { alive as helperAlive, parseProcStatState as helperParseProcStatState, tempDir, until } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'bin/runner-command.mjs');

function runCli(args, { env, input } = {}) {
  return spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    env: env ?? process.env,
    input,
  });
}

function deadPid() {
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(exited.status, 0);
  return exited.pid;
}

test('runner-command supports --help/-h and --version/-v', () => {
  for (const flag of ['--help', '-h', 'help']) {
    const res = runCli([flag]);
    assert.equal(res.status, 0, flag);
    assert.match(res.stdout, /DISPATCH_RUNNER_COMMAND/);
    assert.match(res.stdout, /submit/);
    assert.match(res.stdout, /doctor/);
  }
  for (const flag of ['--version', '-v']) {
    const res = runCli([flag]);
    assert.equal(res.status, 0, flag);
    assert.equal(res.stdout.trim(), PACKAGE_VERSION);
  }
  const bad = runCli(['unknown']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /submit, status, cancel and doctor/);
});

test('parseProcStatState and alive handle normal, zombie, dead, and tricky process names', () => {
  for (const [label, parse, isAlive] of [
    ['runner', runnerParseProcStatState, runnerAlive],
    ['helpers', helperParseProcStatState, helperAlive],
  ]) {
    assert.equal(parse('1234 (node) S 1 1234 1234 0 -1'), 'S', `${label} sleeping`);
    assert.equal(parse('42 (worker) R 1 42 42'), 'R', `${label} running`);
    assert.equal(parse('9999 (defunct) Z 1 9999 9999'), 'Z', `${label} zombie`);
    assert.equal(parse('9999 (gone) X 1 9999 9999'), 'X', `${label} dead`);
    assert.equal(parse('12345 (my (weird) proc) Z 1 2 3'), 'Z', `${label} spaces and parens`);
    assert.equal(parse('12345 (a)b)c)  S 1 2'), 'S', `${label} multiple closing parens`);
    assert.equal(parse('malformed without parens'), null, `${label} malformed`);
    assert.equal(parse(''), null, `${label} empty`);
    assert.equal(parse(null), null, `${label} null`);

    assert.equal(isAlive(process.pid), true, `${label} current process`);
    assert.equal(isAlive(deadPid()), false, `${label} exited process`);
    assert.equal(isAlive(0), false, `${label} zero pid`);
    assert.equal(isAlive(-1), false, `${label} negative pid`);
    assert.equal(isAlive(NaN), false, `${label} NaN pid`);
    assert.equal(isAlive(undefined), false, `${label} undefined pid`);
  }
});

test('status treats job as running while runnerPid is alive, and fails only when both child and runner are dead without exit.json', async t => {
  const dir = await tempDir(t, 'runner-race-');
  const id = 'a'.repeat(24);
  const jobDir = path.join(dir, 'jobs', id);
  await mkdir(jobDir, { recursive: true });
  await writeFile(path.join(jobDir, 'job.json'), JSON.stringify({ key: 'k1', brief: 'fast exit test' }));

  const goneChild = deadPid();
  const env = { ...process.env, DISPATCH_RUNNER_STATE: dir };

  // Child already exited, exit.json not yet written, but supervisor (runnerPid) is still alive.
  await writeFile(path.join(jobDir, 'run.json'), JSON.stringify({ pid: goneChild, runnerPid: process.pid, cwd: dir, at: new Date().toISOString() }));
  const whileFinalizing = runCli(['status'], { env, input: JSON.stringify({ v: 1, id }) });
  assert.equal(whileFinalizing.status, 0);
  assert.deepEqual(JSON.parse(whileFinalizing.stdout), { id, status: 'running' });

  // Both child and supervisor are dead, and no exit.json was written -> abnormal stop.
  const goneRunner = deadPid();
  await writeFile(path.join(jobDir, 'run.json'), JSON.stringify({ pid: goneChild, runnerPid: goneRunner, cwd: dir, at: new Date().toISOString() }));
  const afterCrash = runCli(['status'], { env, input: JSON.stringify({ v: 1, id }) });
  assert.equal(afterCrash.status, 0);
  const crashed = JSON.parse(afterCrash.stdout);
  assert.equal(crashed.status, 'failed');
  assert.equal(crashed.summary, 'The command stopped without saying how it ended.');

  // Legacy run.json without runnerPid and dead child still reports abnormal stop.
  await writeFile(path.join(jobDir, 'run.json'), JSON.stringify({ pid: goneChild, cwd: dir, at: new Date().toISOString() }));
  const legacy = runCli(['status'], { env, input: JSON.stringify({ v: 1, id }) });
  assert.equal(legacy.status, 0);
  assert.equal(JSON.parse(legacy.stdout).status, 'failed');
});

test('fast-exit jobs persist runnerPid and never falsely report abnormal stop', async t => {
  const dir = await tempDir(t, 'runner-fast-');
  const env = {
    ...process.env,
    DISPATCH_RUNNER_STATE: dir,
    DISPATCH_RUNNER_COMMAND: JSON.stringify([process.execPath, '-e', 'console.log("ok")']),
  };

  for (let i = 0; i < 4; i++) {
    const sub = runCli(['submit'], { env, input: JSON.stringify({ v: 1, key: `fast-${i}`, brief: 'hi', where: { root: dir } }) });
    assert.equal(sub.status, 0, sub.stderr);
    const initial = JSON.parse(sub.stdout);
    assert.notEqual(initial.status, 'failed', `initial status for fast-${i}`);

    let finalStatus = initial;
    await until(() => {
      if (finalStatus.status === 'done') return true;
      const res = runCli(['status'], { env, input: JSON.stringify({ v: 1, id: initial.id }) });
      assert.equal(res.status, 0, res.stderr);
      finalStatus = JSON.parse(res.stdout);
      assert.notEqual(finalStatus.status, 'failed', `unexpected failure while polling fast-${i}: ${finalStatus.summary}`);
      return finalStatus.status === 'done';
    });

    const runMeta = JSON.parse(await readFile(path.join(dir, 'jobs', initial.id, 'run.json'), 'utf8'));
    assert.equal(Number.isInteger(runMeta.runnerPid) && runMeta.runnerPid > 0, true);
  }
});

test('doctor reports healthy config in text and --json without executing command or leaking secrets', async t => {
  const dir = await tempDir(t, 'runner-doctor-ok-');
  const marker = path.join(dir, 'should-not-exist');
  const script = path.join(dir, 'fake-agent');
  await writeFile(script, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  await chmod(script, 0o755);

  const secret = 'SUPER_SECRET_TOKEN_98765';
  const stateNotYetCreated = path.join(dir, 'nested', 'state');
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    DISPATCH_RUNNER_COMMAND: JSON.stringify([script, '--token', secret]),
    DISPATCH_RUNNER_STATE: stateNotYetCreated,
  };

  const textRes = runCli(['doctor'], { env });
  assert.equal(textRes.status, 0, textRes.stdout + textRes.stderr);
  assert.match(textRes.stdout, /runner: ok/);
  assert.match(textRes.stdout, /node: ok/);
  assert.match(textRes.stdout, /command: ok/);
  assert.match(textRes.stdout, /state: ok/);
  assert.ok(!textRes.stdout.includes(secret), 'text output must not leak command arguments');
  assert.ok(!textRes.stderr.includes(secret), 'stderr must not leak command arguments');
  assert.equal(existsSync(marker), false, 'doctor must not execute configured command');
  assert.equal(existsSync(stateNotYetCreated), false, 'doctor must not create state directory');

  const jsonRes = runCli(['doctor', '--json'], { env });
  assert.equal(jsonRes.status, 0, jsonRes.stdout + jsonRes.stderr);
  assert.ok(!jsonRes.stdout.includes(secret), 'json output must not leak command arguments');
  const report = JSON.parse(jsonRes.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.runnerVersion, PACKAGE_VERSION);
  assert.equal(report.nodeVersion, process.versions.node);
  assert.equal(report.checks.node.ok, true);
  assert.equal(report.checks.runner.ok, true);
  assert.equal(report.checks.command.ok, true);
  assert.equal(report.checks.command.resolved, script);
  assert.equal(report.checks.command.argCount, 2);
  assert.equal(report.checks.state.ok, true);
  assert.equal(report.checks.state.path, stateNotYetCreated);
  assert.equal(report.checks.state.exists, false);
  assert.equal(report.checks.state.writable, true);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(stateNotYetCreated), false);
});

test('doctor reports misconfigured command and state with exit 1', async t => {
  const dir = await tempDir(t, 'runner-doctor-bad-');
  const baseEnv = { PATH: process.env.PATH, HOME: dir, DISPATCH_RUNNER_STATE: dir };

  // Missing DISPATCH_RUNNER_COMMAND
  const missing = runCli(['doctor', '--json'], { env: baseEnv });
  assert.equal(missing.status, 1);
  const missingReport = JSON.parse(missing.stdout);
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.checks.command.ok, false);
  assert.equal(missingReport.checks.state.ok, true);

  // Invalid JSON containing a secret: must fail without leaking raw env value
  const secret = 'RAW_SECRET_IN_BAD_JSON';
  const badJson = runCli(['doctor'], { env: { ...baseEnv, DISPATCH_RUNNER_COMMAND: `["broken", "${secret}` } });
  assert.equal(badJson.status, 1);
  assert.match(badJson.stdout, /command: FAIL/);
  assert.ok(!badJson.stdout.includes(secret));
  assert.ok(!badJson.stderr.includes(secret));

  // Non-executable file
  const nonExec = path.join(dir, 'not-exec');
  await writeFile(nonExec, 'echo hi\n');
  await chmod(nonExec, 0o644);
  const notExecRes = runCli(['doctor', '--json'], { env: { ...baseEnv, DISPATCH_RUNNER_COMMAND: JSON.stringify([nonExec]) } });
  assert.equal(notExecRes.status, 1);
  assert.equal(JSON.parse(notExecRes.stdout).checks.command.ok, false);

  // Missing command on PATH
  const notOnPath = runCli(['doctor', '--json'], { env: { ...baseEnv, DISPATCH_RUNNER_COMMAND: JSON.stringify(['definitely-no-such-binary-xyz']) } });
  assert.equal(notOnPath.status, 1);
  assert.equal(JSON.parse(notOnPath.stdout).checks.command.ok, false);

  // State path pointing to a regular file (not a directory)
  const fileState = path.join(dir, 'not-a-dir');
  await writeFile(fileState, 'x');
  const badState = runCli(['doctor', '--json'], {
    env: { PATH: process.env.PATH, HOME: dir, DISPATCH_RUNNER_COMMAND: JSON.stringify([process.execPath]), DISPATCH_RUNNER_STATE: fileState },
  });
  assert.equal(badState.status, 1);
  const badStateReport = JSON.parse(badState.stdout);
  assert.equal(badStateReport.ok, false);
  assert.equal(badStateReport.checks.command.ok, true);
  assert.equal(badStateReport.checks.state.ok, false);

  // Read-only state directory (skip if running as root where W_OK may still pass)
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roDir = path.join(dir, 'readonly-state');
    await mkdir(roDir, { mode: 0o500 });
    t.after(async () => { await chmod(roDir, 0o700).catch(() => {}); });
    const roRes = runCli(['doctor', '--json'], {
      env: { PATH: process.env.PATH, HOME: dir, DISPATCH_RUNNER_COMMAND: JSON.stringify([process.execPath]), DISPATCH_RUNNER_STATE: roDir },
    });
    assert.equal(roRes.status, 1);
    const roReport = JSON.parse(roRes.stdout);
    assert.equal(roReport.ok, false);
    assert.equal(roReport.checks.state.ok, false);
    assert.equal(roReport.checks.state.writable, false);
  }

  // Unknown doctor option
  const badOpt = runCli(['doctor', '--bogus'], { env: baseEnv });
  assert.equal(badOpt.status, 1);
  assert.match(badOpt.stderr, /Unknown doctor option/);
});
