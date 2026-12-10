import { access, chmod, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import extract from 'extract-zip';
import type { Config } from '../config';
type Runtime = Omit<Config['remote']['runtime'], 'platforms'> & { platforms: Record<string, { asset: string; executable: string; sha256: string }> };

type Options = { signal: AbortSignal; progress?: (text: string) => void; fetch?: typeof fetch; platform?: string; arch?: string };
const installations = new Map<string, Promise<string>>();

export async function ensureTunnel(config: Runtime, root: string, options: Options): Promise<string> {
  options.signal.throwIfAborted();
  const platform = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
  const target = config.platforms[platform as keyof typeof config.platforms];
  if (!target) throw new Error('当前系统还不能使用操作页，请检查更新。');
  const directory = join(root, `${platform}-${config.version}`), executable = join(directory, target.executable);
  try { await access(join(directory, '.ready')); await access(executable); return executable; } catch {}
  const pending = installations.get(directory);
  if (pending) { await pending.catch(() => {}); options.signal.throwIfAborted(); return ensureTunnel(config, root, options); }
  const task = install(); installations.set(directory, task);
  try { return await task; } finally { if (installations.get(directory) === task) installations.delete(directory); }

  async function install(): Promise<string> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(root, '.download-')), archive = join(staging, target.asset), unpacked = join(staging, 'unpacked');
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(config.downloadTimeoutMs)]);
    try {
      options.progress?.('正在准备微信操作页，首次需要下载连接组件…');
      const response = await (options.fetch ?? fetch)(`${config.baseUrl}/${config.version}/${target.asset}`, { signal });
      if (!response.ok || !response.body) throw new Error(`连接组件下载失败（HTTP ${response.status}），正在重试。`);
      if (Number(response.headers.get('content-length')) > config.maxDownloadBytes) throw new Error('连接组件大小不符，请检查更新。');
      const file = await open(archive, 'w', 0o600), hash = createHash('sha256'); let size = 0;
      try {
        for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
          signal.throwIfAborted(); size += bytes.length;
          if (size > config.maxDownloadBytes) throw new Error('连接组件大小不符，请检查更新。');
          hash.update(bytes); await file.writeFile(bytes);
        }
      } finally { await file.close(); }
      signal.throwIfAborted();
      if (hash.digest('hex') !== target.sha256) throw new Error('连接组件校验失败，正在重新下载。');
      await mkdir(unpacked);
      if (target.asset.endsWith('.tgz')) await promisify(execFile)('tar', ['-xzf', archive, '-C', unpacked], { timeout: config.setupTimeoutMs, signal });
      else if (target.asset.endsWith('.zip')) await extract(archive, { dir: unpacked });
      else await rename(archive, join(unpacked, target.executable));
      await access(join(unpacked, target.executable));
      if (!platform.startsWith('win32-')) await chmod(join(unpacked, target.executable), 0o700);
      signal.throwIfAborted(); await writeFile(join(unpacked, '.ready'), config.version);
      await rm(directory, { recursive: true, force: true }); await rename(unpacked, directory);
      return executable;
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
}
