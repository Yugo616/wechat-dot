import { spawn } from 'node:child_process';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config';
import { ensureTunnel } from './runtime';
import { tunnelAddress, type StartTunnel, type Tunnel } from './tunnel';

type Settings = Config['remote']['ssh'];
export async function ensureSsh(config: Settings, root: string, signal: AbortSignal, progress?: (text: string) => void): Promise<string> {
  signal.throwIfAborted();
  const configured = config.systemExecutable[process.platform as keyof typeof config.systemExecutable];
  const executable = process.platform === 'win32' ? (process.env.SystemRoot && configured ? join(process.env.SystemRoot, configured) : undefined) : configured;
  if (executable) { try { await access(executable); return executable; } catch {} }
  return ensureTunnel(config.runtime, join(root, 'OpenSSH'), { signal, progress });
}

export function sshTunnelStarter(config: Settings, directory: string, progress?: (text: string) => void): StartTunnel {
  return async (localUrl, signal, disconnected) => {
    const local = new URL(localUrl);
    if (local.protocol !== 'http:' || local.hostname !== '127.0.0.1' || !local.port) throw new Error('操作页本机地址无效。');
    const root = join(directory, 'Remote Runtime');
    const executable = await ensureSsh(config, root, signal, progress);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const ownConfig = join(root, 'ssh-config'), hosts = join(root, 'known-hosts');
    await writeFile(ownConfig, '', { mode: 0o600 });
    await writeFile(hosts, `${config.port === 22 ? config.host : `[${config.host}]:${config.port}`} ${config.hostKey}\n`, { mode: 0o600 });
    signal.throwIfAborted(); progress?.('正在连接微信操作页…');
    const args = ['-T', '-F', ownConfig, '-p', String(config.port),
      '-o', 'IdentityAgent=none', '-o', 'IdentityFile=none', '-o', 'IdentitiesOnly=yes', '-o', 'PubkeyAuthentication=no',
      '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no', '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'GlobalKnownHostsFile=none',
      '-o', `UserKnownHostsFile="${hosts.replace(/\\/g, '/')}"`, '-o', 'UpdateHostKeys=no', '-o', 'ExitOnForwardFailure=yes',
      '-o', `ConnectTimeout=${Math.ceil(config.connectTimeoutMs / 1000)}`, '-o', `ServerAliveInterval=${Math.ceil(config.keepaliveMs / 1000)}`,
      '-o', `ServerAliveCountMax=${config.keepaliveCount}`, '-R', `80:127.0.0.1:${local.port}`, `${config.username}@${config.host}`, '--', '--output', 'json'];
    const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stopping = false, closed = false, ready = false, url: string | undefined;
    let resolve!: (value: Tunnel) => void, reject!: (error: Error) => void;
    const pending = new Promise<Tunnel>((yes, no) => { resolve = yes; reject = no; });
    let exit!: () => void; const exited = new Promise<void>(done => { exit = done; });
    async function close(): Promise<void> {
      stopping = true; if (!closed) child.kill();
      const timer = setTimeout(() => { if (!closed) child.kill('SIGKILL'); }, config.stopTimeoutMs); timer.unref();
      await exited; clearTimeout(timer);
    }
    const fail = () => { reject(new Error('操作页线路暂时连不上，正在切换连接。')); void close(); };
    const abort = () => { reject(new Error('操作页已结束。')); void close(); };
    const timeout = setTimeout(fail, config.startupTimeoutMs); timeout.unref();
    const consume = () => { let output = ''; return (chunk: Buffer) => {
      output += chunk.toString();
      for (let end; (end = output.indexOf('\n')) >= 0;) {
        const line = output.slice(0, end).trim(); output = output.slice(end + 1);
        try {
          const event = JSON.parse(line);
          if (typeof event.type !== 'string' || !event.type.startsWith('run.localhost.tunnel.') || typeof event.subject !== 'string') continue;
          const address = tunnelAddress('https://' + event.subject, config.hostname);
          if (!address || stopping) continue;
          if (url && url !== address) { disconnected(); void close(); return; }
          url = address;
          if (!ready) { ready = true; clearTimeout(timeout); resolve({ url, close }); }
        } catch {}
      }
      if (output.length > 65536) fail();
    }; };
    child.stdout.on('data', consume()); child.stderr.on('data', consume());
    child.once('error', fail);
    child.once('close', () => {
      closed = true; clearTimeout(timeout); signal.removeEventListener('abort', abort); exit();
      if (!ready) reject(new Error('操作页线路暂时连不上，正在切换连接。'));
      else if (!stopping) disconnected();
    });
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
    try { return await pending; } catch (error) { await close(); throw error; }
  };
}
