import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import defaults from '../config/defaults.json';
import { ensureTunnel } from '../src/remote/runtime';
import { tunnelAddress } from '../src/remote/tunnel';

test('tunnel runtime verifies its download, caches it, and never installs a partial binary', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-dot-tunnel-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from('fixture executable'); let requests = 0;
  const config = structuredClone(defaults.remote.runtime);
  config.platforms['win32-x64'].sha256 = createHash('sha256').update(bytes).digest('hex');
  const options = { platform: 'win32', arch: 'x64', signal: new AbortController().signal, fetch: async () => { requests++; return new Response(bytes); } };
  const executable = await ensureTunnel(config, root, options);
  assert.deepEqual(await readFile(executable), bytes);
  assert.equal(await ensureTunnel(config, root, options), executable); assert.equal(requests, 1);
  config.version += '-bad'; config.platforms['win32-x64'].sha256 = '0'.repeat(64);
  await assert.rejects(ensureTunnel(config, root, options), /校验/);
  assert.equal((await readdir(root)).some(name => name.includes('bad') || name.startsWith('.download-')), false);
});

test('tunnel download cancellation and size limits leave no executable behind', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-dot-tunnel-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  const config = structuredClone(defaults.remote.runtime); config.maxDownloadBytes = 2;
  await assert.rejects(ensureTunnel(config, root, { platform: 'win32', arch: 'x64', signal: new AbortController().signal, fetch: async () => new Response('too large') }), /大小/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(ensureTunnel(config, root, { signal: abort.signal }));
  assert.deepEqual(await readdir(root), []);
});

test('only the generated HTTPS tunnel hostname is accepted from startup output', () => {
  assert.equal(tunnelAddress('Visit https://alpha-bravo-charlie.trycloudflare.com to connect', defaults.remote.tunnel.hostname), 'https://alpha-bravo-charlie.trycloudflare.com');
  assert.equal(tunnelAddress('https://evil.example https://fake.trycloudflare.com.attacker.test http://wrong.trycloudflare.com', defaults.remote.tunnel.hostname), undefined);
});

test('the portable Windows SSH download keeps its adjacent runtime files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-dot-ssh-runtime-')); t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from('UEsDBBQAAAAAAGwFi12ZLeOFCwAAAAsAAAAVAAAAT3BlblNTSC1XaW42NC9zc2guZXhlZml4dHVyZSBzc2hQSwMEFAAAAAAAbAWLXZa9gPwPAAAADwAAABsAAABPcGVuU1NILVdpbjY0L2xpYmNyeXB0by5kbGxmaXh0dXJlIGxpYnJhcnlQSwECFAMUAAAAAABsBYtdmS3jhQsAAAALAAAAFQAAAAAAAAAAAAAAgAEAAAAAT3BlblNTSC1XaW42NC9zc2guZXhlUEsBAhQDFAAAAAAAbAWLXZa9gPwPAAAADwAAABsAAAAAAAAAAAAAAIABPgAAAE9wZW5TU0gtV2luNjQvbGliY3J5cHRvLmRsbFBLBQYAAAAAAgACAIwAAACGAAAAAAA=', 'base64');
  const config = structuredClone(defaults.remote.runtime);
  config.platforms['win32-x64'] = { asset: 'OpenSSH-Win64.zip', executable: 'OpenSSH-Win64/ssh.exe', sha256: createHash('sha256').update(bytes).digest('hex') };
  const executable = await ensureTunnel(config, root, { platform: 'win32', arch: 'x64', signal: new AbortController().signal, fetch: async () => new Response(bytes) });
  assert.equal(await readFile(executable, 'utf8'), 'fixture ssh');
  assert.equal(await readFile(join(executable, '..', 'libcrypto.dll'), 'utf8'), 'fixture library');
});
