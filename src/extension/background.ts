import { config } from './config';
import { dotPageAction, pageResult } from '../dot/page';
import { markDedicatedPage } from '../dot/page-identity';
import { RemoteBrowserControl } from './remote';
import { chatControls } from './chat-controls';
import type { ChatAction, ChatResult } from '../remote/types';

let socket: WebSocket | undefined;
let connecting: Promise<void> | undefined;
let tabId: number | undefined;
const remote = config.browser === 'extension' ? undefined : new RemoteBrowserControl(chrome, { homeUrl: config.homeUrl, uploadTimeoutMs: config.uploadTimeoutMs, ...config.remote }, (reason, sessionId) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'event', method: 'Remote.closed', params: { reason, sessionId } }));
}, (open, sessionId) => {
  if (sessionId && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'event', method: 'Remote.dialog', params: { open, sessionId } }));
});
let binding: { id: string; tabId: number; url?: string } | undefined, controlId: string | undefined, remoteEpoch = 0;
let gridKey: string | undefined;
function unbind(reason: string): Promise<void> {
  gridKey = undefined;
  const previous = binding; binding = undefined; controlId = undefined; remoteEpoch++;
  if (previous && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'event', method: 'Remote.bindingClosed', params: { reason, bindingId: previous.id } }));
  return remote?.stop(reason, false) ?? Promise.resolve();
}

