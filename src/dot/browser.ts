import type { BrowserWindow } from 'electron';
import { browserRuntime } from '../runtime';
import { EventEmitter } from 'node:events';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, readlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../config';
import { dotPageAction, pageResult } from './page';
import { markDedicatedPage, prepareBrowserIdentity } from './identity';
import { ensureBrowser } from './runtime';

export const windowsCloseBrowserScript = `
$ErrorActionPreference = 'Stop'
$browsers = Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('--user-data-dir=' + $env:WECHAT_DOT_BROWSER_PROFILE) -and !$_.CommandLine.Contains('--type=') }
foreach ($browser in $browsers) {
  $p = Get-Process -Id $browser.ProcessId -ErrorAction SilentlyContinue
  if (!$p) { continue }
  try {
    if ($p.CloseMainWindow()) { [void]$p.WaitForExit(2000) }
    $p.Refresh()
    if (!$p.HasExited) {
      & taskkill /PID $browser.ProcessId /T /F | Out-Null
      if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $browser.ProcessId -ErrorAction SilentlyContinue)) { throw 'Dedicated browser is still running' }
    }
  } catch {
    if (Get-Process -Id $browser.ProcessId -ErrorAction SilentlyContinue) { throw }
  } finally { $p.Dispose() }
}
exit 0
`;
function windowsBrowserEnvironment(directory: string): NodeJS.ProcessEnv {
  // PowerShell 5 must discover its own modules when launched from PowerShell 7.
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath')), WECHAT_DOT_BROWSER_PROFILE: directory };
}

