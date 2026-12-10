import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { ensureSsh } = require('../src/remote/ssh.ts');
const config = JSON.parse(await readFile('config/defaults.json', 'utf8')).remote.ssh;
const root = await mkdtemp(join(tmpdir(), 'wechat dot portable '));
try {
  config.systemExecutable.win32 = 'missing-test-ssh/ssh.exe';
  const executable = await ensureSsh(config, root, new AbortController().signal);
  const result = await promisify(execFile)(executable, ['-V'], { windowsHide: true, timeout: 15000 });
  assert.match(result.stdout + result.stderr, /OpenSSH/);
  console.log('PASS: Windows without system SSH automatically prepares and starts the verified portable client.');
} finally { await rm(root, { recursive: true, force: true, maxRetries: 4 }); }
