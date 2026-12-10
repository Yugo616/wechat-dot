import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server, utils } from 'ssh2';
import defaults from '../config/defaults.json';
import { sshTunnelStarter } from '../src/remote/ssh';
import { verifiedTunnelStarter } from '../src/remote/tunnel';

async function httpFixture(t: any, handle: RequestListener) {
  const server = createServer(handle); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return `http://127.0.0.1:${(server.address() as any).port}`;
}
const health = { path: '/health-fixture', value: 'fixture-nonce' };
const readiness = { reuseTimeoutMs: 100, timeoutMs: 500, requestTimeoutMs: 100, retryMs: 10 };

test('route verification waits for the real origin and switches past a service error page', async t => {
  let requests = 0, closed = 0, redirected = 0;
  const wrong = await httpFixture(t, (_req, res) => { res.writeHead(302, { Location: 'http://127.0.0.1:1' }); res.end(); redirected++; });
  const right = await httpFixture(t, (req, res) => {
    assert.equal(req.headers.authorization, undefined); assert.equal(req.url, health.path);
    res.end(++requests < 2 ? 'provider interstitial' : health.value);
  });
  const start = verifiedTunnelStarter([
    async () => ({ url: wrong, close: async () => { closed++; } }),
    async () => ({ url: right, close: async () => { closed++; } })
  ], readiness);
  const tunnel = await start('http://127.0.0.1:2', new AbortController().signal, () => {}, health);
  assert.equal(tunnel.url, right); assert.ok(requests >= 2); assert.ok(redirected > 0); assert.equal(closed, 1);
  await tunnel.close(); assert.equal(closed, 2);
});

test('cancelling a public readiness check closes that route without starting a fallback', async t => {
  let closed = 0, fallback = 0;
  const abort = new AbortController();
  const url = await httpFixture(t, (_req, res) => { abort.abort(); res.end('not ready'); });
  const start = verifiedTunnelStarter([
    async () => ({ url, close: async () => { closed++; } }),
    async () => { fallback++; throw new Error('must not start'); }
  ], readiness);
  await assert.rejects(start('http://127.0.0.1:2', abort.signal, () => {}, health));
  assert.equal(closed, 1); assert.equal(fallback, 0);
});

async function sshFixture(t: any, wrongKey = false, interleave = false) {
  const root = await mkdtemp(join(tmpdir(), 'wechat dot ssh '));
  const key = utils.generateKeyPairSync('ed25519'); let client: any, stream: any;
  const server = new Server({ hostKeys: [key.private] }, connection => {
    client = connection; client.on('error', () => {});
    client.on('authentication', (ctx: any) => ctx.method === 'none' ? ctx.accept() : ctx.reject());
    client.on('request', (accept: any, reject: any, name: string) => name === 'tcpip-forward' ? accept?.() : reject?.());
    client.on('session', (accept: any) => {
      const session = accept(); session.on('exec', (accept: any, _reject: any, info: any) => {
        assert.equal(info.command, '--output json'); stream = accept();
        // Includes an unrelated URL and split JSON, as the actual service does.
        stream.write('Welcome https://admin.localhost.run\n{"type":"run.localhost.tunnel.created",');
        const finish = () => stream.write('"subject":"fixture.app.lhr.life","data":{"port":80}}\n');
        if (interleave) setTimeout(() => { stream.stderr.write('relay diagnostic\n'); setTimeout(finish, 50); }, 50); else setImmediate(finish);
      });
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const config = structuredClone(defaults.remote.ssh);
  if (interleave) config.startupTimeoutMs = 3000;
  config.host = '127.0.0.1'; config.port = (server.address() as any).port;
  config.hostKey = (wrongKey ? utils.generateKeyPairSync('ed25519') : key).public.trim();
  const local = await httpFixture(t, (_req, res) => res.end('only the panel port'));
  const abort = new AbortController();
  t.after(async () => { abort.abort(); client?.end(); server.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { root, config, local, abort, start: sshTunnelStarter(config, root),
    rotate: () => stream.write('{"type":"run.localhost.tunnel.created","subject":"next.app.lhr.life","data":{"port":80}}\n'),
    request: () => new Promise<string>((resolve, reject) => client.forwardOut('localhost', 80, '127.0.0.1', 12345, (error: Error, channel: any) => {
      if (error) return reject(error); let text = ''; channel.on('data', (part: Buffer) => { text += part; }); channel.on('error', reject); channel.on('end', () => resolve(text)); channel.write('GET / HTTP/1.1\r\nHost: fixture\r\nConnection: close\r\n\r\n');
    })) };
}

test('the pinned SSH relay forwards only the panel port and revokes a rotated address', async t => {
  const f = await sshFixture(t); let disconnected = 0;
  const tunnel = await f.start(f.local, f.abort.signal, () => { disconnected++; }); t.after(() => tunnel.close());
  assert.equal(tunnel.url, 'https://fixture.app.lhr.life');
  assert.match(await f.request(), /only the panel port/);
  f.rotate(); await new Promise(r => setTimeout(r, 100)); assert.equal(disconnected, 1);
  await tunnel.close(); assert.equal(disconnected, 1);
});

test('a relay with the wrong host key cannot get access to the local panel', async t => {
  const f = await sshFixture(t, true);
  await assert.rejects(f.start(f.local, f.abort.signal, () => {}));
});


test('SSH diagnostic output cannot corrupt a split tunnel registration event', async t => {
  const f = await sshFixture(t, false, true);
  const tunnel = await f.start(f.local, f.abort.signal, () => {}); t.after(() => tunnel.close());
  assert.equal(tunnel.url, 'https://fixture.app.lhr.life'); assert.match(await f.request(), /only the panel port/);
});