// The full browser owns an independent profile, separate from the settings window.
export class DotBrowser extends EventEmitter {
  private embedded?: BrowserWindow;
  private socket?: WebSocket;
  private sessionId?: string;
  private targetId?: string;
  private child?: ChildProcess;
  protected lifetime = new AbortController();
  manualLogin = false;
  private sequence = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  constructor(readonly config: Config['dot']) { super(); }
  protected get directory(): string { return join(browserRuntime().userDirectory, this.config.runtime.profileDirectory); }
  protected async hasOwnedBrowser(): Promise<boolean> {
    if (process.platform === 'win32') {
      const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('--user-data-dir=' + $env:WECHAT_DOT_BROWSER_PROFILE) -and !$_.CommandLine.Contains('--type=') } | Select-Object -ExpandProperty ProcessId`;
      return new Promise<boolean>(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, env: windowsBrowserEnvironment(this.directory) }, (error, stdout) => resolve(!error && Boolean(stdout.trim()))));
    }
    try {
      const lock = await readlink(join(this.directory, 'SingletonLock'));
      const pid = Number(lock.slice(lock.lastIndexOf('-') + 1));
      const command = await new Promise<string>((resolve, reject) => execFile('ps', ['-p', String(pid), '-o', 'args='], (error, stdout) => error ? reject(error) : resolve(stdout)));
      return command.includes(`--user-data-dir=${this.directory} --`);
    } catch { return false; }
  }
  protected async stopManualBrowser(): Promise<void> {
    if (process.platform === 'win32') {
      await new Promise<void>((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsCloseBrowserScript], { windowsHide: true, env: windowsBrowserEnvironment(this.directory) }, error => error ? reject(new Error('请关闭 WeChat Dot 的专用浏览器窗口，再点登录完成。', { cause: error })) : resolve()));
      return;
    }
    try {
      const lock = await readlink(join(this.directory, 'SingletonLock'));
      const pid = Number(lock.slice(lock.lastIndexOf('-') + 1));
      const command = await new Promise<string>((resolve, reject) => execFile('ps', ['-p', String(pid), '-o', 'args='], (error, stdout) => error ? reject(error) : resolve(stdout)));
      if (command.includes(`--user-data-dir=${this.directory}`)) process.kill(pid, 'SIGTERM');
    } catch { if (this.child?.exitCode === null && this.child.signalCode === null) this.child.kill('SIGTERM'); }
  }
  async login(): Promise<void> {
    const executable = await this.executable();
    this.lifetime.signal.throwIfAborted();
    if (!executable) { await this.open(true); return; }
    this.manualLogin = true;
    const directory = this.directory;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await prepareBrowserIdentity(directory, this.config.identity);
    const extra = await this.loginArguments();
    this.lifetime.signal.throwIfAborted();
    // On Windows, detach from Node's kill-on-parent-exit job. Normal quit still closes our profile explicitly.
    this.child = spawn(executable, [`--user-data-dir=${directory}`, '--no-first-run', '--no-default-browser-check', ...extra, '--new-window', this.config.homeUrl], { stdio: 'ignore', detached: process.platform === 'win32' });
    this.child.on('error', e => this.emit('problem', new Error(`浏览器启动失败：${e.message}`)));
  }
  protected async loginArguments(): Promise<string[]> { return []; }
  async remote(_operation: string, _args: object = {}): Promise<any> { throw new Error('请使用 WeChat Dot 的专用浏览器打开操作页。'); }
  async finishLogin(): Promise<boolean> { return false; }
  private async executable(): Promise<string | undefined> {
    if (this.config.browser === 'embedded') return;
    return ensureBrowser(this.config.runtime, join(browserRuntime().userDirectory, 'Browser Runtime'), {
      signal: this.lifetime.signal, fetch: browserRuntime().fetch, progress: message => this.emit('progress', message)
    });
  }
  async open(show: boolean): Promise<void> {
    const executable = await this.executable();
    this.lifetime.signal.throwIfAborted();
    if (!executable) {
      this.embedded = browserRuntime().createEmbeddedWindow!({ width: 1060, height: 780, show, title: '登录 ChatGPT · WeChat Dot', webPreferences: { partition: 'persist:chatgpt', nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
      const page = this.embedded.webContents;
      this.embedded.on('close', e => { e.preventDefault(); this.embedded?.hide(); });
      this.embedded.on('closed', () => { this.embedded = undefined; this.emit('closed'); });
      page.setWindowOpenHandler(({ url }) => ({ action: /^https?:/.test(url) ? 'allow' : 'deny', overrideBrowserWindowOptions: { webPreferences: { partition: 'persist:chatgpt', nodeIntegration: false, contextIsolation: true, sandbox: true } } }));
      await this.embedded.loadURL('about:blank');
      page.debugger.attach('1.3');
      page.debugger.on('message', (_event, method, params) => this.emit('network', method, params));
      await page.debugger.sendCommand('Network.enable');
      await page.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: this.identityScript() });
      page.on('did-finish-load', () => this.emit('loaded'));
      await this.embedded.loadURL(this.config.homeUrl);
      return;
    }
    const directory = this.directory;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const portFile = join(directory, 'DevToolsActivePort');
    let failed: Error | undefined;
    let port: string | undefined, endpoint: string | undefined;
    try {
      const [savedPort, savedEndpoint] = (await readFile(portFile, 'utf8')).trim().split('\n');
      const response = await fetch(`http://127.0.0.1:${savedPort}/json/version`, { signal: AbortSignal.timeout(this.config.browserProbeTimeoutMs) });
      const version = await response.json();
      if (version.webSocketDebuggerUrl?.endsWith(savedEndpoint)) { port = savedPort; endpoint = savedEndpoint; }
    } catch {}
    const reuseBrowser = Boolean(port);
    if (!port) {
      await this.stopManualBrowser();
      await rm(portFile, { force: true });
      await prepareBrowserIdentity(directory, this.config.identity);
      this.lifetime.signal.throwIfAborted();
      const child = this.child = spawn(executable, [`--user-data-dir=${directory}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check', ...this.config.backgroundArguments, `--app=${this.config.homeUrl}`], { stdio: 'ignore' });
      child.on('error', e => { failed = e; });
    }
    const end = Date.now() + this.config.requestTimeoutMs;
    while (!port) {
      this.lifetime.signal.throwIfAborted();
      if (failed) throw new Error(`浏览器启动失败：${failed.message}`);
      if (Date.now() > end) throw new Error('浏览器启动超时，请关闭 WeChat Dot 的登录窗口后重试。');
      try { [port, endpoint] = (await readFile(portFile, 'utf8')).trim().split('\n'); } catch { await delay(100); }
    }
    const socket = this.socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('无法连接登录浏览器，请重试。')), { once: true });
    });
    socket.addEventListener('message', event => {
      const data = JSON.parse(String(event.data));
      if (data.method === 'Target.detachedFromTarget' && data.params?.sessionId === this.sessionId) {
        socket.close(); return;
      }
      if (data.id) {
        const pending = this.pending.get(data.id); if (!pending) return;
        clearTimeout(pending.timer); this.pending.delete(data.id);
        if (data.error) pending.reject(new Error(data.error.message)); else pending.resolve(data.result);
      } else if (data.sessionId === this.sessionId) {
        this.emit('network', data.method, data.params);
        if (data.method === 'Page.loadEventFired') this.emit('loaded');
      }
    });
    socket.addEventListener('close', () => {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('ChatGPT 浏览器已断开，正在恢复。')); }
      this.pending.clear(); this.emit('closed');
    });
    this.targetId = await this.pageTarget(reuseBrowser);
    this.sessionId = (await this.command('Target.attachToTarget', { targetId: this.targetId, flatten: true }, true)).sessionId;
    await this.command('Network.enable'); await this.command('Page.enable');
    await this.command('Page.addScriptToEvaluateOnNewDocument', { source: this.identityScript() });
    await this.evaluate(this.identityScript());
    // Keep the dedicated page active while its window is minimized.
    await this.command('Emulation.setFocusEmulationEnabled', { enabled: true });
    this.emit('loaded');
    if (show) await this.show(); else await this.hide();
  }
  private identityScript(): string { return `(${markDedicatedPage.toString()})(${JSON.stringify(this.config.identity)})`; }
  private async pageTarget(reuseBrowser = false): Promise<string> {
    const origin = new URL(this.config.homeUrl).origin + '/';
    const deadline = Date.now() + this.config.requestTimeoutMs;
    while (Date.now() < deadline) {
      const targets = await this.command('Target.getTargets', {}, true);
      const target = targets.targetInfos.find((t: any) => t.type === 'page' && t.url.startsWith(origin));
      if (target) return target.targetId;
      if (reuseBrowser) return (await this.command('Target.createTarget', { url: this.config.homeUrl }, true)).targetId;
      await delay(this.config.composerPollIntervalMs);
    }
    throw new Error('ChatGPT 页面启动超时，请重新登录。');
  }
  command(method: string, params: object = {}, root = false, timeoutMs = this.config.requestTimeoutMs): Promise<any> {
    if (this.embedded) {
      const window = this.embedded;
      return new Promise((resolve, reject) => {
        const closed = () => reject(new Error('ChatGPT 浏览器已断开，正在恢复。'));
        window.once('closed', closed);
        window.webContents.debugger.sendCommand(method, params).then(resolve, reject)
          .finally(() => window.removeListener('closed', closed));
      });
    }
    return new Promise((resolve, reject) => {
      if (this.socket?.readyState !== WebSocket.OPEN) { reject(new Error('ChatGPT 浏览器已断开，正在恢复。')); return; }
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('ChatGPT 页面响应超时，请打开登录窗口检查。')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(!root && this.sessionId ? { sessionId: this.sessionId } : {}) }));
    });
  }
  async evaluate(expression: string, timeoutMs = this.config.requestTimeoutMs): Promise<any> {
    const result = await this.command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, false, timeoutMs);
    if (result.exceptionDetails) throw new Error('ChatGPT 页面未就绪，请先完成登录。');
    return result.result?.value;
  }
  async run(action: string, args: any = {}): Promise<any> {
    return pageResult(await this.evaluate(`(${dotPageAction.toString()})(${JSON.stringify(action)},${JSON.stringify(args)})`, this.config.requestTimeoutMs + (args.timeoutMs ?? 0)));
  }
  async navigate(url: string): Promise<void> {
    if (this.embedded) { await this.embedded.loadURL(url); return; }
    await this.command('Page.navigate', { url });
    const end = Date.now() + this.config.requestTimeoutMs;
    while (Date.now() < end) {
      if (await this.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`)) return;
      await delay(100);
    }
    throw new Error('ChatGPT 页面加载超时，请打开窗口检查。');
  }
  url(): Promise<string> { return this.evaluate('location.href'); }
  async insertText(text: string): Promise<void> {
    for (const [index, line] of text.split('\n').entries()) {
      if (index) {
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8 };
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
      }
      if (line) await this.command('Input.insertText', { text: line });
    }
  }
  async setFiles(paths: string[]): Promise<void> {
    const { root } = await this.command('DOM.getDocument');
    for (const selector of this.config.fileInputSelectors) {
      const { nodeId } = await this.command('DOM.querySelector', { nodeId: root.nodeId, selector });
      if (nodeId) { await this.command('DOM.setFileInputFiles', { nodeId, files: paths }); return; }
    }
    throw new Error('找不到 dot 的附件上传入口，请打开 dot 后重试。');
  }
  async show(): Promise<void> {
    if (this.embedded) { this.embedded.show(); return; }
    const { windowId } = await this.command('Browser.getWindowForTarget', { targetId: this.targetId }, true);
    await this.command('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }, true);
    await this.command('Page.bringToFront');
  }
  async hide(): Promise<void> {
    if (this.embedded) { this.embedded.hide(); return; }
    const { windowId } = await this.command('Browser.getWindowForTarget', { targetId: this.targetId }, true);
    await this.command('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } }, true);
  }
  async dispose(): Promise<void> {
    this.lifetime.abort();
    this.embedded?.destroy(); this.embedded = undefined;
    if (this.socket?.readyState === WebSocket.OPEN) await this.command('Browser.close', {}, true).catch(() => {});
    if (this.manualLogin) await this.stopManualBrowser();
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      const child = this.child;
      const stopped = new Promise<void>(resolve => child.once('exit', () => resolve()));
      if (process.platform === 'win32' && child.pid) {
        // Windows SIGTERM ends only the launcher; the browser processes still hold the profile.
        await new Promise<void>(resolve => execFile('taskkill', ['/PID', String(child.pid), '/T'], { windowsHide: true }, () => resolve()));
      } else child.kill('SIGTERM');
      const timeout = new AbortController();
      try { await Promise.race([stopped, delay(this.config.requestTimeoutMs, undefined, { signal: timeout.signal })]); }
      finally { timeout.abort(); }
    }
    this.socket?.close(); this.socket = undefined; this.child = undefined;
  }
}
