import { DotBrowser } from './browser';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../config';
import type { DotAttachment, DotProfile, LocalFile } from '../types';
import { MessageContentError, type MediaStore } from '../media';
import { collectNewMessages, messageBaseline } from './protocol';
import { DotAccessError } from './errors';
import { ExtensionBrowser } from './extension-browser';
import { sameDotConnection } from './profile';
import type { ChatAction, ChatResult, RemoteFrame, RemoteInput } from '../remote/types';

export class DotRemoteBusyError extends Error {
  constructor() { super('正在手机上操作 dot，结束后会继续发送微信消息。'); }
}

export class DotClient extends EventEmitter {
  window?: DotBrowser;
  profile?: DotProfile;
  members = new Set<string>();
  private headers: Record<string, string> = {};
  private prefix: string;
  private opening?: Promise<void>;
  private pageTask?: Promise<unknown>;
  private remoteBinding?: { id: string; browser: DotBrowser; profile: DotProfile };
  private remoteSession?: { id: string; browser: DotBrowser; profile: DotProfile; ready?: Promise<void>; modal?: boolean };
  private remoteClosing?: Promise<void>;
  private posts = new Map<string, { requestId: string; text: string }>();
  private pending?: { text: string; fileIds: string[]; resolve: (id: string) => void; reject: (e: Error) => void; onRequest: (id: string) => Promise<void> };
  private uploading?: { requests: Set<string>; ids: string[]; expected: number; resolve: (ids: string[]) => void; reject: (error: Error) => void };
  constructor(readonly config: Config['dot']) { super(); this.prefix = config.apiPrefixes[0]; }
  get isOpening(): boolean { return Boolean(this.opening); }
  get remoteActive(): boolean { return Boolean(this.remoteSession || this.remoteClosing); }
  private createBrowser(): DotBrowser { return this.config.browser === 'embedded' ? new DotBrowser(this.config) : new ExtensionBrowser(this.config); }

  async login(): Promise<boolean> {
    await this.dispose(); this.profile = undefined;
    await this.openBrowser(browser => browser.login());
    return this.window!.manualLogin;
  }
  async finishLogin(): Promise<void> {
    if (this.opening) await this.opening;
    if (!this.window?.manualLogin) return;
    const browser = this.window;
    const transition = this.opening = Promise.resolve().then(async () => {
      const reused = await browser.finishLogin?.();
      if (this.window !== browser) throw new Error('ChatGPT 浏览器已关闭。');
      if (reused) return;
      const closing = this.dispose();
      this.opening = transition;
      await closing;
      if (this.opening !== transition) throw new Error('ChatGPT 浏览器已关闭。');
      await this.openBrowser(browser => browser.open(false));
    });
    try { await transition; }
    finally { if (this.opening === transition) this.opening = undefined; }
  }
  private listen(browser: DotBrowser): void {
    browser.on('network', (method, params) => { if (this.window === browser) void this.observe(method, params).catch(e => this.emit('problem', e)); });
    browser.on('loaded', () => { if (this.window === browser) this.emit('loaded'); });
    browser.on('problem', e => { if (this.window === browser) this.emit('problem', e); });
    browser.on('progress', message => { if (this.window === browser) this.emit('progress', message); });
    browser.on('closed', () => {
      if (this.window !== browser) return;
      void this.endRemote();
      this.window = undefined; this.profile = undefined; this.headers = {}; this.members = new Set();
      this.emit('closed');
    });
  }

  async open(show = true): Promise<void> {
    if (this.opening) await this.opening;
    if (this.window) { if (show) await this.window.show(); return; }
    await this.openBrowser(browser => browser.open(show));
  }
  private async openBrowser(start: (browser: DotBrowser) => Promise<void>): Promise<void> {
    const browser = this.window = this.createBrowser();
    this.listen(browser);
    const opening = this.opening = Promise.resolve().then(async () => {
      await start(browser);
      if (this.window !== browser) throw new Error('ChatGPT 浏览器已断开，正在恢复。');
    }).catch(async error => {
      if (this.window === browser) this.window = undefined;
      await browser.dispose(); throw error;
    });
    try { await opening; }
    finally { if (this.opening === opening) this.opening = undefined; }
  }