async function dotTab(active = false): Promise<chrome.tabs.Tab> {
  tabId ??= (await chrome.storage.session.get('dotTab')).dotTab as number | undefined;
  let tab = tabId === undefined ? undefined : await chrome.tabs.get(tabId).catch(() => undefined);
  if (binding && (!tab || tab.id !== binding.tabId || !tab.url?.startsWith(new URL(config.homeUrl).origin + '/'))) {
    await unbind('page-changed'); throw new Error('dot 页面已变化，请重新打开操作页。');
  }
  if (!tab || !tab.url?.startsWith(new URL(config.homeUrl).origin + '/')) {
    tab = (config.browser !== 'extension' ? (await chrome.tabs.query({ url: new URL(config.homeUrl).origin + '/*' }))[0] : undefined)
      ?? await chrome.tabs.create({ url: config.homeUrl, active });
    tabId = tab.id;
    await chrome.storage.session.set({ dotTab: tabId });
  } else if (active) await chrome.tabs.update(tab.id!, { active: true });
  if (active && tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
  const end = Date.now() + config.requestTimeoutMs;
  while (tab.status !== 'complete') {
    if (Date.now() > end) throw new Error('ChatGPT 页面仍在加载，请打开标签页检查。');
    await new Promise(resolve => setTimeout(resolve, 100));
    tab = await chrome.tabs.get(tab.id!);
  }
  if (config.browser !== 'extension') await chrome.scripting.executeScript({ target: { tabId: tab.id! }, world: 'MAIN', func: markDedicatedPage, args: [config.identity] });
  return tab;
}
async function handle(action: string, args: any): Promise<any> {
  if (action === 'remote') {
    if (!remote) throw new Error('远程操作只用于 WeChat Dot 的专用浏览器。');
    if (args.operation === 'bind') {
      const epoch = ++remoteEpoch; await remote.stop('closed', false);
      const tab = await dotTab();
      if (epoch !== remoteEpoch) throw new Error('操作页已结束。');
      binding = { id: args.bindingId, tabId: tab.id! }; return;
    }
    if (args.operation === 'unbind') { if (!binding || binding.id === args.bindingId) await unbind('closed'); return; }
    if (!binding || args.bindingId !== binding.id) throw new Error('操作页已结束，请重新获取链接。');
    if (args.operation === 'check-binding') { await dotTab(); return; }
    if (args.operation === 'chat') {
      const current = binding, epoch = remoteEpoch, request: ChatAction = args.request;
      if (controlId || new URL(args.url).origin !== new URL(config.homeUrl).origin) throw new Error('操作页正在使用。');
      if (['screen', 'grid', 'original', 'choice', 'next', 'previous'].includes(request.kind) && (await chrome.tabs.get(current.tabId)).url !== args.url) {
        await chrome.tabs.update(current.tabId, { url: args.url });
        await dotTab();
        await new Promise(resolve => setTimeout(resolve, config.remote.settleMs));
      }
      const run = async (input: Parameters<typeof chatControls>[0]) => {
        if (binding !== current || epoch !== remoteEpoch || controlId) throw new Error('连接已变化。');
        const [response] = await chrome.scripting.executeScript({ target: { tabId: current.tabId }, func: chatControls, args: [input, args.url, config.remote.maxControls] });
        if (response.result?.error) throw new Error(response.result.error);
        return response.result;
      };
      // The isolated page has access to system fonts even where the extension
      // service worker cannot draw text. Never send the frame to a child tab.
      const render = async (message: object): Promise<ChatResult & { matches?: boolean }> => {
        const result = await chrome.tabs.sendMessage(current.tabId, { ...message, url: args.url }, { frameId: 0 });
        if (binding !== current || epoch !== remoteEpoch || controlId) throw new Error('连接已变化。');
        if (result?.error || !result) throw new Error(result?.error || '画面已变化。');
        return result;
      };
      const previousKey = gridKey;
      gridKey = undefined;
      if (request.kind === 'choice') return run(request);
      if (request.kind === 'grid' || request.kind === 'point' || request.kind === 'drag') {
        const ensureCurrent = async () => {
          const tab = await chrome.tabs.get(current.tabId);
          if (tab.url !== args.url || epoch !== remoteEpoch || binding !== current || controlId) throw new Error('画面变了，请发「看网格」刷新。');
        };
        await ensureCurrent();
        try {
          await remote.start(current.tabId);
          if (request.kind === 'point' || request.kind === 'drag') {
            const frame = await remote.frame();
            if (previousKey !== request.key || !(await render({ kind: 'match-grid', frame, request })).matches) throw new Error('画面变了，请发「看网格」刷新。');
            await ensureCurrent();
            await remote.input(request.kind === 'point' ? { kind: 'click', ...request.from }
              : { kind: 'drag', ...request.from, toX: request.to.x, toY: request.to.y });
          }
          await new Promise(resolve => setTimeout(resolve, config.remote.settleMs));
          const frame = await remote.frame();
          await ensureCurrent();
          const result = await render({ kind: 'grid', frame, config: config.remote });
          gridKey = result.grid?.key;
          return result;
        } finally { await remote.stop('released', false); }
      }
      if (request.kind !== 'screen' && request.kind !== 'original') {
        await run(request);
        await new Promise(resolve => setTimeout(resolve, config.remote.settleMs));
      }
      if (request.kind !== 'original') {
        const card = await run({ kind: 'screen' });
        if (card?.controls?.length) {
          const { image } = await render({ kind: 'sheet', title: card.title, controls: card.controls, maxWidth: config.remote.imageMaxWidth });
          return { image, controls: card.controls, title: card.title };
        }
      }
      try {
        await remote.start(current.tabId);
        const frame = await remote.frame();
        if (binding !== current || epoch !== remoteEpoch || (await chrome.tabs.get(current.tabId)).url !== args.url) throw new Error('连接已变化。');
        return { image: frame.image, controls: [] };
      } finally {
        await remote.stop('released', false);
      }
    }
    if (args.operation === 'stop') {
      if (controlId !== args.sessionId) return;
      ++remoteEpoch; controlId = undefined; return remote.stop('closed', false);
    }
    if (args.operation === 'start') {
      const current = binding, epoch = remoteEpoch; controlId = args.sessionId;
      const tab = await chrome.tabs.get(current.tabId);
      if (!tab.url?.startsWith(new URL(config.homeUrl).origin + '/')) { await unbind('page-changed'); throw new Error('dot 页面已变化。'); }
      if (typeof args.url !== 'string' || new URL(args.url).origin !== new URL(config.homeUrl).origin) throw new Error('dot 地址无效。');
      gridKey = undefined;
      current.url = args.url;
      if (tab.url !== args.url) { await chrome.tabs.update(tab.id!, { url: args.url }); await dotTab(); }
      if (epoch !== remoteEpoch || binding !== current || controlId !== args.sessionId) throw new Error('操作页已结束。');
      return remote.start(current.tabId, args.sessionId);
    }
    if (controlId !== args.sessionId) throw new Error('远程操作已结束。');
    // Invoke immediately: the driver captures the generation before queuing work.
    // In particular, stop must never wait behind a slow screenshot or input.
    switch (args.operation) {
      case 'frame': {
        const frame = await remote.frame();
        const current = binding;
        if (frame.dialog || frame.fileChooser || !current?.url || frame.tabId !== current.tabId) return frame;
        const [result] = await chrome.scripting.executeScript({ target: { tabId: current.tabId }, func: chatControls,
          args: [{ kind: 'screen' }, current.url, config.remote.maxControls] }).catch(() => []);
        const task = result?.result;
        if (task?.controls && current === binding && controlId === args.sessionId) {
          const buttons = task.controls.filter(c => c.kind === 'button');
          const unique = new Set(buttons.map(c => c.label)).size === buttons.length;
          frame.task = { title: task.title, editing: task.editing, controls: unique ? buttons : [] };
        }
        return frame;
      }
      case 'input': {
        if (args.input?.kind !== 'control') return remote.input(args.input);
        const current = binding;
        if (!current.url || args.input.tabId !== current.tabId || typeof args.input.key !== 'string') throw new Error('请重新选择。');
        const [result] = await chrome.scripting.executeScript({ target: { tabId: current.tabId }, func: chatControls,
          args: [{ kind: 'locate', key: args.input.key }, current.url, config.remote.maxControls] });
        const point = result.result;
        if (current !== binding || controlId !== args.sessionId || point?.x == null || point.y == null) throw new Error('页面已变化，请重新选择。');
        return remote.input({ kind: 'click', x: point.x, y: point.y, tabId: current.tabId });
      }
      case 'upload-ready': return remote.prepareUpload();
      case 'upload': return remote.upload(args.files);
      default: throw new Error('未知的远程操作。');
    }
  }
  const tab = await dotTab(action === 'show');
  if (action === 'show') return;
  if (action === 'hide') {
    // Chrome needs one painted frame of the conversation before minimization.
    await chrome.scripting.executeScript({ target: { tabId: tab.id! }, args: [config.remote.settleMs], func: (timeout: number) => {
      if (!document.hidden) return new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        setTimeout(resolve, timeout);
      });
    } });
    await chrome.windows.update(tab.windowId, { state: 'minimized' }); return;
  }
  if (action === 'navigate') {
    if (new URL(args.url).origin !== new URL(config.homeUrl).origin) throw new Error('只能打开 ChatGPT。');
    await chrome.tabs.update(tab.id!, { url: args.url });
    await dotTab(); return;
  }
  if (action !== 'run') throw new Error('未知的扩展操作。');
  const result = await chrome.scripting.executeScript({ target: { tabId: tab.id! }, world: 'MAIN', func: dotPageAction, args: [args.action, args.args] });
  if (!result.length) throw new Error('无法连接 dot 标签页。');
  return pageResult(result[0].result);
}
async function connect(): Promise<void> {
  if (socket?.readyState === WebSocket.OPEN) return;
  if (connecting) return connecting;
  connecting = (async () => {
    // Re-read after an app restart; a surviving browser keeps its login and tab.
    const connection = await (await fetch(chrome.runtime.getURL('connection.json'), { cache: 'no-store' })).json();
    const ws = socket = new WebSocket(`ws://127.0.0.1:${connection.port}${connection.token ? `/connect/${connection.token}` : ''}`);
    ws.onmessage = async event => {
      const request = JSON.parse(event.data);
      if (request.type === 'ping') { ws.send('{"type":"pong"}'); return; }
      try {
        const result = await handle(request.action, request.args);
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: request.id, result }));
      } catch (e) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: request.id, error: (e as Error).message, errorName: (e as Error).name })); }
    };
    ws.onclose = () => {
      void unbind('disconnected');
      if (socket === ws) socket = undefined;
      void chrome.action.setBadgeText({ text: '' });
      if (config.browser !== 'extension') setTimeout(() => { void resume(); }, config.pollIntervalMs);
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => { void chrome.action.setBadgeText({ text: 'ON' }); resolve(); };
      ws.onerror = () => { ws.close(); reject(new Error('先打开 WeChat Dot，再点程序里的「连接 Chrome」。')); };
    });
  })();
  try { await connecting; } finally { connecting = undefined; }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message.type === 'network') {
    if (!['Network.requestWillBeSent', 'Network.loadingFailed', 'Network.responseReceived', 'Network.responseData'].includes(message.method)) return;
    if (sender.tab?.id === tabId && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'event', method: message.method, params: message.params }));
    return;
  }
  if (sender.url !== chrome.runtime.getURL('popup.html')) return;
  void (async () => {
    if (message.type === 'connect') { await chrome.storage.local.set({ enabled: true }); await dotTab(true); await connect(); }
    if (message.type === 'disconnect') { await chrome.storage.local.set({ enabled: false }); socket?.close(); }
    return { connected: socket?.readyState === WebSocket.OPEN };
  })().then(respond, e => respond({ error: e.message }));
  return true;
});
async function resume(): Promise<void> { if (config.browser !== 'extension' || (await chrome.storage.local.get('enabled')).enabled) await connect().catch(() => {}); }
chrome.runtime.onStartup.addListener(() => { void resume(); });
chrome.tabs.onRemoved.addListener(id => {
  if (binding?.tabId === id) void unbind('tab-closed');
  if (id !== tabId) return;
  tabId = undefined; void chrome.storage.session.remove('dotTab');
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'event', method: 'Page.closed', params: {} }));
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (binding?.tabId === id && change.url && !change.url.startsWith(new URL(config.homeUrl).origin + '/')) void unbind('page-changed');
});
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'reconnect') void resume(); });
void chrome.alarms.create('reconnect', { periodInMinutes: 1 });
void resume();
