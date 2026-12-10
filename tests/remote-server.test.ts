import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import defaults from '../config/defaults.json';
import { RemotePanel } from '../src/remote/server';

async function fixture(t: any, route?: (local: string) => Promise<string>) {
  const root = await mkdtemp(join(tmpdir(), 'wechat-dot-panel-test-'));
  let now = 1000, starts = 0, stops = 0, tunnelClosed = 0;
  const inputs: any[] = [], uploads: string[][] = [];
  const dot = Object.assign(new EventEmitter(), { bindRemoteLink: async () => {}, prepareRemoteUpload: async () => {},
    beginRemote: async () => { starts++; }, endRemote: async () => { stops++; },
    remoteFrame: async () => ({ image: 'jpeg', width: 800, height: 600, tabId: 1, tabs: [{ id: 1, title: 'dot' }] }),
    remoteInput: async (input: any) => { inputs.push(input); }, remoteUpload: async (files: string[]) => { uploads.push(files); }
  });
  const config = structuredClone(defaults); config.storage.maxMediaBytes = 8;
  const panel = new RemotePanel(dot, config, root, { now: () => now, startTunnel: async local => ({ url: route ? await route(local) : local, close: async () => { tunnelClosed++; } }) });
  t.after(async () => { await panel.close(); await rm(root, { recursive: true, force: true }); });
  const link = new URL(await panel.link()), token = link.hash.slice(1); link.hash = '';
  const base = link.href.replace(/\/$/, '');
  const call = (path: string, body?: any, headers: Record<string, string> = {}) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token, 'X-Remote-Client': 'phone-a', 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const connect = async (client = 'phone-a') => { const response = await call('/api/connect', {}, { 'X-Remote-Client': client }); return { response, body: await response.json() as any }; };
  return { panel, dot, config, base, token, call, connect, inputs, uploads, advance: (ms: number) => { now += ms; }, stats: () => ({ starts, stops, tunnelClosed }) };
}

test('remote page contains no credentials and its APIs require a token and active control lease', async t => {
  const f = await fixture(t);
  const html = await (await fetch(f.base)).text(); assert.match(html, /dot/); assert.ok(!html.includes(f.token));
  assert.equal((await fetch(f.base + '/api/frame')).status, 401);
  assert.equal((await f.call('/api/frame')).status, 409);
  const { body } = await f.connect(); assert.ok(body.lease);
  assert.equal((await f.call('/api/frame', undefined, { 'X-Remote-Lease': body.lease })).status, 200);
  assert.equal((await f.connect('phone-b')).response.status, 409);
  assert.equal(f.stats().starts, 1);
});

test('unchanged frames send metadata without retransmitting the same image', async t => {
  const f = await fixture(t), { body } = await f.connect(), headers = { 'X-Remote-Lease': body.lease };
  const first = await (await f.call('/api/frame', undefined, headers)).json() as any;
  assert.equal(first.image, 'jpeg'); assert.ok(first.frameId);
  const same = await (await f.call('/api/frame', undefined, { ...headers, 'X-Remote-Frame': first.frameId })).json() as any;
  assert.equal(same.image, undefined); assert.equal(same.width, 800); assert.equal(same.tabId, 1);
  f.dot.remoteFrame = async () => ({ image: 'different', width: 800, height: 600, tabId: 1, tabs: [{ id: 1, title: 'dot' }] });
  const changed = await (await f.call('/api/frame', undefined, { ...headers, 'X-Remote-Frame': first.frameId })).json() as any;
  assert.equal(changed.image, 'different'); assert.notEqual(changed.frameId, first.frameId);
});

test('actions are ordered, deduplicated, and never replayed after an uncertain result', async t => {
  const f = await fixture(t), { body } = await f.connect(), headers = { 'X-Remote-Lease': body.lease };
  const action = { seq: 1, input: { kind: 'click', x: 0.5, y: 0.5 } };
  assert.equal((await f.call('/api/input', action, headers)).status, 200);
  assert.equal((await f.call('/api/input', action, headers)).status, 200); assert.equal(f.inputs.length, 1);
  assert.equal((await f.call('/api/input', { ...action, input: { kind: 'back' } }, headers)).status, 409);
  assert.equal((await f.call('/api/input', { ...action, seq: 3 }, headers)).status, 409);
  assert.equal((await f.call('/api/input', { seq: 2, input: { kind: 'Runtime.evaluate' } }, headers)).status, 400);
  assert.equal(f.inputs.length, 1);
  f.dot.remoteInput = async () => { f.inputs.push('uncertain'); throw new Error('fixture interrupted after click'); };
  const uncertain = { seq: 3, input: { kind: 'back' } };
  assert.equal((await f.call('/api/input', uncertain, headers)).status, 502);
  assert.equal((await f.call('/api/input', uncertain, headers)).status, 502);
  assert.equal(f.inputs.filter(i => i === 'uncertain').length, 1);
});

