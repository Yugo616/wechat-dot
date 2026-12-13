import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventEmitter } from 'node:events';
import type { Config } from '../config';
import type { RemoteFrame, RemoteInput } from './types';
import { MediaStore } from '../media';
import { remotePage } from './page';
import { waitForPublic, type Health } from './readiness';
import { tunnelStarter, type StartTunnel, type Tunnel } from './tunnel';

type RemoteDot = EventEmitter & {
  bindRemoteLink(): Promise<void>; prepareRemoteUpload(): Promise<void>;
  beginRemote(): Promise<void>; endRemote(reason?: string): Promise<void>;
  remoteFrame(): Promise<RemoteFrame>; remoteInput(input: RemoteInput): Promise<void>; remoteUpload(files: string[]): Promise<void>;
};
type Result = { status: number; value: unknown };
type Lease = { id: string; client: string; used: number; ready: Promise<void>; seq: number; fingerprint?: string; action?: Promise<Result>; holdUntil?: number; uploading?: boolean };
type Session = { token: string; born: number; used: number; abort: AbortController; directory?: string; lease?: Lease; ready?: Promise<string>; checking?: Promise<string> };
type Transport = { abort: AbortController; used: number; health: Health; server?: Server; tunnel?: Tunnel; ready?: Promise<Tunnel>; timer?: NodeJS.Timeout };
class StaleTransport extends Error {}
class HttpError extends Error { constructor(readonly status: number, text: string) { super(text); } }
const expired = () => new HttpError(410, '操作页已结束，请回微信发送“打开操作页”。');
const leaseEnded = () => new HttpError(409, '操作已暂停，点击“继续操作”即可连接。');

