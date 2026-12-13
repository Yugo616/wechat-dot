import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { debuglog } from 'node:util';
import type { Config } from './config';
import type { AppStatus, BacklogSelection, BridgeTask, DotAttachment, InboundJob, LocalFile, RetryStatus, WeixinItem } from './types';
import { countBacklog, discardHeldContent, isHeld, manageBacklog } from './backlog';
import { StateStore } from './state';
import { WeixinClient, WeixinExpiredError, WeixinSendRejectedError } from './weixin/client';
import { DotClient, DotRemoteBusyError } from './dot/client';
import { DotAccessError } from './dot/errors';
import { acceptDot, acceptWeixin, expireBacklog, nextInbound, splitText } from './queue';
import { MediaStore, MessageContentError } from './media';
import { WeixinMedia } from './weixin/media';
import { silkToWav } from './weixin/voice';
import { connectionRetry } from './status';
import { cardText, ChatMenu, screenText, seeScreen } from './remote/chat';
import type { ChatAction } from './remote/types';

class ExpiredMessageError extends Error {}
function lastContext(jobs: InboundJob[]): string | undefined {
  for (let i = jobs.length - 1; i >= 0; --i) if (jobs[i].message.context_token) return jobs[i].id;
}

// A single pending signal also covers arrivals while the worker is busy.
class Wake {
  private pending = false;
  private resolve?: () => void;
  notify() {
    if (this.resolve) this.resolve();
    else this.pending = true;
  }
  async wait(signal: AbortSignal, ms?: number): Promise<void> {
    if (this.pending || signal.aborted || ms === 0) { this.pending = false; return; }
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        this.resolve = undefined;
        resolve();
      };
      const timer = ms === undefined ? undefined : setTimeout(finish, ms);
      this.resolve = finish;
      signal.addEventListener('abort', finish, { once: true });
    });
  }
}

