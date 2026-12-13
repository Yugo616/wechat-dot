import type { RemoteFrame, RemoteInput } from '../remote/types';
import { fitScreenshot } from './screenshot';

type Target = { tabId: number; sessionId?: string };
type BrowserApi = Pick<typeof chrome, 'tabs' | 'debugger'> & Partial<Pick<typeof chrome, 'windows' | 'runtime'>>;
type Options = { homeUrl: string; leaseMs: number; imageQuality: number; imageMaxWidth: number; uploadTimeoutMs?: number };
const keys: Record<string, [string, number]> = {
  Enter: ['Enter', 13], Backspace: ['Backspace', 8], Tab: ['Tab', 9], Escape: ['Escape', 27],
  ArrowLeft: ['ArrowLeft', 37], ArrowUp: ['ArrowUp', 38], ArrowRight: ['ArrowRight', 39], ArrowDown: ['ArrowDown', 40],
  Delete: ['Delete', 46], Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34]
};

// Only instantiated inside the automatically installed, dedicated-browser component.
export class RemoteBrowserControl {
  private root?: number;
  private selected?: number;
  private allowed = new Set<number>();
  private attached = new Set<number>();
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private chooser?: { target: Target; backendNodeId: number; multiple: boolean };
  private dialog?: { target: Target; type: string; message: string; defaultPrompt?: string };
  private serial: Promise<unknown> = Promise.resolve();
  private sessionId?: string;
  private uploadUntil = 0;
  private lastFrame?: RemoteFrame;
  private captureWindow?: Promise<number | undefined>;
  private modalOpened = new Set<() => void>();

