import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config';
import { ensureTunnel } from './runtime';
import { sshTunnelStarter } from './ssh';
import { waitForPublic, type Health } from './readiness';

export interface Tunnel { url: string; close(): Promise<void> }
export type StartTunnel = (localUrl: string, signal: AbortSignal, disconnected: () => void, health?: Health) => Promise<Tunnel>;

export function tunnelAddress(output: string, hostname: string): string | undefined {
  for (const candidate of output.match(/https:\/\/[^\s"'<>|]+/g) ?? []) {
    try {
      const url = new URL(candidate);
      const subdomain = url.hostname.slice(0, -(hostname.length + 1));
      if (url.hostname.endsWith('.' + hostname) && /^[a-z0-9-]+$/.test(subdomain) && !url.port && !url.username && url.pathname === '/') return url.origin;
    } catch {}
  }
}

export function cloudflareTunnelStarter(config: Config['remote'], directory: string, progress?: (text: string) => void): StartTunnel {
  return async (localUrl, signal, disconnected) => {
    const root = join(directory, 'Remote Runtime');
    const executable = await ensureTunnel(config.runtime, root, { signal, progress });
    await mkdir(root, { recursive: true, mode: 0o700 });
    const ownConfig = join(root, 'quick-tunnel.yml'); await writeFile(ownConfig, '{}\n', { mode: 0o600 });
    signal.throwIfAborted(); progress?.('正在连接微信操作页…');
    const child = spawn(executable, ['tunnel', '--config', ownConfig, '--no-autoupdate', '--protocol', config.tunnel.protocol, '--url', localUrl], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stopping = false, closed = false, ready = false, output = '', url: string | undefined, registered = false;
    let resolve!: (tunnel: Tunnel) => void, reject!: (error: Error) => void;
    const pending = new Promise<Tunnel>((yes, no) => { resolve = yes; reject = no; });
    let exit!: () => void; const exited = new Promise<void>(done => { exit = done; });
    async function close(): Promise<void> {
      if (!stopping) { stopping = true; if (!closed) child.kill(); }
      const timer = setTimeout(() => { if (!closed) child.kill('SIGKILL'); }, config.tunnel.stopTimeoutMs); timer.unref();
      await exited; clearTimeout(timer);
    }
    function abort(): void { reject(new Error('操作页已结束。')); void close(); }
    const timeout = setTimeout(() => { reject(new Error('操作页暂时连不上，正在自动重试。')); void close(); }, config.tunnel.startupTimeoutMs); timeout.unref();
    const consume = (chunk: Buffer) => {
      // Keep startup output in memory only: it contains the temporary public hostname.
      output = (output + chunk.toString()).slice(-16384);
      if (!ready && /provisioning failed with status 429/.test(output)) { reject(new Error('临时连接服务繁忙，正在自动重试。')); void close(); return; }
      url ??= tunnelAddress(output, config.tunnel.hostname);
      registered ||= output.includes('Registered tunnel connection');
      if (!ready && url && registered && !stopping) { ready = true; clearTimeout(timeout); resolve({ url, close }); }
    };
    child.stdout.on('data', consume); child.stderr.on('data', consume);
    child.once('error', () => { closed = true; exit(); reject(new Error('操作页连接组件无法启动，请检查更新。')); });
    child.once('close', () => {
      closed = true; clearTimeout(timeout); signal.removeEventListener('abort', abort); exit();
      if (!ready) reject(new Error('操作页连接中断，正在自动重试。'));
      else if (!stopping) disconnected();
    });
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
    try { return await pending; } catch (error) { await close(); throw error; }
  };
}

export function verifiedTunnelStarter(routes: StartTunnel[], config: Config['remote']['readiness'], progress?: (text: string) => void): StartTunnel {
  return async (localUrl, signal, disconnected, health) => {
    for (const start of routes) {
      signal.throwIfAborted();
      const route = new AbortController(), active = AbortSignal.any([signal, route.signal]);
      let tunnel: Tunnel | undefined, published = false;
      try {
        tunnel = await start(localUrl, active, () => { route.abort(); if (published) { published = false; disconnected(); } });
        if (health) { progress?.('正在确认手机操作页可以打开…'); await waitForPublic(tunnel.url, health, config, active); }
        active.throwIfAborted(); published = true;
        return { url: tunnel.url, close: async () => { published = false; route.abort(); await tunnel!.close(); } };
      } catch {
        route.abort(); await tunnel?.close().catch(() => {}); signal.throwIfAborted();
        progress?.('正在尝试另一条操作页线路…');
      }
    }
    throw new Error('操作页暂时连不上，正在自动重试。文字聊天可以继续。');
  };
}

export function tunnelStarter(config: Config['remote'], directory: string, progress?: (text: string) => void): StartTunnel {
  return verifiedTunnelStarter([sshTunnelStarter(config.ssh, directory, progress), cloudflareTunnelStarter(config, directory, progress)], config.readiness, progress);
}