test('missing page-close events release control and require a fresh explicit connection', async t => {
  const f = await fixture(t), first = (await f.connect()).body;
  f.advance(f.config.dot.remote.leaseMs + 1);
  assert.equal((await f.call('/api/frame', undefined, { 'X-Remote-Lease': first.lease })).status, 409);
  assert.equal(f.stats().stops, 1);
  const next = (await f.connect('phone-b')).body; assert.notEqual(next.lease, first.lease);
  assert.equal((await f.call('/api/input', { seq: 1, input: { kind: 'back' } }, { 'X-Remote-Lease': first.lease })).status, 409);
  assert.equal(f.inputs.length, 0);
});

test('release keeps the link available but expiry and account change revoke it', async t => {
  const f = await fixture(t), first = (await f.connect()).body;
  assert.equal((await f.call('/api/release', {}, { 'X-Remote-Lease': first.lease })).status, 200);
  assert.equal((await f.connect()).response.status, 200);
  f.advance(f.config.remote.idleMs + 1);
  assert.equal((await f.call('/api/connect', {})).status, 410);
  await f.panel.close(); assert.equal(f.stats().tunnelClosed, 1);
  const next = new URL(await f.panel.link());
  f.dot.emit('remote-ended', 'identity');
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(fetch(next.origin + '/api/connect', { method: 'POST', headers: { Authorization: 'Bearer ' + next.hash.slice(1) }, body: '{}' }));
});

test('uploads enforce byte limits and store only server-generated paths', async t => {
  const f = await fixture(t), { body } = await f.connect();
  const upload = async (seq: number, text: string) => fetch(f.base + '/api/upload', {
    method: 'POST', headers: { Authorization: 'Bearer ' + f.token, 'X-Remote-Client': 'phone-a', 'X-Remote-Lease': body.lease,
      'X-Remote-Sequence': String(seq), 'X-Remote-Filename': encodeURIComponent('../../private.txt') }, body: text
  });
  assert.equal((await upload(1, 'hello')).status, 200); assert.equal(f.uploads.length, 1);
  assert.equal(await readFile(f.uploads[0][0], 'utf8'), 'hello'); assert.ok(!f.uploads[0][0].includes('..'));
  assert.equal((await upload(1, 'hello')).status, 200); assert.equal(f.uploads.length, 1);
  assert.equal((await upload(2, 'too many bytes')).status, 413); assert.equal(f.uploads.length, 1);
  await f.panel.close(); await assert.rejects(readFile(f.uploads[0][0]));
});

test('closing during startup cannot publish a live link later', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-dot-panel-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  let resolve!: (value: any) => void, closed = 0;
  const dot = Object.assign(new EventEmitter(), { bindRemoteLink: async () => {}, prepareRemoteUpload: async () => {}, beginRemote: async () => {}, endRemote: async () => {}, remoteFrame: async () => ({} as any), remoteInput: async () => {}, remoteUpload: async () => {} });
  const panel = new RemotePanel(dot, defaults, root, { startTunnel: () => new Promise(r => { resolve = r; }) });
  const pending = panel.link(); const rejected = assert.rejects(pending, /关闭|结束/);
  while (!resolve) await new Promise(r => setImmediate(r));
  await panel.close(); resolve({ url: 'https://fixture.example', close: async () => { closed++; } });
  await rejected; assert.equal(closed, 1);
});

test('a busy tunnel service is retried at a bounded interval instead of provisioning on every message tick', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-dot-panel-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  let now = 1000, attempts = 0;
  const dot = Object.assign(new EventEmitter(), { bindRemoteLink: async () => {}, prepareRemoteUpload: async () => {}, beginRemote: async () => {}, endRemote: async () => {}, remoteFrame: async () => ({} as any), remoteInput: async () => {}, remoteUpload: async () => {} });
  const panel = new RemotePanel(dot, defaults, root, { now: () => now, startTunnel: async () => { attempts++; throw new Error('fixture service unavailable'); } });
  t.after(() => panel.close());
  await assert.rejects(panel.link()); await assert.rejects(panel.link()); assert.equal(attempts, 1);
  now += defaults.remote.tunnel.retryDelayMs + 1;
  await assert.rejects(panel.link()); assert.equal(attempts, 2);
});

