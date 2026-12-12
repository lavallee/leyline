import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION } from '../server/package-info.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'bin/runner-command.mjs');

test('runner-command supports --help/-h and --version/-v', () => {
  for (const flag of ['--help', '-h', 'help']) {
    const res = spawnSync(process.execPath, [bin, flag], { encoding: 'utf8' });
    assert.equal(res.status, 0, flag);
    assert.match(res.stdout, /DISPATCH_RUNNER_COMMAND/);
    assert.match(res.stdout, /submit/);
  }
  for (const flag of ['--version', '-v']) {
    const res = spawnSync(process.execPath, [bin, flag], { encoding: 'utf8' });
    assert.equal(res.status, 0, flag);
    assert.equal(res.stdout.trim(), PACKAGE_VERSION);
  }
  const bad = spawnSync(process.execPath, [bin, 'unknown'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /submit, status and cancel/);
});