  constructor(private api: BrowserApi, private options: Options, private ended: (reason: string, sessionId?: string) => void = () => {},
    private modal: (open: boolean, sessionId?: string) => void = () => {}) {
    api.tabs.onCreated.addListener(tab => {
      if (this.root !== undefined && tab.id !== undefined && tab.openerTabId !== undefined && this.allowed.has(tab.openerTabId)) this.allowed.add(tab.id);
    });
    api.tabs.onRemoved.addListener(id => {
      if (id === this.root) { void this.stop('tab-closed'); return; }
      this.allowed.delete(id); this.attached.delete(id);
      if (id === this.selected) { this.selected = this.root; this.chooser = undefined; this.dialog = undefined; }
    });
    api.tabs.onUpdated.addListener((id, change) => {
      if (id === this.root && change.url && !this.isHome(change.url)) void this.stop('page-changed');
      if (change.url && this.chooser?.target.tabId === id) this.chooser = undefined;
    });
    api.debugger.onDetach.addListener(target => { if (target.tabId !== undefined && this.attached.has(target.tabId)) void this.stop('detached'); });
    api.debugger.onEvent.addListener((target, method, params) => {
      if (target.tabId === undefined || !this.attached.has(target.tabId)) return;
      const source = target as Target, value = params as any;
      if (method === 'Target.attachedToTarget' && value?.targetInfo?.type === 'iframe') {
        const generation = this.generation;
        void this.enable({ tabId: target.tabId, sessionId: value.sessionId }, generation).catch(() => {});
      } else if (method === 'Page.fileChooserOpened' && Number.isSafeInteger(value?.backendNodeId)) {
        this.chooser = { target: source, backendNodeId: value.backendNodeId, multiple: value.mode === 'selectMultiple' };
        this.uploadUntil = Date.now() + (this.options.uploadTimeoutMs ?? this.options.leaseMs); this.touch();
      } else if (method === 'Page.javascriptDialogOpening') {
        this.dialog = { target: source, type: value.type, message: value.message, defaultPrompt: value.defaultPrompt };
        if (this.selected === source.tabId) { this.modal(true, this.sessionId); this.modalOpened.forEach(done => done()); }
      } else if (method === 'Page.javascriptDialogClosed') {
        this.dialog = undefined;
        if (this.selected === source.tabId) this.modal(false, this.sessionId);
      }
    });
  }
  private isHome(url: string): boolean {
    try { return new URL(url).origin === new URL(this.options.homeUrl).origin; } catch { return false; }
  }
  private alive(generation = this.generation): number {
    if (generation !== this.generation || this.root === undefined || this.selected === undefined) throw new Error('远程操作已结束，请重新打开操作页。');
    return this.selected;
  }
  private touch(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.stop('idle'); }, Math.max(this.options.leaseMs, this.uploadUntil - Date.now()));
  }
  private async command(target: Target, method: string, params: Record<string, unknown> = {}, generation = this.generation): Promise<any> {
    this.alive(generation);
    const sent = this.api.debugger.sendCommand(target, method, params);
    // Chrome may hold the click response until the dialog it opened is closed.
    let result;
    if (method.startsWith('Input.dispatch')) {
      let opened!: () => void;
      const dialog = new Promise<void>(resolve => { opened = resolve; this.modalOpened.add(resolve); });
      try { result = await Promise.race([sent, dialog]); }
      finally { this.modalOpened.delete(opened); }
    } else result = await sent;
    this.alive(generation);
    return result;
  }
  private async enable(target: Target, generation: number): Promise<void> {
    await this.command(target, 'Page.enable', {}, generation);
    await this.command(target, 'Page.setInterceptFileChooserDialog', { enabled: true }, generation);
    await this.command(target, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }, generation);
  }
  private async attach(id: number, generation: number): Promise<Target> {
    this.alive(generation);
    if (!this.allowed.has(id)) throw new Error('这个标签页不属于当前 dot。');
    const tab = await this.api.tabs.get(id);
    this.alive(generation);
    if (!tab?.url || !/^https?:\/\//.test(tab.url)) throw new Error('这个标签页暂时无法操作。');
    if (id === this.root && !this.isHome(tab.url)) { await this.stop('page-changed'); throw new Error('dot 页面已切换，请重新连接。'); }
    if (!this.attached.has(id)) {
      await this.api.debugger.attach({ tabId: id }, '1.3');
      if (generation !== this.generation) { await this.api.debugger.detach({ tabId: id }).catch(() => {}); this.alive(generation); }
      this.attached.add(id);
      try { await this.enable({ tabId: id }, generation); }
      catch (error) { await this.stop('attach-failed'); throw error; }
    }
    return { tabId: id };
  }
  private run<T>(operation: (generation: number) => Promise<T>): Promise<T> {
    const generation = this.generation;
    const task = this.serial.then(() => { this.alive(generation); this.touch(); return operation(generation); });
    this.serial = task.catch(() => {});
    return task;
  }
  async start(rootId: number, sessionId?: string): Promise<void> {
    await this.stop('closed', false);
    const generation = this.generation;
    const tab = await this.api.tabs.get(rootId);
    if (generation !== this.generation) throw new Error('远程操作已结束，请重新打开操作页。');
    if (!tab?.url || !this.isHome(tab.url)) throw new Error('请先打开自己的 dot。');
    this.root = rootId; this.sessionId = sessionId; this.selected = rootId; this.allowed.add(rootId); this.touch();
    // Reconstruct only the root's descendants after a browser component restart.
    const tabs = await this.api.tabs.query({});
    this.alive(generation);
    for (let changed = true; changed;) {
      changed = false;
      for (const child of tabs) if (child.id !== undefined && child.openerTabId !== undefined && this.allowed.has(child.openerTabId) && !this.allowed.has(child.id)) { this.allowed.add(child.id); changed = true; }
    }
    await this.attach(rootId, generation);
  }
  // A minimized Windows surface can stop producing frames altogether.
  // Only an explicit screenshot or phone session needs a live surface.
  private async prepareCapture(generation: number): Promise<number | undefined> {
    const { runtime, windows, tabs } = this.api;
    if (!windows || (await runtime?.getPlatformInfo?.())?.os !== 'win') return;
    this.alive(generation);
    const { windowId } = await tabs.get(this.root!);
    if ((await windows.get(windowId)).state !== 'minimized') return;
    this.alive(generation);
    await windows.update(windowId, { state: 'normal', focused: false });
    return windowId;
  }
  async stop(reason = 'closed', notify = true): Promise<void> {
    this.modalOpened.forEach(done => done());
    this.lastFrame = undefined;
    const capture = this.captureWindow;
    this.captureWindow = undefined;
    const active = this.root !== undefined, targets = [...this.attached], sessionId = this.sessionId;
    const generation = ++this.generation; clearTimeout(this.timer);
    this.root = undefined; this.sessionId = undefined; this.uploadUntil = 0; this.selected = undefined; this.allowed.clear(); this.attached.clear(); this.chooser = undefined; this.dialog = undefined;
    await Promise.all(targets.map(tabId => this.api.debugger.detach({ tabId }).catch(() => {})));
    const windowId = await capture?.catch(() => undefined);
    if (windowId !== undefined && this.api.windows) {
      const win = await this.api.windows.get(windowId).catch(() => undefined);
      if (generation === this.generation && win?.state === 'normal' && !win.focused) {
        await this.api.windows.update(windowId, { state: 'minimized' }).catch(() => {});
      }
    }
    if (active && notify) this.ended(reason, sessionId);
  }
  frame(): Promise<RemoteFrame> {
    return this.run(async generation => {
      await (this.captureWindow ??= this.prepareCapture(generation));
      const id = this.alive(generation), target = await this.attach(id, generation);
      // A modal dialog blocks page evaluation until the user answers it.
      if (this.dialog?.target.tabId === id && this.lastFrame?.tabId === id) {
        const { type, message, defaultPrompt } = this.dialog;
        return { ...this.lastFrame, fileChooser: undefined, dialog: { type, message, defaultPrompt } };
      }
      const metrics = await this.command(target, 'Page.getLayoutMetrics', {}, generation);
      const viewport = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
      // A clip forces Chrome to resize and repaint, which can hang while minimized.
      const screenshot = await this.command(target, 'Page.captureScreenshot', { format: 'jpeg', quality: this.options.imageQuality, fromSurface: true }, generation);
      const image = await fitScreenshot(screenshot.data, this.options.imageMaxWidth, this.options.imageQuality);
      const tabs = (await this.api.tabs.query({})).filter(t => t.id !== undefined && this.allowed.has(t.id) && /^https?:\/\//.test(t.url ?? ''));
      this.alive(generation);
      this.lastFrame = { image, width: viewport.clientWidth, height: viewport.clientHeight, tabId: id,
        tabs: tabs.map(t => ({ id: t.id!, title: t.title || '网页' })),
        fileChooser: this.chooser?.target.tabId === id ? { multiple: this.chooser.multiple } : undefined,
        dialog: this.dialog?.target.tabId === id ? { type: this.dialog.type, message: this.dialog.message, defaultPrompt: this.dialog.defaultPrompt } : undefined };
      return this.lastFrame;
    });
  }
  input(input: RemoteInput): Promise<void> {
    return this.run(async generation => {
      const id = this.alive(generation);
      if (!input || typeof input !== 'object') throw new Error('无法识别这个操作。');
      if (input.kind === 'select-tab') {
        if (!Number.isSafeInteger(input.tabId) || !this.allowed.has(input.tabId)) throw new Error('这个标签页不属于当前 dot。');
        await this.attach(input.tabId, generation);
        this.selected = input.tabId; await this.api.tabs.update(input.tabId, { active: true }); return;
      }
      if (input.tabId !== undefined && input.tabId !== id) throw new Error('标签页已切换，请等画面刷新后再操作。');
      const target = await this.attach(id, generation);
      if (this.dialog && input.kind !== 'dialog') throw new Error('请先处理弹窗。');
      const send = (method: string, params: Record<string, unknown> = {}) => this.command(target, method, params, generation);
      if (input.kind === 'text') {
        if (typeof input.text !== 'string' || input.text.length > 65536) throw new Error('输入文字过长。');
        await send('Input.insertText', { text: input.text }); return;
      }
      if (input.kind === 'key') {
        const key = keys[input.key]; if (!key) throw new Error('不支持这个按键。');
        const value = { key: input.key, code: key[0], windowsVirtualKeyCode: key[1] };
        await send('Input.dispatchKeyEvent', { type: 'keyDown', ...value });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...value }); return;
      }
      if (input.kind === 'back') { await this.api.tabs.goBack(id); return; }
      if (input.kind === 'dialog') {
        if (!this.dialog || this.dialog.target.tabId !== id || typeof input.accept !== 'boolean' || input.text !== undefined && typeof input.text !== 'string') throw new Error('这个弹窗已结束，请刷新画面。');
        const dialog = this.dialog;
        await this.command(dialog.target, 'Page.handleJavaScriptDialog', { accept: input.accept, ...(dialog.type === 'prompt' ? { promptText: input.text } : {}) }, generation);
        if (this.dialog === dialog) { this.dialog = undefined; this.modal(false, this.sessionId); }
        return;
      }
      if (!['click', 'drag', 'scroll'].includes(input.kind)) throw new Error('无法识别这个操作。');
      const point = input as Extract<RemoteInput, { kind: 'click' | 'drag' | 'scroll' }>;
      const normalized = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1;
      if (!normalized(point.x) || !normalized(point.y) || point.kind === 'drag' && (!normalized(point.toX) || !normalized(point.toY))) throw new Error('操作坐标超出画面。');
      if (point.kind === 'scroll' && (!Number.isFinite(point.deltaX) || !Number.isFinite(point.deltaY) || Math.abs(point.deltaX) > 4000 || Math.abs(point.deltaY) > 4000)) throw new Error('滚动操作超出范围。');
      const metrics = await send('Page.getLayoutMetrics'), view = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
      const x = Math.min(view.clientWidth - 1, point.x * view.clientWidth), y = Math.min(view.clientHeight - 1, point.y * view.clientHeight);
      if (point.kind === 'scroll') { await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: point.deltaX, deltaY: point.deltaY }); return; }
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, x, y });
      let endX = x, endY = y;
      // Queue release in order without waiting for a minimized tab to acknowledge each move.
      const drag: Promise<unknown>[] = [];
      try {
        if (point.kind === 'drag') {
          endX = Math.min(view.clientWidth - 1, point.toX * view.clientWidth); endY = Math.min(view.clientHeight - 1, point.toY * view.clientHeight);
          for (let step = 1; step <= 8; step++) drag.push(send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: x + (endX - x) * step / 8, y: y + (endY - y) * step / 8 }));
        }
      } finally { await Promise.all([...drag, send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: endX, y: endY })]); }
    });
  }
  upload(files: string[]): Promise<void> {
    return this.run(async generation => {
      const chooser = this.chooser;
      if (!chooser || chooser.target.tabId !== this.alive(generation)) throw new Error('请先在画面中点选择文件。');
      if (!files.length || !chooser.multiple && files.length > 1) throw new Error('这次只能选择一个文件。');
      await this.command(chooser.target, 'DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId }, generation);
      this.chooser = undefined; this.uploadUntil = 0; this.touch();
    });
  }
  prepareUpload(): Promise<void> {
    return this.run(async () => {
      if (!this.chooser || this.chooser.target.tabId !== this.alive()) throw new Error('请先在画面中点选择文件。');
      this.uploadUntil = Date.now() + (this.options.uploadTimeoutMs ?? this.options.leaseMs); this.touch();
    });
  }
}