async function filesAvailable(files: LocalFile[]): Promise<boolean> {
  try { await Promise.all(files.map(file => access(file.path))); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

export class Bridge {
  private controller?: AbortController;
  private tasks?: Promise<void>;
  private starting?: Promise<void>;
  private readonly workers = new Map<BridgeTask, Wake>();
  private wakeReplies(): void {
    this.workers.get('textSend')?.notify();
    this.workers.get('mediaSend')?.notify();
    this.workers.get('linkSend')?.notify();
  }
  private failures = new Map<BridgeTask, { error: Error; retry?: RetryStatus }>();
  private readonly media: MediaStore;
  private readonly chat: ChatMenu;
  private readonly weixinMedia: WeixinMedia;
  constructor(readonly store: StateStore, readonly weixin: WeixinClient, readonly dot: DotClient, readonly config: Config, readonly status: (patch: Partial<AppStatus>) => void,
    private remote?: { link(): Promise<string>; close(): Promise<void> }) {
    this.media = new MediaStore(store.directory, config.storage);
    this.chat = new ChatMenu(config.storage.maxBacklogAgeMs);
    this.weixinMedia = new WeixinMedia(weixin, this.media);
  }
  async primeWeixin(signal?: AbortSignal): Promise<void> {
    if (this.store.data.weixinPrimed) return;
    let cursor = this.store.data.weixinCursor;
    while (true) {
      const page = await this.weixin.request<any>('/ilink/bot/getupdates', { get_updates_buf: cursor }, { signal, timeout: this.config.weixin.longPollTimeoutMs }).catch(e => {
        if (e.name === 'TimeoutError') return {}; throw e;
      });
      signal?.throwIfAborted();
      const previous = cursor; cursor = page.get_updates_buf ?? cursor;
      await this.store.update(s => {
        s.weixinCursor = cursor;
        for (const msg of page.msgs ?? []) if (msg.from_user_id === s.weixin?.userId && msg.context_token) s.contextToken = msg.context_token;
      });
      if (!page.msgs?.length || cursor === previous) break;
    }
    await this.store.update(s => { s.weixinPrimed = true; });
  }
  async start(): Promise<void> {
    if (this.controller?.signal.aborted) await this.pause();
    if (this.controller) return this.starting;
    if (!this.store.data.weixin || !this.dot.profile) throw new Error('请先连接微信和 dot。');
    const controller = this.controller = new AbortController();
    this.starting = (async () => {
      this.status({ detail: '正在同步收取位置…', skippedMessages: countBacklog(this.store.data) });
      await this.primeWeixin(controller.signal);
      if (this.store.data.dotCursor === undefined) {
        const baseline = await this.dot.baseline();
        await this.store.update(s => { s.dotCursor = baseline.cursor; s.dotPending = baseline.pending; });
      }
      if (controller.signal.aborted) return;
      await this.expire();
      const keep = new Set([this.store.data, ...Object.values(this.store.data.savedConnections ?? {})].flatMap(s => [
        ...s.inbound.filter(j => j.phase !== 'done' || j.composing || isHeld(j)).flatMap(j => j.prepared?.files.map(f => f.path) ?? []),
        ...s.outbound.filter(j => j.phase !== 'done' || isHeld(j)).flatMap(j => Object.values(j.media ?? {}).map(m => m.file.path))
      ]));
      await this.media.cleanup(keep);
      if (controller.signal.aborted) return;
      await this.store.update(s => { s.enabled = true; });
      if (controller.signal.aborted) return;
      this.failures.clear();
      this.chat.reset();
      this.status({ running: true, detail: '现在可以在微信里聊天了。', needsReview: false, problem: undefined, weixinRetry: undefined, dotRetry: undefined, retries: {} });
      const signal = controller.signal, interval = this.config.dot.pollIntervalMs;
      const activeInterval = Math.min(interval, this.config.dot.activePollIntervalMs);
      let activeUntil = 0, lastCheck = 0;
      const onUpdate = () => this.workers.get('dotReceive')?.notify();
      const onRemote = (active: boolean) => { if (active) this.chat.reset(); else this.workers.get('dotSend')?.notify(); };
      this.dot.on?.('update', onUpdate);
      this.dot.on?.('remote-active', onRemote);
      this.tasks = Promise.all([
        this.loop('weixinReceive', this.config.weixin.retryDelayMs, signal, async () => {
          const started = Date.now();
          const page = await this.weixin.updates(this.store.data.weixinCursor, signal);
          if (signal.aborted) return;
          const received = await acceptWeixin(this.store, page.msgs ?? [], page.get_updates_buf);
          if (received) { this.workers.get('dotSend')?.notify(); this.wakeReplies(); }
          this.status({ weixin: 'ready', weixinDetail: '扫码绑定已保存', weixinSendError: this.store.data.weixinSendError });
          return received ? 0 : Math.max(0, this.config.weixin.retryDelayMs - (Date.now() - started));
        }),
        this.loop('dotReceive', interval, signal, async () => {
          const remaining = lastCheck + activeInterval - Date.now();
          if (remaining > 0) await delay(remaining, undefined, { signal });
          await this.expire();
          signal.throwIfAborted();
          lastCheck = Date.now();
          const messages = await this.dot.messages(this.store.data.dotCursor ?? '', this.store.data.dotPending);
          if (signal.aborted) return;
          this.skipped(await acceptDot(this.store, messages, this.dot.members, this.config.storage.maxBacklogAgeMs));
          if (messages.length) this.wakeReplies();
          this.status({ dot: 'ready', dotDetail: this.dot.profile?.name ?? '我的 dot' });
          return Date.now() < activeUntil ? activeInterval : interval;
        }),
        this.loop('dotSend', interval, signal, async () => {
          const job = nextInbound(this.store.data);
          await this.submit(signal);
          const next = nextInbound(this.store.data);
          if (job && job.id !== next?.id) {
            if (this.store.data.inbound.find(j => j.id === job.id)?.dotMessageId) {
              activeUntil = Date.now() + this.config.dot.activePollWindowMs;
              onUpdate();
            } else this.wakeReplies();
            if (next) return 0;
          }
          if (next) return interval;
        }),
        this.loop('textSend', interval, signal, () => this.deliver(signal, 'text')),
        this.loop('mediaSend', interval, signal, () => this.deliver(signal, 'media')),
        this.loop('linkSend', interval, signal, () => this.deliver(signal, 'link'))
      ]).then(() => {}).finally(() => {
        this.dot.off?.('update', onUpdate);
        this.dot.off?.('remote-active', onRemote);
        this.workers.clear();
      });
    })();
    try { await this.starting; }
    catch (e) {
      if (!controller.signal.aborted) {
        if (e instanceof DotAccessError || e instanceof WeixinExpiredError) await this.stopForAccess(e);
        this.controller = undefined;
        throw e;
      }
    }
    finally { this.starting = undefined; }
  }
  async pause(): Promise<void> {
    this.controller?.abort();
    await this.remote?.close();
    await this.starting?.catch(() => {});
    await this.tasks;
    this.controller = undefined;
    await this.store.update(s => { s.enabled = false; });
    this.failures.clear();
    this.status({ running: false, detail: '点击开始转发，即可在微信里聊天。', problem: undefined, weixinRetry: undefined, dotRetry: undefined, retries: {} });
  }
  private skipped(count: number): void {
    if (!count) return;
    this.status({ skippedMessages: countBacklog(this.store.data) });
  }
  async manageBacklog(action: 'restore' | 'clear', selection: BacklogSelection): Promise<number> {
    const changed = await manageBacklog(this.store, action, selection);
    if (changed && action === 'restore') {
      this.workers.get('dotSend')?.notify();
      this.workers.get('dotReceive')?.notify();
      this.wakeReplies();
    }
    this.status({ skippedMessages: countBacklog(this.store.data) });
    return changed;
  }
  private async expire(): Promise<void> {
    this.skipped(await expireBacklog(this.store, this.config.storage.maxBacklogAgeMs));
  }
  private publishFailures(): void {
    const retries: AppStatus['retries'] = {};
    let problem: string | undefined, weixinRetry: string | undefined, dotRetry: string | undefined;
    for (const [task, failure] of this.failures) {
      if (failure.retry) {
        retries[task] = { ...failure.retry };
        const text = connectionRetry(failure.error) ?? (task === 'linkSend' ? '正在重新获取操作页链接。' : '附件暂未送达，正在自动重试。新的文字消息可以继续收发。');
        if (task === 'weixinReceive' || task === 'textSend') weixinRetry = text;
        else dotRetry = text;
      } else problem ??= failure.error.message;
    }
    this.status({ retries, problem, weixinRetry, dotRetry, needsReview: Boolean(this.failures.get('dotSend') && !this.failures.get('dotSend')!.retry && nextInbound(this.store.data)?.phase === 'sending') });
  }
  private async loop(task: BridgeTask, interval: number, signal: AbortSignal, operation: () => Promise<number | void>): Promise<void> {
    const wake = new Wake();
    this.workers.set(task, wake);
    while (!signal.aborted) {
      try {
        const previous = this.failures.get(task);
        if (previous?.retry) {
          previous.retry = { attempt: previous.retry.attempt + 1 };
          this.publishFailures();
        }
        const pause = await operation();
        if (signal.aborted) break;
        if (this.failures.delete(task)) this.publishFailures();
        await wake.wait(signal, pause ?? undefined);
      } catch (e) {
        if (signal.aborted) break;
        if (e instanceof DotAccessError || e instanceof WeixinExpiredError) { await this.stopForAccess(e); break; }
        const retryable = connectionRetry(e) || task === 'mediaSend' || task === 'linkSend' || /会自动重试/.test((e as Error).message);
        this.failures.set(task, { error: e as Error, retry: retryable ? { attempt: this.failures.get(task)?.retry?.attempt ?? 1, nextRetryAt: Date.now() + interval } : undefined });
        if (task === 'weixinReceive') this.status({ weixin: retryable ? 'ready' : 'error', weixinDetail: retryable ? '扫码绑定已保存' : (e as Error).message });
        this.publishFailures();
        // Traffic must not short-circuit a network retry cooldown.
        if (retryable) await delay(interval, undefined, { signal }).catch(() => {});
        else await wake.wait(signal, interval);
      }
    }
  }
  private async stopForAccess(error: DotAccessError | WeixinExpiredError): Promise<void> {
    this.controller?.abort();
    await this.remote?.close();
    await this.store.update(s => { s.enabled = false; });
    this.failures.clear();
    this.status({ running: false, ...(error instanceof WeixinExpiredError ? { weixin: 'error', weixinDetail: error.message } : { dot: 'error', dotDetail: error.message }), problem: error.message, weixinRetry: undefined, dotRetry: undefined, retries: {},
      needsReview: nextInbound(this.store.data)?.phase === 'sending' });
  }
  private async submit(signal?: AbortSignal): Promise<void> {
    if (this.dot.remoteActive) return;
    try { await this.submitNext(signal); }
    catch (error) { if (!(error instanceof DotRemoteBusyError)) throw error; }
  }
  private async chatAction(job: InboundJob, action: ChatAction | string, signal?: AbortSignal): Promise<void> {
    const id = `chat-control:${job.id}`;
    // A button can commit a change. Record consumption before dispatch, including on restart.
    await this.store.update(s => {
      signal?.throwIfAborted();
      s.inbound.find(j => j.id === job.id)!.phase = 'done';
    });
    let text = typeof action === 'string' ? action : '', file: LocalFile | undefined;
    if (typeof action !== 'string') {
      try {
        signal?.throwIfAborted();
        const result = await this.dot.interact(action);
        signal?.throwIfAborted();
        if (result.image) {
          file = await this.media.save(this.store.data.weixin!.botId + ':' + id, 'dot.jpg', Buffer.from(result.image, 'base64'), 'image/jpeg');
          this.chat.stage(id, result.controls, result.grid);
          text = screenText(result.controls, this.config.weixin.maxTextLength, result.grid, result.title);
        } else text = action.kind === 'choice' ? `已点击「${action.label}」。` : '已操作。';
        this.workers.get('dotReceive')?.notify();
      } catch (error) {
        if (signal?.aborted) return;
        if (error instanceof DotAccessError) throw error;
        debuglog('wechat-dot-controls')('%s: %s', action.kind, (error as Error).message);
        text = ['screen', 'grid', 'original'].includes(action.kind) ? '暂时看不到画面，发「看画面」获取可选操作，或发「打开操作页」。'
          : /画面变了|找不到原卡片/.test((error as Error).message) ? (error as Error).message : '操作结果未确认，没有重复操作。' + seeScreen;
      }
    }
    const part = splitText(text, this.config.weixin.maxTextLength).length;
    await this.store.update(s => {
      const attachments = file ? [{ id, name: file.name, mime: file.mime, snapshot: true }] : [];
      s.outbound.push({ id, phase: 'pending', part: 0, queuedAt: Date.now(), ...(file ? { media: { [part]: { file } } } : {}),
        message: { id, text, attachments, complete: true, createdAt: new Date().toISOString() } });
    });
    this.wakeReplies();
  }
  private async submitNext(signal?: AbortSignal): Promise<void> {
    await this.expire();
    for (const expired of this.store.data.inbound.filter(j => j.expired && j.composing)) {
      await this.dot.clearDraft(expired.prepared?.text ?? expired.text ?? '', expired.prepared?.files ?? []);
      await this.store.update(s => { const job = s.inbound.find(j => j.id === expired.id)!; delete job.composing; if (job.dismissed) discardHeldContent(job); });
    }
    signal?.throwIfAborted();
    const job = nextInbound(this.store.data);
    if (!job) return;
    const items = job.message.item_list ?? [];
    const command = this.remote && job.phase === 'pending' && items.length === 1 && !items[0].ref_msg && items[0].text_item?.text?.trim();
    if (command && command !== '打开操作页') {
      const action = this.chat.parse(command);
      if (action) return this.chatAction(job, job.restoredAt ? '旧操作已过期。' + seeScreen : action, signal);
    }
    if (command === '打开操作页') {
      await this.store.update(s => {
        s.inbound.find(j => j.id === job.id)!.phase = 'done';
        const id = `operation-page:${job.id}`;
        if (!s.outbound.some(j => j.id === id)) s.outbound.push({ id, phase: 'pending', part: 0, queuedAt: Date.now(),
          message: { id, text: '', attachments: [], complete: true, createdAt: new Date().toISOString(), interactive: { kind: 'card' } } });
      });
      return;
    }
    if (job.phase === 'sending') {
      const found = job.requestId && await this.dot.findRequest(job.requestId, job.beforeCursor ?? '');
      if (found) {
        await this.store.update(s => { const j = s.inbound.find(j => j.id === job.id)!; j.phase = 'done'; j.dotMessageId = found; });
        this.status({ needsReview: false, detail: '消息已送到 dot。' }); return;
      }
      throw new Error('上一条消息的发送结果尚未确认。请打开 ChatGPT 核对，再选择「已收到」或「重试」。');
    }
    let prepared: { text: string; files: LocalFile[] };
    try {
      prepared = job.prepared && await filesAvailable(job.prepared.files) ? job.prepared : await this.prepare(job);
      if (!prepared.text.trim() && !prepared.files.length) throw new MessageContentError('这条消息没有可发送的文字、图片或文件，请改发文字、图片或文件。');
    } catch (error) {
      if (!(error instanceof MessageContentError)) throw error;
      const detail = `已跳过这条消息：${error.message}`;
      await this.store.update(s => {
        const pending = s.inbound.find(j => j.id === job.id)!;
        pending.phase = 'done'; pending.lastError = error.message;
        const id = `input-error:${job.id}`;
        if (!s.outbound.some(j => j.id === id)) s.outbound.push({ id, phase: 'pending', part: 0, message: { id, text: `WeChat Dot：${detail}`, attachments: [], complete: true, createdAt: new Date().toISOString() } });
      });
      this.status({ detail, needsReview: false });
      return;
    }
    await this.expire();
    signal?.throwIfAborted();
    if (this.store.data.inbound.find(j => j.id === job.id)!.expired) return;
    const { text, files } = prepared;
    const id = await this.dot.send(text, files, async requestId => {
      await this.store.update(s => { s.inbound.find(j => j.id === job.id)!.requestId = requestId; });
    }, async () => {
      signal?.throwIfAborted();
      await this.expire();
      signal?.throwIfAborted();
      if (this.store.data.inbound.find(j => j.id === job.id)!.expired) throw new ExpiredMessageError();
      await this.store.update(s => { signal?.throwIfAborted(); const j = s.inbound.find(j => j.id === job.id)!; if (j.expired) throw new ExpiredMessageError(); j.phase = 'sending'; j.text = text; j.beforeCursor = s.dotCursor; });
      if (signal?.aborted) {
        await this.store.update(s => { const j = s.inbound.find(j => j.id === job.id)!; if (!j.expired) j.phase = 'pending'; });
        signal.throwIfAborted();
      }
    }, {
      resume: !!job.composing,
      begin: () => this.store.update(s => { s.inbound.find(j => j.id === job.id)!.composing = true; }),
      reset: () => this.store.update(s => { delete s.inbound.find(j => j.id === job.id)!.composing; }),
      notSubmitted: () => this.store.update(s => { const j = s.inbound.find(j => j.id === job.id)!; if (!j.expired) j.phase = 'pending'; })
    }).catch(async error => {
      if (error instanceof ExpiredMessageError || error instanceof DotRemoteBusyError) return undefined;
      await this.store.update(s => { s.inbound.find(j => j.id === job.id)!.lastError = (error as Error).message; });
      throw error;
    });
    if (!id) return;
    await this.store.update(s => { const j = s.inbound.find(j => j.id === job.id)!; j.phase = 'done'; j.dotMessageId = id; delete j.composing; delete j.lastError; });
    this.status({ detail: '消息已送到 dot，等它回复。', needsReview: false });
  }
  private async prepare(job: InboundJob): Promise<{ text: string; files: LocalFile[] }> {
    const texts: string[] = [], files: LocalFile[] = [];
    for (const [index, item] of (job.message.item_list ?? []).entries()) {
      const ref = item.ref_msg?.message_item;
      const quote = ref?.text_item?.text?.trim() || ref?.voice_item?.text?.trim() || ref?.file_item?.file_name || item.ref_msg?.title?.trim();
      if (quote && (item.text_item?.text?.trim() || item.voice_item || item.file_item || item.image_item)) texts.push(`引用「${quote}」`);
      if (item.text_item?.text) texts.push(item.text_item.text);
      const key = `${this.store.data.weixin?.botId}:${job.id}:${index}`;
      if (item.image_item || item.file_item) {
        this.status({ detail: '正在接收微信附件…' });
        files.push(await this.weixinMedia.download(item, key));
      }
      if (item.voice_item) {
        if (item.voice_item.text?.trim()) texts.push(item.voice_item.text.trim());
        else {
          this.status({ detail: '正在识别语音…' });
          const voice = await this.weixinMedia.download(item, key);
          const wav = await silkToWav(await this.media.read(voice), this.config.weixin.voiceSampleRate);
          const file = await this.media.save(key, '语音.wav', wav, 'audio/wav');
          texts.push(await this.dot.transcribe(file));
        }
      }
    }
    const prepared = { text: texts.join('\n'), files };
    if (files.length || job.message.item_list?.some(item => item.voice_item)) {
      await this.store.update(s => { s.inbound.find(j => j.id === job.id)!.prepared = prepared; });
    }
    return prepared;
  }
  private async deliver(signal: AbortSignal, kind: 'text' | 'media' | 'link' | 'all' = 'all'): Promise<void> {
    await this.expire();
    if (!this.store.data.contextToken || this.store.data.weixinSendError) return;
    for (const job of this.store.data.outbound.filter(j => j.phase !== 'done' && j.message.complete)) {
      const parts: Array<{ text?: string; attachment?: DotAttachment; interactive?: boolean }> = [
        ...splitText(job.message.text, this.config.weixin.maxTextLength).map(text => ({ text })),
        ...job.message.attachments.map(attachment => ({ attachment })),
        ...(job.message.interactive ? [{ interactive: true }] : [])
      ];
      if (job.part >= parts.length && (kind === 'text' || kind === 'all')) {
        await this.store.update(s => { s.outbound.find(j => j.id === job.id)!.phase = 'done'; });
      }
      for (let i = job.part; i < parts.length; i++) {
        if (signal.aborted) return;
        const owner = parts[i].attachment ? 'media' : job.id.startsWith('operation-page:') ? 'link' : 'text';
        if (kind !== 'all' && kind !== owner) break;
        await this.expire();
        if (signal.aborted) return;
        if (this.store.data.outbound.find(j => j.id === job.id)!.phase === 'done') break;
        const clientId = createHash('sha256').update(`${this.store.data.weixin!.botId}:${job.id}:${i}`).digest('hex');
        let item: WeixinItem;
        if (parts[i].attachment) {
          this.status({ detail: '正在把 dot 的附件发到微信…' });
          let contentError = this.store.data.outbound.find(j => j.id === job.id)!.contentErrors?.[i];
          try {
            if (contentError) throw new MessageContentError(contentError);
            let cached = this.store.data.outbound.find(j => j.id === job.id)!.media?.[i];
            if (cached && !cached.item && !await filesAvailable([cached.file])) cached = undefined;
            if (!cached) {
              if (parts[i].attachment!.snapshot) throw new MessageContentError('画面已过期，请重新发「看画面」。');
              const file = await this.dot.download(parts[i].attachment!, this.media);
              await this.store.update(s => { (s.outbound.find(j => j.id === job.id)!.media ??= {})[i] = { file }; });
              cached = { file };
            }
            item = cached.item ?? await this.weixinMedia.upload(cached.file);
            if (!cached.item) await this.store.update(s => { s.outbound.find(j => j.id === job.id)!.media![i].item = item; });
          } catch (error) {
            if (!(error instanceof MessageContentError)) throw error;
            contentError = error.message;
            await this.store.update(s => { (s.outbound.find(j => j.id === job.id)!.contentErrors ??= {})[i] = contentError!; });
            item = { type: 1, text_item: { text: `WeChat Dot：附件「${parts[i].attachment!.name}」无法转发。${contentError}\n可在 dot 中查看原文件。` } };
          }
        } else if (parts[i].interactive) {
          const link = job.id.startsWith('operation-page:') ? await this.remote?.link() : undefined;
          const text = link ? `打开操作页：\n${link}\n链接失效后，发「打开操作页」重新获取。`
            : this.remote ? cardText(job.message.interactive!, this.config.weixin.maxTextLength) : 'dot 有一项互动操作，请在 ChatGPT 中处理。';
          item = { type: 1, text_item: { text } };
        } else item = { type: 1, text_item: { text: parts[i].text! } };
        if (signal.aborted) return;
        await this.expire();
        if (signal.aborted) return;
        if (this.store.data.outbound.find(j => j.id === job.id)!.phase === 'done') break;
        if (this.store.data.weixinSendError) return;
        const context = this.store.data.contextToken!;
        const lastContextMessageId = lastContext(this.store.data.inbound);
        try { await this.weixin.send([item], context, clientId); }
        catch (error) {
          if (!(error instanceof WeixinSendRejectedError)) throw error;
          await this.store.update(s => {
            if (s.contextToken === context && lastContext(s.inbound) === lastContextMessageId) s.weixinSendError = error.message;
          });
          this.status({ weixinSendError: this.store.data.weixinSendError });
          return;
        }
        const finished = i + 1 === parts.length;
        await this.store.update(s => {
          const current = s.outbound.find(j => j.id === job.id)!;
          current.part = i + 1;
          if (finished) { current.phase = 'done'; delete current.expired; }
        });
        if (finished) {
          this.chat.delivered(job.id, job.message.interactive?.options);
          this.status({ detail: 'dot 的回复已送到微信。' });
        }
        else if (owner === 'media' && parts[i + 1].interactive) this.workers.get('textSend')?.notify();
        else if (owner === 'text' && parts[i + 1].attachment) this.workers.get('mediaSend')?.notify();
      }
    }
  }
  async resolveUncertain(retry: boolean): Promise<void> {
    await this.store.update(s => { const job = nextInbound(s); if (job?.phase === 'sending') { job.phase = retry ? 'pending' : 'done'; delete job.lastError; if (retry) delete job.requestId; } });
    this.workers.get('dotSend')?.notify();
    this.status({ needsReview: false });
  }
}