test('a released page can revoke its link without taking control again', async t => {
  const f = await fixture(t), first = (await f.connect()).body;
  await f.call('/api/release', {}, { 'X-Remote-Lease': first.lease });
  assert.equal((await f.call('/api/close', {})).status, 200);
  await new Promise(r => setTimeout(r, 10)); assert.equal(f.stats().tunnelClosed, 0); assert.equal(f.stats().starts, 1);
  assert.equal((await f.call('/api/connect', {})).status, 410);
  const next = new URL(await f.panel.link());
  assert.equal(next.origin, f.base); assert.notEqual(next.hash.slice(1), f.token);
  assert.equal((await f.call('/api/connect', {})).status, 401, 'old token cannot control a later session');
  const response = await fetch(next.origin + '/api/connect', { method: 'POST', headers: { Authorization: 'Bearer ' + next.hash.slice(1), 'X-Remote-Client': 'phone-a' }, body: '{}' });
  assert.equal(response.status, 200); assert.equal(f.stats().starts, 2);
  await f.panel.close(); assert.equal(f.stats().tunnelClosed, 1);
});

test('expired links get a fresh token on the same transport and unused transport eventually closes', async t => {
  const f = await fixture(t);
  f.advance(f.config.remote.idleMs + 1);
  const next = new URL(await f.panel.link());
  assert.equal(next.origin, f.base); assert.notEqual(next.hash.slice(1), f.token);
  assert.equal((await f.call('/api/connect', {})).status, 401);
  f.advance(3600001);
  await new Promise(r => setTimeout(r, f.config.remote.sweepMs + 20));
  assert.equal(f.stats().tunnelClosed, 1);
  await assert.rejects(fetch(f.base));
});

test('a valid slow upload retains control while its body is still arriving', async t => {
  const f = await fixture(t), { body } = await f.connect(); let finish!: () => void;
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('he')); finish = () => { controller.enqueue(new TextEncoder().encode('llo')); controller.close(); }; } });
  const uploading = fetch(f.base + '/api/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + f.token, 'X-Remote-Client': 'phone-a', 'X-Remote-Lease': body.lease, 'X-Remote-Sequence': '1' }, body: stream, duplex: 'half' } as any);
  await new Promise(r => setTimeout(r, 20)); f.advance(f.config.dot.remote.leaseMs + 1);
  assert.equal((await f.call('/api/frame', undefined, { 'X-Remote-Lease': body.lease })).status, 200);
  finish(); assert.equal((await uploading).status, 200); assert.equal(f.uploads.length, 1);
});


test('pause cancels renewal even while an expired session is still releasing control', async t => {
  const f = await fixture(t); let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  f.dot.endRemote = async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); };
  f.advance(f.config.remote.idleMs + 1);
  const renewal = f.panel.link(); const result = renewal.then(() => 'published', () => 'cancelled');
  await started; const pause = f.panel.close(); release(); await pause;
  f.dot.endRemote = async () => {};
  assert.equal(await result, 'cancelled');
  assert.equal(f.stats().tunnelClosed, 1);
});

test('closing between listen and listening settles the pending link', async t => {
  const f = await fixture(t); await f.panel.close();
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, 'listen', function(this: Server, ...args: any[]) {
    const result = (listen as any).apply(this, args);
    queueMicrotask(() => { void f.panel.close(); }); return result;
  });
  const result = f.panel.link().then(() => 'published', () => 'cancelled');
  assert.equal(await Promise.race([result, new Promise(resolve => setTimeout(() => resolve('pending'), 300))]), 'cancelled');
});

for (const expires of [false, true]) test(`a dead public edge is replaced before issuing ${expires ? 'a new' : 'the existing'} session link`, async t => {
  let target = '', broken = false, routes = 0;
  const edge = createServer(async (req, res) => {
    if (broken) { res.writeHead(502); res.end('relay unavailable'); return; }
    const result = await fetch(target + req.url); res.writeHead(result.status); res.end(await result.text());
  });
  edge.listen(0, '127.0.0.1'); await once(edge, 'listening');
  t.after(() => { edge.closeAllConnections(); return new Promise<void>(resolve => edge.close(() => resolve())); });
  const origin = `http://127.0.0.1:${(edge.address() as any).port}`;
  const f = await fixture(t, async local => { target = local; return ++routes === 1 ? origin : local; });
  Object.assign(f.config.remote.readiness, { reuseTimeoutMs: 60, requestTimeoutMs: 20, retryMs: 5 });
  broken = true; if (expires) f.advance(f.config.remote.idleMs + 1);
  const next = new URL(await f.panel.link());
  assert.notEqual(next.origin, origin); assert.equal(routes, 2); assert.equal(f.stats().tunnelClosed, 1);
});
