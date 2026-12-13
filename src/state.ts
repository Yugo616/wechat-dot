import type { BridgeState, ConnectionProgress, DotProfile, WeixinAccount } from './types';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sameDotConnection } from './dot/profile';
import defaults from '../config/defaults.json';
export const emptyState = (): BridgeState => ({ version: 1, weixinCursor: '', inbound: [], outbound: [], enabled: false });
export function connectionKey(s: BridgeState): string | undefined {
  if (!s.weixin || !s.dot) return;
  return createHash('sha256').update(JSON.stringify([s.weixin.userId, s.weixin.botId, s.dot.userId, s.dot.accountId, s.dot.roomId])).digest('hex');
}
function progress(s: ConnectionProgress): ConnectionProgress {
  const { weixinCursor, weixinPrimed, dotCursor, dotPending, dotPendingSince, contextToken, weixinSendError, inbound, outbound } = s;
  return { weixinCursor, weixinPrimed, dotCursor, dotPending, dotPendingSince, contextToken, weixinSendError, inbound, outbound };
}
// Older deliveries only need their receipts. Never compact a held message or owned draft.
function compactHistory(state: BridgeState, limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1) return;
  const { inbound, outbound } = state;
  let keep = limit, hasContext = false;
  if (inbound.length > limit) for (let i = inbound.length - 1; i >= 0; --i) {
    const job = inbound[i];
    const latest: boolean = !hasContext && Boolean(job.message.context_token);
    hasContext ||= latest;
    if (job.phase !== 'done' || job.expired || job.composing || keep-- > 0 || latest) continue;
    if (job.queuedAt !== undefined || job.message.item_list || job.text || job.prepared) {
      inbound[i] = { id: job.id, phase: 'done', dotMessageId: job.dotMessageId, message: {} };
    }
  }
  keep = limit;
  if (outbound.length > limit) for (let i = outbound.length - 1; i >= 0; --i) {
    const job = outbound[i];
    if (job.phase !== 'done' || job.expired || keep-- > 0) continue;
    if (job.queuedAt !== undefined || job.message.text || job.media || job.message.attachments.length || job.message.interactive) {
      outbound[i] = { id: job.id, phase: 'done', part: job.part, message: { id: job.id, text: '', createdAt: '', complete: true, attachments: [] } };
    }
  }
}
export class StateStore {
  data: BridgeState = emptyState();
  private writes: Promise<void> = Promise.resolve();
  private lastWrite?: string;
  constructor(readonly directory: string, private readonly historyLimit = defaults.storage.completedHistoryLimit) {}
  async connectWeixin(account: WeixinAccount): Promise<void> {
    await this.connect(s => {
      if (!s.dot && s.weixin && (s.weixin.userId !== account.userId || s.weixin.botId !== account.botId)) {
        s.weixinCursor = ''; s.weixinPrimed = false; delete s.contextToken;
      }
      s.weixin = account;
    });
  }
  async connectDot(profile: DotProfile): Promise<void> {
    await this.connect(s => {
      if (!profile.accountId && s.dot?.accountId && sameDotConnection(s.dot, profile)) profile = { ...profile, accountId: s.dot.accountId };
      if (!profile.accountId) {
        const known = Object.entries(s.savedConnections ?? {}).filter(([key, saved]) =>
          saved.dot && sameDotConnection(saved.dot, profile) && key === connectionKey({ ...s, dot: saved.dot }));
        const accounts = [...new Set(known.map(([, saved]) => saved.dot!.accountId).filter(Boolean))];
        if (accounts.length === 1) profile = { ...profile, accountId: accounts[0] };
        else if (accounts.length > 1) throw new Error('这个 dot 有多个账号连接记录，请在 Chrome 中确认账号后重新识别。');
      }
      const same = s.dot && sameDotConnection(s.dot, profile);
      s.dot = { ...profile, accountId: profile.accountId || (same ? s.dot!.accountId : '') };
      return same;
    });
  }
  private async connect(change: (state: BridgeState) => boolean | void): Promise<void> {
    await this.update(s => {
      const previous = connectionKey(s), saved = { ...progress(s), dot: s.dot };
      const same = change(s);
      const next = connectionKey(s);
      if (!same && previous && next && previous !== next) {
        s.savedConnections ??= {};
        s.savedConnections[previous] = saved;
        Object.assign(s, s.savedConnections[next] ? progress(s.savedConnections[next]) : { weixinCursor: '', weixinPrimed: false, dotCursor: undefined, dotPending: [], dotPendingSince: undefined, contextToken: undefined, weixinSendError: undefined, inbound: [], outbound: [] });
        delete s.savedConnections[next];
        s.enabled = false;
      }
    });
  }
  async load(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      const contents = await readFile(join(this.directory, 'state.json'), 'utf8');
      const value = JSON.parse(contents);
      if (value.version !== 1 || !Array.isArray(value.inbound) || !Array.isArray(value.outbound)) throw new Error('连接记录格式不兼容，请保留数据并更新程序。');
      this.data = { ...emptyState(), ...value };
      this.lastWrite = contents;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  async update(change: (state: BridgeState) => void): Promise<void> {
    const operation = this.writes.then(async () => {
      const next = structuredClone(this.data);
      change(next);
      compactHistory(next, this.historyLimit);
      const contents = JSON.stringify(next);
      if (contents === this.lastWrite) return;
      const target = join(this.directory, 'state.json');
      await writeFile(`${target}.tmp`, contents, { mode: 0o600 });
      await rename(`${target}.tmp`, target);
      this.data = next;
      this.lastWrite = contents;
    });
    this.writes = operation.catch(() => {});
    return operation;
  }
}
