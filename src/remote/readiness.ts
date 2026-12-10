import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../config';
export type Health = { path: string; value: string };

export async function waitForPublic(url: string, health: Health, config: Config['remote']['readiness'], signal: AbortSignal): Promise<void> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]);
  while (!deadline.aborted) {
    try {
      const request = AbortSignal.any([deadline, AbortSignal.timeout(config.requestTimeoutMs)]);
      const response = await fetch(new URL(health.path, url), { signal: request, redirect: 'error', headers: { 'Cache-Control': 'no-cache' } });
      if (response.ok && response.body) {
        let text = '';
        for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) { text += Buffer.from(bytes).toString(); if (text.length > health.value.length) break; }
        if (text === health.value) return;
      } else await response.body?.cancel();
    } catch { signal.throwIfAborted(); }
    await delay(config.retryMs, undefined, { signal: deadline }).catch(() => {});
  }
  signal.throwIfAborted(); throw new Error('操作页还未连通外网，正在切换连接。');
}