export class RemotePanel {
  private session?: Session;
  private transport?: Transport;
  private closing?: Promise<void>;
  private now: () => number;
  private startTunnel: StartTunnel;
  private retryAt = 0;
  private failures = 0;
  private generation = 0;
  constructor(private dot: RemoteDot, private config: Config, private directory: string,
    private options: { now?: () => number; startTunnel?: StartTunnel; status?: (text?: string) => void } = {}) {
    this.now = options.now ?? Date.now;
    this.startTunnel = options.startTunnel ?? tunnelStarter(config.remote, directory, options.status);
    dot.on('remote-ended', (reason: string) => {
      if (reason === 'idle' || reason === 'released') { if (this.session) this.session.lease = undefined; }
      else if (reason !== 'ended') void this.close();
    });
    dot.on('closed', () => { void this.close(); });
  }
  async link(): Promise<string> {
    const generation = this.generation;
    if (this.closing) await this.closing;
    if (generation !== this.generation) throw expired();
    if (this.session && this.isExpired(this.session)) await this.endSession();
    if (generation !== this.generation) throw expired();
    if (this.session) {
      const session = this.session; session.used = this.now();
      if (!session.checking) session.checking = (async () => {
        try {
          const link = await session.ready!; this.alive(session);
          const transport = this.transport!; await this.verifyTransport(transport); this.alive(session);
          transport.used = this.now(); return link;
        } catch (error) { return this.failedLink(session, error); }
        finally { session.checking = undefined; }
      })();
      return session.checking;
    }
    if (this.now() < this.retryAt) {
      const text = `操作页暂时连不上，${Math.ceil((this.retryAt - this.now()) / 1000)} 秒后自动重试。`;
      this.options.status?.(text); throw new Error(text);
    }
    const session: Session = { token: randomBytes(32).toString('hex'), born: this.now(), used: this.now(), abort: new AbortController() };
    this.session = session; session.ready = this.open(session);
    try { const link = await session.ready; this.retryAt = 0; this.failures = 0; return link; }
    catch (error) { return this.failedLink(session, error); }
  }
  private async failedLink(session: Session, error: unknown): Promise<string> {
    if (this.session === session) {
      const closing = this.close(), generation = this.generation; await closing;
      if (generation !== this.generation) throw expired();
      if (error instanceof StaleTransport) return this.link();
      this.retryAt = this.now() + Math.min(this.config.remote.tunnel.retryDelayMs * 2 ** this.failures++, this.config.remote.tunnel.maxRetryDelayMs);
      this.options.status?.('操作页暂时连不上，正在自动重试。文字聊天可以继续。');
    }
    throw error;
  }
  private async verifyTransport(transport: Transport): Promise<void> {
    this.options.status?.('正在确认手机操作页可以打开…');
    try {
      await waitForPublic(transport.tunnel!.url, transport.health, { ...this.config.remote.readiness, timeoutMs: this.config.remote.readiness.reuseTimeoutMs }, transport.abort.signal);
      this.options.status?.();
    } catch { transport.abort.signal.throwIfAborted(); throw new StaleTransport(); }
  }
  private async open(session: Session): Promise<string> {
    await this.dot.bindRemoteLink(); this.alive(session);
    const reuse = Boolean(this.transport);
    if (!this.transport) {
      const transport: Transport = { abort: new AbortController(), used: this.now(), health: { path: '/health/' + randomBytes(16).toString('hex'), value: randomBytes(32).toString('hex') } };
      this.transport = transport; transport.ready = this.openTransport(transport);
    }
    const transport = this.transport, tunnel = await transport.ready!;
    this.alive(session); if (reuse) await this.verifyTransport(transport);
    this.alive(session); transport.used = this.now(); this.options.status?.();
    return tunnel.url + '/#' + session.token;
  }
  private async openTransport(transport: Transport): Promise<Tunnel> {
    const server = transport.server = createServer((req, res) => { void this.handle(req, res); });
    server.requestTimeout = this.config.dot.uploadTimeoutMs; server.headersTimeout = this.config.remote.requestTimeoutMs;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { server.off('error', fail); server.off('listening', ready); server.off('close', abort); transport.abort.signal.removeEventListener('abort', abort); };
      const fail = (error: Error) => { cleanup(); reject(error); }, ready = () => { cleanup(); resolve(); }, abort = () => fail(expired());
      server.once('error', fail); server.once('listening', ready); server.once('close', abort);
      transport.abort.signal.addEventListener('abort', abort, { once: true });
      if (transport.abort.signal.aborted) abort(); else server.listen(0, '127.0.0.1');
    });
    if (this.transport !== transport) throw expired();
    const address = server.address(); if (!address || typeof address === 'string') throw expired();
    const tunnel = await this.startTunnel(`http://127.0.0.1:${address.port}`, transport.abort.signal, () => { if (this.transport === transport) void this.close(); }, transport.health);
    if (this.transport !== transport) { await tunnel.close(); throw expired(); }
    transport.tunnel = tunnel;
    transport.timer = setInterval(() => { void this.sweep(transport); }, this.config.remote.sweepMs); transport.timer.unref();
    return tunnel;
  }
  private isExpired(session: Session): boolean { return this.now() - session.used > this.config.remote.idleMs || this.now() - session.born > this.config.remote.maxAgeMs; }
  private alive(session: Session): void { if (this.session !== session || session.abort.signal.aborted) throw expired(); }
  private async sweep(transport: Transport): Promise<void> {
    if (this.transport !== transport) return;
    const session = this.session;
    if (session && this.isExpired(session)) await this.endSession();
    else if (session?.lease && this.leaseExpired(session.lease)) await this.release(session);
    if (this.transport === transport && !this.session && this.now() - transport.used > this.config.remote.transportIdleMs) await this.close();
  }
  private async release(session: Session): Promise<void> {
    if (!session.lease) return;
    session.lease = undefined; await this.dot.endRemote('released');
  }
  private async endSession(): Promise<void> {
    const session = this.session;
    if (!session) return this.closing;
    this.session = undefined; session.abort.abort();
    const lease = session.lease; session.lease = undefined;
    const closing = this.closing = (async () => {
      await this.dot.endRemote('ended').catch(() => {});
      await lease?.action?.catch(() => {});
      if (session.directory) await rm(session.directory, { recursive: true, force: true });
    })();
    try { await closing; } finally { if (this.closing === closing) this.closing = undefined; }
  }
  async close(): Promise<void> {
    ++this.generation;
    const transport = this.transport; this.transport = undefined;
    transport?.abort.abort(); clearInterval(transport?.timer);
    const ended = this.endSession();
    const closing = this.closing = (async () => {
      await ended;
      await transport?.tunnel?.close().catch(() => {});
      if (transport?.server) {
        transport.server.closeAllConnections();
        await new Promise<void>(resolve => transport.server!.close(() => resolve()));
      }
      this.options.status?.();
    })();
    try { await closing; } finally { if (this.closing === closing) this.closing = undefined; }
  }
  private authenticate(session: Session, req: IncomingMessage): void {
    const supplied = Buffer.from(req.headers.authorization?.replace(/^Bearer /, '') ?? '');
    const token = Buffer.from(session.token);
    if (supplied.length !== token.length || !timingSafeEqual(supplied, token)) throw new HttpError(401, '请从微信里的完整链接打开操作页。');
    this.alive(session);
    if (this.isExpired(session)) throw expired();
    session.used = this.now(); if (this.transport) this.transport.used = this.now();
  }
  private async lease(session: Session, req: IncomingMessage): Promise<Lease> {
    if (session.lease && this.leaseExpired(session.lease)) await this.release(session);
    const lease = session.lease;
    if (!lease || lease.id !== req.headers['x-remote-lease'] || lease.client !== req.headers['x-remote-client']) throw leaseEnded();
    lease.used = this.now(); await lease.ready; this.checkLease(session, lease); return lease;
  }
  private checkLease(session: Session, lease: Lease): void { this.alive(session); if (session.lease !== lease) throw leaseEnded(); }
  private leaseExpired(lease: Lease): boolean { return this.now() > Math.max(lease.used + this.config.dot.remote.leaseMs, lease.holdUntil ?? 0); }
  private async connect(session: Session, req: IncomingMessage): Promise<unknown> {
    if (session.lease && this.leaseExpired(session.lease)) await this.release(session);
    const client = req.headers['x-remote-client'];
    if (typeof client !== 'string' || !/^[\w-]{1,80}$/.test(client)) throw new HttpError(400, '请重新打开操作页。');
    if (session.lease?.client !== client && session.lease) throw new HttpError(409, '另一个操作页正在使用，请先在那里结束操作。');
    if (!session.lease) {
      const lease: Lease = { id: randomBytes(16).toString('hex'), client, used: this.now(), seq: 0, ready: Promise.resolve() };
      session.lease = lease;
      lease.ready = this.dot.beginRemote().then(() => this.checkLease(session, lease)).catch(error => { if (session.lease === lease) session.lease = undefined; throw error; });
    }
    const lease = session.lease; await lease.ready; this.checkLease(session, lease); lease.used = this.now();
    return { lease: lease.id, nextSeq: lease.seq + 1, pollMs: this.config.remote.pollMs };
  }
  private async bytes(req: IncomingMessage, max: number): Promise<Buffer> {
    if (Number(req.headers['content-length']) > max) throw new HttpError(413, '内容太大，请缩小后再试。');
    const chunks: Buffer[] = []; let total = 0;
    for await (const chunk of req) { total += chunk.length; if (total > max) throw new HttpError(413, '内容太大，请缩小后再试。'); chunks.push(chunk); }
    return Buffer.concat(chunks);
  }
  private input(value: any): RemoteInput {
    if (!value || !['control', 'click', 'drag', 'scroll', 'text', 'key', 'select-tab', 'back', 'dialog'].includes(value.kind)) throw new HttpError(400, '无法识别这个操作，请刷新画面。');
    return value as RemoteInput;
  }
  private action(session: Session, lease: Lease, seq: number, fingerprint: string, perform: () => Promise<void>): Promise<Result> {
    this.checkLease(session, lease);
    if (seq === lease.seq && fingerprint === lease.fingerprint) return lease.action!;
    if (!Number.isSafeInteger(seq) || seq !== lease.seq + 1) throw new HttpError(409, '画面正在同步，请等刷新后再操作。');
    const previous = lease.action;
    lease.seq = seq; lease.fingerprint = fingerprint;
    lease.action = (async () => {
      await previous; this.checkLease(session, lease);
      try { await perform(); this.checkLease(session, lease); return { status: 200, value: { ok: true } }; }
      catch (error) { return this.failure(error); }
    })();
    return lease.action;
  }
  private failure(error: unknown): Result {
    return error instanceof HttpError ? { status: error.status, value: { error: error.message } } :
      { status: 502, value: { error: '操作结果尚未确认，请等画面刷新后再操作。' } };
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const respond = ({ status, value }: Result) => { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); } };
    try {
      const path = req.url?.split('?')[0];
      if (req.method === 'GET' && path === '/') {
        const { pollMs, idlePollMs, requestTimeoutMs } = this.config.remote;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(remotePage.replace('__REMOTE_CONFIG__', JSON.stringify({ pollMs, idlePollMs, requestTimeoutMs, leaseMs: this.config.dot.remote.leaseMs, uploadTimeoutMs: this.config.dot.uploadTimeoutMs })));
        return;
      }
      const health = this.transport?.health;
      if (health && req.method === 'GET' && path === health.path) { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(health.value); return; }
      const session = this.session; if (!session) throw expired();
      this.authenticate(session, req);
      if (req.method === 'POST' && path === '/api/connect') { respond({ status: 200, value: await this.connect(session, req) }); return; }
      if (req.method === 'POST' && path === '/api/close') {
        if (session.lease && session.lease.client !== req.headers['x-remote-client']) throw new HttpError(409, '另一个操作页正在使用，请先在那里结束操作。');
        respond({ status: 200, value: { ok: true } }); setImmediate(() => { if (this.session === session) void this.endSession(); }); return;
      }
      const lease = await this.lease(session, req);
      if (req.method === 'GET' && path === '/api/frame') {
        const frame = await this.dot.remoteFrame(); this.checkLease(session, lease);
        if (frame.fileChooser) lease.holdUntil ??= this.now() + this.config.dot.uploadTimeoutMs;
        else if (!lease.uploading) lease.holdUntil = undefined;
        const frameId = createHash('sha256').update(frame.image).digest('hex');
        respond({ status: 200, value: { ...frame, frameId, image: req.headers['x-remote-frame'] === frameId ? undefined : frame.image } }); return;
      }
      if (req.method === 'POST' && path === '/api/release') { await this.release(session); respond({ status: 200, value: { ok: true } }); return; }
      if (req.method === 'POST' && path === '/api/input') {
        const bytes = await this.bytes(req, this.config.remote.maxInputBytes);
        let body: any; try { body = JSON.parse(bytes.toString()); } catch { throw new HttpError(400, '无法识别这个操作，请刷新画面。'); }
        const fingerprint = createHash('sha256').update('input').update(bytes).digest('hex');
        respond(await this.action(session, lease, body.seq, fingerprint, () => this.dot.remoteInput(this.input(body.input)))); return;
      }
      if (req.method === 'POST' && path === '/api/upload') {
        lease.uploading = true; lease.holdUntil = this.now() + this.config.dot.uploadTimeoutMs;
        try {
        if (Number(req.headers['x-remote-sequence']) === lease.seq + 1) await this.dot.prepareRemoteUpload();
        const bytes = await this.bytes(req, this.config.storage.maxMediaBytes);
        let name: string; try { name = decodeURIComponent(String(req.headers['x-remote-filename'] ?? '附件')); } catch { throw new HttpError(400, '文件名无法读取，请重新选择文件。'); }
        const fingerprint = createHash('sha256').update('upload').update(name).update(bytes).digest('hex');
        respond(await this.action(session, lease, Number(req.headers['x-remote-sequence']), fingerprint, async () => {
          if (!session.directory) { await mkdir(join(this.directory, 'Remote Files'), { recursive: true, mode: 0o700 }); session.directory = await mkdtemp(join(this.directory, 'Remote Files', 'session-')); }
          const media = new MediaStore(session.directory, this.config.storage);
          const file = await media.save(randomUUID(), name, bytes); this.checkLease(session, lease);
          await this.dot.remoteUpload([file.path]);
        })); return;
        } finally { lease.uploading = false; lease.holdUntil = undefined; lease.used = this.now(); }
      }
      throw new HttpError(404, '这个操作不存在，请刷新画面。');
    } catch (error) { respond(this.failure(error)); }
  }
}