  private async observe(method: string, p: any): Promise<void> {
    if (method === 'Remote.dialog') {
      if (this.remoteSession && p.sessionId === this.remoteSession.id) this.remoteSession.modal = p.open;
      return;
    }
    if (method === 'Remote.closed') { if (p.sessionId && p.sessionId === this.remoteSession?.id) await this.endRemote(p.reason ?? 'closed'); return; }
    if (method === 'Remote.bindingClosed') { if (p.bindingId === this.remoteBinding?.id) await this.endRemote(p.reason ?? 'closed'); return; }
    if (method === 'Network.requestWillBeSent') {
      const request = p.request, url = new URL(request.url);
      if (url.origin !== new URL(this.config.homeUrl).origin) return;
      const prefix = this.config.apiPrefixes.find(prefix => url.pathname.startsWith(`${prefix}/`));
      if (!prefix) return;
      this.prefix = prefix;
      for (const [key, value] of Object.entries(request.headers)) {
        if (key.toLowerCase() === 'chatgpt-account-id' && this.remoteBinding?.profile.accountId && value !== this.remoteBinding.profile.accountId) await this.endRemote('identity');
        if (['authorization', 'chatgpt-account-id'].includes(key.toLowerCase())) this.headers[key.toLowerCase()] = String(value);
      }
      if (request.method === 'POST' && this.uploading && url.pathname === this.prefix + this.path(this.config.filesPath).replace(/\/$/, '')) this.uploading.requests.add(p.requestId);
      if (request.method === 'POST' && this.profile && url.pathname === this.prefix + this.path(this.config.messagesPath)) {
        const body = JSON.parse(request.postData ?? '{}');
        const id = body.request_id ?? body.idempotency_token;
        if (id && this.pending && (body.content?.text ?? '') === this.pending.text && this.pending.fileIds.every(id => body.content?.attachments?.some((a: any) => a.file_id === id))) {
          this.posts.set(p.requestId, { requestId: id, text: body.content?.text ?? '' });
          await this.pending.onRequest(id);
        }
      }
    } else if (method === 'Network.responseReceived' && this.uploading?.requests.has(p.requestId) && p.response.status >= 400) {
      this.uploading.reject(p.response.status === 401 || p.response.status === 403 ? new DotAccessError(p.response.status) : new Error(`dot 附件上传失败（HTTP ${p.response.status}），请打开 dot 检查后重试。`));
    } else if (method === 'Network.loadingFailed' && this.uploading?.requests.has(p.requestId)) {
      this.uploading.reject(new Error('dot 附件上传中断，请打开 dot 检查后重试。'));
    } else if (method === 'Network.loadingFinished' && this.uploading?.requests.has(p.requestId)) {
      const uploading = this.uploading;
      const response = await this.window!.command('Network.getResponseBody', { requestId: p.requestId });
      const data = JSON.parse(response.base64Encoded ? Buffer.from(response.body, 'base64').toString() : response.body);
      if (!data.id) uploading.reject(new Error('dot 没有确认附件上传，请打开 dot 检查后重试。'));
      else { uploading.ids.push(data.id); if (uploading.ids.length === uploading.expected) uploading.resolve(uploading.ids); }
    } else if (method === 'Network.loadingFinished' && this.posts.has(p.requestId)) {
      const post = this.posts.get(p.requestId)!;
      this.posts.delete(p.requestId);
      const result = await this.window!.command('Network.getResponseBody', { requestId: p.requestId });
      const data = JSON.parse(result.base64Encoded ? Buffer.from(result.body, 'base64').toString() : result.body);
      const id = data.id ?? data.message?.id;
      if (!id) this.pending?.reject(new Error('ChatGPT 没有确认发送结果，请打开 ChatGPT 核对这一条消息。'));
      else if (this.pending?.text === post.text) this.pending.resolve(id);
    } else if (method === 'Network.webSocketFrameReceived' || method === 'Network.eventSourceMessageReceived') {
      this.emit('update');
    }
  }

