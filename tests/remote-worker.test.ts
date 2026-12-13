import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { build } from 'esbuild';
import defaults from '../config/defaults.json';

async function fixture(manual = false) {
  const { outputFiles } = await build({ entryPoints: ['src/extension/background.ts'], bundle: true, write: false, platform: 'browser', format: 'iife' });
  function event() { const listeners: Function[] = []; return { addListener: (f: Function) => listeners.push(f), emit: (...args: any[]) => listeners.forEach(f => f(...args)) }; }
  const tabs = new Map<number, any>([[1, { id: 1, windowId: 1, url: defaults.dot.homeUrl, status: 'complete' }], [2, { id: 2, windowId: 1, url: defaults.dot.homeUrl + 'c/other', status: 'complete' }]]);
  let selected = 1, nextId = 0, worker: any, finishFrame: (() => void) | undefined;
  const responses = new Map<number, any>(), events: any[] = [], commands: any[] = [];
  class Socket {
    static OPEN = 1; readyState = 1; onopen?: () => void;
    constructor() { worker = this; setImmediate(() => this.onopen?.()); }
    send(text: string) { const value = JSON.parse(text); if (value.id) responses.set(value.id, value); else events.push(value); }
  }
  const api: any = {
    tabs: { get: async (id: number) => tabs.get(id), query: async () => [...tabs.values()], create: async () => { throw new Error('must not create a fallback tab'); },
      update: async (id: number, patch: any) => { const tab = tabs.get(id); Object.assign(tab, patch); if (patch.url) api.tabs.onUpdated.emit(id, patch); return tab; },
      onCreated: event(), onRemoved: event(), onUpdated: event(), goBack: async () => {} },
    storage: { session: { get: async () => ({ dotTab: selected }), set: async (value: any) => { selected = value.dotTab; }, remove: async () => {} }, local: { get: async () => ({ enabled: !manual }) } },
    scripting: { executeScript: async () => [{ result: { status: 200, text: JSON.stringify({ user: { id: 'owner' } }) } }] },
    runtime: { id: 'fixture', onMessage: event(), onStartup: event(), getURL: (path: string) => 'https://extension.test/' + path },
    action: { setBadgeText: async () => {} }, alarms: { create: async () => {}, onAlarm: event() }, windows: { update: async () => {} },
    debugger: manual ? undefined : { onDetach: event(), onEvent: event(), attach: async () => {}, detach: async () => {}, sendCommand: async (target: any, method: string, params: any) => {
      commands.push({ target, method, params });
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
      if (method === 'Page.captureScreenshot') return new Promise(resolve => { finishFrame = () => resolve({ data: 'jpeg' }); });
      return {};
    } }
  };
  const context = vm.createContext({ chrome: api, WebSocket: Socket, URL, setTimeout, clearTimeout,
    fetch: async () => ({ json: async () => ({ port: 1 }) }), wechatDotConfig: { ...defaults.dot, browser: manual ? 'extension' : 'external' } });
  vm.runInContext(outputFiles[0].text, context);
  const request = async (operation: string, args: any = {}) => {
    while (!worker?.onmessage) await new Promise(r => setImmediate(r));
    const id = ++nextId; void worker.onmessage({ data: JSON.stringify({ id, action: 'remote', args: { operation, bindingId: 'binding', sessionId: 'control', ...args } }) });
    while (!responses.has(id)) await new Promise(r => setImmediate(r));
    const response = responses.get(id); if (response.error) throw new Error(response.error); return response.result;
  };
  return { api, tabs, request, commands, events, framePending: () => Boolean(finishFrame), finishFrame: () => finishFrame!() };
}

test('manual extension worker starts normally without the debugger API', async () => { await fixture(true); });

test('a reply sheet uses the bound top frame and keeps working without worker fonts', async () => {
  const f = await fixture();
  const url = defaults.dot.homeUrl;
  await f.request('bind');
  const task = { title: '选择文件', controls: [{ label: '预览', key: 'preview', kind: 'button' }] };
  f.api.scripting.executeScript = async () => [{ result: task }];
  f.api.tabs.sendMessage = async (tabId: number, message: any, options: any) => {
    assert.equal(tabId, 1); assert.equal(options.frameId, 0);
    assert.equal(message.url, url); assert.equal(message.kind, 'sheet');
    assert.equal(message.title, task.title); assert.equal(message.controls[0].label, '预览');
    return { image: 'jpeg' };
  };
  const screen = () => f.request('chat', { url, request: { kind: 'screen' } });
  assert.equal((await screen()).image, 'jpeg');
  f.api.tabs.sendMessage = async () => ({ error: '页面已切换' });
  await assert.rejects(screen(), /页面已切换/);
  await f.request('unbind');
});

test('a link pins its root even between released control sessions and opens the original dot path', async () => {
  const f = await fixture(); await f.request('bind');
  await f.request('start', { url: defaults.dot.homeUrl + 'dots/home' });
  assert.equal(f.tabs.get(1).url, defaults.dot.homeUrl + 'dots/home');
  await f.request('stop');
  f.tabs.get(1).url = 'https://other.example/'; f.api.tabs.onUpdated.emit(1, { url: 'https://other.example/' });
  await assert.rejects(f.request('start', { url: defaults.dot.homeUrl + 'dots/home' }), /结束|变化|连接/);
  assert.equal(f.commands.some(c => c.target.tabId === 2), false);
  assert.ok(f.events.some(e => e.method === 'Remote.bindingClosed'));
});

test('worker stop preempts its queue and old stop acknowledgements cannot close a new generation', async () => {
  const f = await fixture(); await f.request('bind'); await f.request('start', { url: defaults.dot.homeUrl });
  const frame = f.request('frame'); const frameFailure = assert.rejects(frame);
  while (!f.framePending()) await new Promise(r => setImmediate(r));
  const input = f.request('input', { input: { kind: 'click', x: 0.5, y: 0.5 } }); const inputFailure = assert.rejects(input);
  const stopping = f.request('stop'); await new Promise(r => setTimeout(r, 10)); f.finishFrame(); await stopping; await frameFailure; await inputFailure;
  assert.equal(f.commands.filter(c => c.method.startsWith('Input.')).length, 0);
  await f.request('start', { url: defaults.dot.homeUrl, sessionId: 'next' });
  await f.request('stop', { sessionId: 'control' });
  await f.request('input', { sessionId: 'next', input: { kind: 'click', x: 0.5, y: 0.5 } });
  await f.request('unbind');
});