  path(template: string, fileId = ''): string {
    return template.replace('{roomId}', encodeURIComponent(this.profile?.roomId ?? '')).replace('{fileId}', encodeURIComponent(fileId));
  }
  async api(path: string): Promise<any> {
    if (!this.window) throw new Error('ChatGPT 浏览器已断开，正在恢复。');
    const url = new URL(this.prefix + path, this.config.homeUrl).href;
    const result = await this.window.run('request', { url, headers: this.headers, timeoutMs: this.config.requestTimeoutMs });
    return this.json(result);
  }
  private json(result: { status: number; text: string }): any {
    if (result.status === 401 || result.status === 403) throw new DotAccessError(result.status);
    if (result.status >= 400) throw new Error(`ChatGPT 请求失败（HTTP ${result.status}），请打开 ChatGPT 检查。`);
    try { return JSON.parse(result.text); } catch { throw new Error('ChatGPT 页面尚未就绪，请完成登录。'); }
  }
  async discover(): Promise<DotProfile> {
    await this.open(false);
    if (this.window!.manualLogin) throw new Error('在 Chrome 中登录后，点击「登录完成，识别 dot」。');
    if (new URL(await this.window!.url()).origin !== new URL(this.config.homeUrl).origin) throw new Error('请在浏览器中完成 ChatGPT 登录。');
    const session = await this.window!.run('request', { url: this.config.sessionPath, timeoutMs: this.config.requestTimeoutMs });
    if (session.status === 401 || session.status === 403) throw new DotAccessError(session.status);
    const login = JSON.parse(session.text);
    if (!login.accessToken) { delete this.headers.authorization; throw new DotAccessError(401); }
    this.headers.authorization = `Bearer ${login.accessToken}`;
    const primary = await this.api(this.config.primaryPath);
    const selection = primary.selection;
    if (!selection?.available || !selection.thread_id) throw new Error('这个账号还没有可用的 dot，请先在 ChatGPT 中打开自己的 dot。');
    const profile = primary.profile ?? await this.api(this.config.profilePath.replace('{threadId}', encodeURIComponent(selection.thread_id)));
    const roomId = profile.messaging_room_id ?? selection.messaging_room_id;
    if (!roomId) throw new Error('请先在 ChatGPT 中和自己的 dot 说一句话，再点击重新识别。');
    const found: DotProfile = { id: profile.id ?? selection.aeon_id, name: profile.display_name || '我的 dot', roomId,
      accountId: this.headers['chatgpt-account-id'] ?? login.account?.id ?? '', userId: login.user?.id ?? '',
      url: new URL(this.config.conversationPath.replace('{threadId}', encodeURIComponent(selection.thread_id)), this.config.homeUrl).href };
    if (this.profile && !sameDotConnection(this.profile, found)) throw new Error('ChatGPT 账号或 dot 已切换，请暂停连接后重新登录。');
    found.accountId ||= this.profile?.accountId ?? '';
    this.profile = found;
    const room = await this.api(this.path(this.config.roomPath));
    this.members = new Set((room.members ?? []).filter((m: any) => m.aeon_id === found.id).map((m: any) => m.account_user_id));
    return found;
  }
  async showConversation(show = true): Promise<void> {
    await this.open(show);
    if (this.profile && await this.window!.url() !== this.profile.url) await this.window!.navigate(this.profile.url);
  }
  async baseline(): Promise<{ cursor: string; pending: string[] }> {
    const page = await this.api(`${this.path(this.config.messagesPath)}?limit=${this.config.historyPageSize}`);
    if (!Array.isArray(page.items)) throw new Error('dot 消息接口已变化，请检查更新。');
    return messageBaseline(page.items, this.members);
  }
  async messages(after: string, pending: string[] = []): Promise<any[]> {
    const unfinished = await Promise.all(pending.map(async id => {
      const page = await this.api(`${this.path(this.config.messagesPath)}?${new URLSearchParams({ around: id, limit: String(this.config.historyPageSize) })}`);
      if (!Array.isArray(page.items)) throw new Error('dot 消息接口已变化，请检查更新。');
      return page.items.filter((m: any) => m.id === id);
    }));
    const newer = await collectNewMessages(after, this.config.historyPageSize, (cursor, limit, before) => this.api(`${this.path(this.config.messagesPath)}?${new URLSearchParams({ ...(cursor ? { after: cursor } : {}), ...(before ? { before } : {}), limit: String(limit) })}`));
    return [...unfinished.flat(), ...newer];
  }
  async findRequest(requestId: string, after: string): Promise<string | undefined> {
    return (await this.messages(after)).find(m => m.request_id === requestId)?.id;
  }
  async transcribe(file: LocalFile): Promise<string> {
    if (!this.window) throw new Error('请先连接 dot。');
    const url = new URL(this.prefix + this.config.transcribePath, this.config.homeUrl).href;
    const result = this.json(await this.window.run('transcribe', { url, headers: this.headers, timeoutMs: this.config.uploadTimeoutMs, base64: (await readFile(file.path)).toString('base64'), name: file.name, mime: file.mime }));
    if (typeof result.text !== 'string') throw new Error('语音转写没有返回结果，会自动重试。');
    if (!result.text.trim()) throw new MessageContentError('这条语音没有识别出文字，请重新录一条或改发文字。');
    return result.text.trim();
  }
  async download(attachment: DotAttachment, store: MediaStore): Promise<LocalFile> {
    if (!this.window || !this.profile) throw new Error('请先连接 dot。');
    const file = attachment.url ? { download_url: attachment.url } : await this.api(this.path(this.config.filesPath, attachment.id));
    if (!file.download_url) throw new Error('dot 的附件还不能下载，请稍后重试。');
    const result = await this.window.run('download', { url: file.download_url, headers: this.headers, timeoutMs: this.config.uploadTimeoutMs, maxBytes: store.config.maxMediaBytes });
    if (result.sameOrigin && (result.status === 401 || result.status === 403)) throw new DotAccessError(result.status);
    if (result.status >= 400) throw new Error(`dot 附件下载失败（HTTP ${result.status}），请稍后重试。`);
    return store.save(`${this.profile.roomId}:${attachment.id}`, file.name || attachment.name, Buffer.from(result.base64, 'base64'), file.mime_type || result.mime || attachment.mime);
  }
  private async upload(files: LocalFile[]): Promise<string[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = new Promise<string[]>((resolve, reject) => {
      this.uploading = { requests: new Set(), ids: [], expected: files.length, resolve, reject };
      timer = setTimeout(() => reject(new Error('dot 附件上传超时，请打开 dot 检查后重试。')), this.config.uploadTimeoutMs);
    });
    try { return (await Promise.all([result, this.window!.setFiles(files.map(file => file.path))]))[0]; }
    finally { clearTimeout(timer); this.uploading = undefined; }
  }
  async clearDraft(text: string, files: LocalFile[]): Promise<void> {
    return this.writePage(() => this.clearPageDraft(text, files));
  }
  private async clearPageDraft(text: string, files: LocalFile[]): Promise<void> {
    if (!this.window || !this.profile) throw new Error('ChatGPT 浏览器已断开，正在恢复。');
    const page = this.window;
    if (await page.url() !== this.profile.url) await page.navigate(this.profile.url);
    const args = { composerSelectors: this.config.composerSelectors, attachmentSelectors: this.config.draftAttachmentSelectors, text, names: files.map(f => f.name) };
    if (!(await page.run('clear-draft', args))) throw new Error('ChatGPT 输入框已被修改，请打开 dot 处理其中的草稿。');
    if (files.length) {
      await page.navigate(this.profile.url);
      if (!(await page.run('clear-draft', { ...args, names: [] }))) throw new Error('过期的附件草稿尚未清理，请打开 dot 处理。');
    }
  }
  async send(text: string, files: LocalFile[], onRequest: (id: string) => Promise<void>, beforeSubmit: () => Promise<void>, preparation: { resume: boolean; begin: () => Promise<void>; reset: () => Promise<void>; notSubmitted: () => Promise<void> }): Promise<string> {
    return this.writePage(() => this.sendPageMessage(text, files, onRequest, beforeSubmit, preparation));
  }
  private async sendPageMessage(text: string, files: LocalFile[], onRequest: (id: string) => Promise<void>, beforeSubmit: () => Promise<void>, preparation: { resume: boolean; begin: () => Promise<void>; reset: () => Promise<void>; notSubmitted: () => Promise<void> }): Promise<string> {
    if (!this.profile || !this.window) throw new Error('请先连接 dot。');
    if (this.pending) throw new Error('上一条消息仍在发送。');
    await this.discover();
    const page = this.window;
    if (await page.url() !== this.profile.url) await this.window.navigate(this.profile.url);
    const composerArgs = { composerSelectors: this.config.composerSelectors, attachmentSelectors: this.config.draftAttachmentSelectors, text };
    if (preparation.resume && files.length) {
      if (!(await page.run('owned-draft', { ...composerArgs, names: files.map(f => f.name) }))) throw new Error('ChatGPT 输入框已被修改，请先处理其中的草稿再继续。');
      await page.navigate(this.profile.url);
      await preparation.reset();
    }
    const ready = await page.run('composer', { ...composerArgs, resumeDraft: preparation.resume });
    if (ready === 'attachment') throw new Error('ChatGPT 输入框里有附件或正在上传的文件，请先处理完再继续。');
    if (ready !== 'ready' && ready !== 'composed') throw new Error(ready === 'draft' ? 'ChatGPT 输入框里有未发送内容，请先发送或清空，再继续连接。' : '找不到 dot 输入框，请打开 ChatGPT，等页面加载完成后重试。');
    await preparation.begin();
    const fileIds = files.length ? await this.upload(files) : [];
    if (text && ready !== 'composed') {
      await page.run('focus-composer', composerArgs);
      await page.insertText(text);
    }
    const sendArgs = { ...composerArgs, sendSelectors: this.config.sendSelectors };
    const deadline = Date.now() + (files.length ? this.config.uploadTimeoutMs : this.config.requestTimeoutMs);
    while (!(await page.run('send-ready', sendArgs))) {
      if (Date.now() > deadline) throw new Error('dot 的发送按钮尚未准备好，消息已保留，会自动重试。');
      await delay(this.config.composerPollIntervalMs);
    }
    await beforeSubmit();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = new Promise<string>((resolve, reject) => {
        this.pending = { text, fileIds, resolve, reject, onRequest };
        timer = setTimeout(() => reject(new Error('ChatGPT 发送结果还未确认，请打开 ChatGPT 核对这一条消息。')), this.config.sendTimeoutMs);
      });
      const clicked = await page.run('send', sendArgs);
      if (!clicked) { await preparation.notSubmitted(); this.pending!.reject(new Error('dot 的发送按钮尚未准备好，消息已保留，会自动重试。')); }
      return await result;
    } finally { clearTimeout(timer); this.pending = undefined; }
  }
  async dispose(): Promise<void> {
    const remoteClosed = this.endRemote();
    this.opening = undefined;
    const browser = this.window;
    this.window = undefined; this.profile = undefined; this.headers = {}; this.members = new Set();
    await remoteClosed;
    await browser?.dispose();
  }

  private writePage<T>(operation: () => Promise<T>): Promise<T> {
    if (this.remoteActive) return Promise.reject(new DotRemoteBusyError());
    const task = (this.pageTask ?? Promise.resolve()).catch(() => {}).then(() => {
      if (this.remoteActive) throw new DotRemoteBusyError();
      return operation();
    });
    this.pageTask = task;
    return task.finally(() => { if (this.pageTask === task) this.pageTask = undefined; });
  }
  async beginRemote(): Promise<void> {
    if (this.remoteClosing) await this.remoteClosing;
    if (this.remoteSession) return this.remoteSession.ready;
    if (!this.window || !this.profile || this.window.manualLogin) throw new Error('请先连接自己的 dot。');
    const session = this.remoteSession = { id: randomUUID(), browser: this.window, profile: { ...this.profile }, ready: undefined as Promise<void> | undefined };
    session.ready = (async () => {
      await this.pageTask?.catch(() => {});
      this.checkRemoteSession(session);
      const binding = await this.ensureRemoteBinding();
      this.checkRemoteSession(session);
      await this.checkRemoteIdentity(session);
      await session.browser.remote('start', { bindingId: binding.id, sessionId: session.id, url: session.profile.url });
      this.checkRemoteSession(session);
      this.emit('remote-active', true);
    })().catch(async error => { if (this.remoteSession === session) await this.endRemote(); throw error; });
    return session.ready;
  }
  async endRemote(reason = 'closed'): Promise<void> {
    const session = this.remoteSession, previous = this.remoteClosing;
    const binding = reason === 'released' || reason === 'idle' ? undefined : this.remoteBinding;
    if (!session && !binding) return previous;
    this.remoteSession = undefined;
    if (binding) this.remoteBinding = undefined;
    const closing = this.remoteClosing = (async () => {
      await previous;
      if (session) await session.browser.remote('stop', { bindingId: (binding ?? this.remoteBinding)?.id, sessionId: session.id }).catch(() => {});
      if (binding) await binding.browser.remote('unbind', { bindingId: binding.id }).catch(() => {});
    })();
    this.emit('remote-ended', reason);
    try { await closing; }
    finally { if (this.remoteClosing === closing) { this.remoteClosing = undefined; if (!this.remoteSession) this.emit('remote-active', false); } }
  }
  bindRemoteLink(): Promise<void> {
    return this.writePage(async () => { await this.ensureRemoteBinding(); });
  }
  interact(request: ChatAction): Promise<ChatResult> {
    return this.writePage(async () => {
      const binding = await this.ensureRemoteBinding();
      const result = await binding.browser.remote('chat', { bindingId: binding.id, request, url: binding.profile.url });
      this.checkRemoteBinding(binding);
      if (result?.image) await this.verifyRemoteIdentity(binding);
      if (!Array.isArray(result?.controls)) throw new Error('操作结果未确认。');
      return result;
    });
  }
  private async ensureRemoteBinding(): Promise<NonNullable<DotClient['remoteBinding']>> {
    if (!this.window || !this.profile || this.window.manualLogin) throw new Error('请先连接自己的 dot。');
    const creating = !this.remoteBinding;
    const binding = this.remoteBinding ??= { id: randomUUID(), browser: this.window, profile: { ...this.profile } };
    this.checkRemoteBinding(binding);
    try {
      await binding.browser.remote(creating ? 'bind' : 'check-binding', { bindingId: binding.id });
      this.checkRemoteBinding(binding);
      await this.verifyRemoteIdentity(binding);
      return binding;
    } catch (error) { if (this.remoteBinding === binding) await this.endRemote(); throw error; }
  }
  private checkRemoteBinding(binding: NonNullable<DotClient['remoteBinding']>): void {
    if (this.remoteBinding !== binding || this.window !== binding.browser || !this.profile || !sameDotConnection(this.profile, binding.profile)) throw new Error('dot 连接已变化，请重新打开操作页。');
  }
  private async verifyRemoteIdentity(binding: NonNullable<DotClient['remoteBinding']>): Promise<void> {
    this.checkRemoteBinding(binding);
    const result = await binding.browser.run('request', { url: this.config.sessionPath, timeoutMs: this.config.requestTimeoutMs });
    const login = this.json(result); this.checkRemoteBinding(binding);
    const account = login.account?.id ?? this.headers['chatgpt-account-id'];
    if (!login.user?.id || login.user.id !== binding.profile.userId || account && binding.profile.accountId && account !== binding.profile.accountId) throw new Error('ChatGPT 账号已切换，请重新连接 dot。');
  }
  private checkRemoteSession(session: NonNullable<DotClient['remoteSession']>): void {
    if (this.remoteSession !== session || this.window !== session.browser || !this.profile || !sameDotConnection(this.profile, session.profile)) throw new Error('dot 连接已变化，请重新打开操作页。');
  }
  private async checkRemoteIdentity(session: NonNullable<DotClient['remoteSession']>): Promise<void> {
    try {
      this.checkRemoteSession(session);
      if (!this.remoteBinding) throw new Error('操作页已结束。');
      await this.verifyRemoteIdentity(this.remoteBinding);
      this.checkRemoteSession(session);
    } catch (error) { if (this.remoteSession === session) await this.endRemote(); throw error; }
  }
  private async remoteOperation<T>(operation: string, args: object = {}): Promise<T> {
    const session = this.remoteSession;
    if (!session) throw new Error('远程操作已结束，请重新打开操作页。');
    await session.ready;
    // A native prompt suspends the page, including the identity fetch. Only allow
    // the previously verified frame and a response to that prompt until it closes.
    if (session.modal) {
      this.checkRemoteSession(session);
      if (operation !== 'frame' && !(operation === 'input' && (args as { input?: RemoteInput }).input?.kind === 'dialog')) throw new Error('请先处理弹窗。');
    } else await this.checkRemoteIdentity(session);
    try {
      const result = await session.browser.remote(operation, { ...args, bindingId: this.remoteBinding!.id, sessionId: session.id });
      this.checkRemoteSession(session);
      return result;
    } catch (error) { if (this.remoteSession === session && this.window !== session.browser) await this.endRemote(); throw error; }
  }
  remoteFrame(): Promise<RemoteFrame> { return this.remoteOperation('frame'); }
  remoteInput(input: RemoteInput): Promise<void> { return this.remoteOperation('input', { input }); }
  remoteUpload(files: string[]): Promise<void> { return this.remoteOperation('upload', { files }); }
  prepareRemoteUpload(): Promise<void> { return this.remoteOperation('upload-ready'); }
}
