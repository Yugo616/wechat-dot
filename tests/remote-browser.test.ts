import test from 'node:test';
import assert from 'node:assert/strict';
import { RemoteBrowserControl } from '../src/extension/remote';
import { DotClient } from '../src/dot/client';
import defaults from '../config/defaults.json';

function browserFixture() {
  const tabs = new Map<number, any>([
    [1, { id: 1, url: 'https://chatgpt.test/dots/home', title: 'dot' }],
    [2, { id: 2, url: 'https://other.test/', title: 'unrelated' }]
  ]);
  const attached = new Set<number>();
  const events: Array<{ method: string; params: any }> = [];
  function event() { const listeners: Function[] = []; return { addListener: (f: Function) => listeners.push(f), emit: (...args: any[]) => listeners.forEach(f => f(...args)) }; }
  const api = {
    tabs: { get: async (id: number) => tabs.get(id), query: async () => [...tabs.values()], update: async (id: number) => tabs.get(id),
      goBack: async () => {}, onCreated: event(), onRemoved: event(), onUpdated: event() },
    debugger: {
      attach: async ({ tabId }: any) => { attached.add(tabId); },
      detach: async ({ tabId }: any) => { attached.delete(tabId); }, onEvent: event(), onDetach: event(),
      sendCommand: async (target: any, method: string, params: any) => {
        assert.ok(attached.has(target.tabId), 'commands require the selected tab to be attached');
        events.push({ method, params });
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 }, cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
        if (method === 'Page.captureScreenshot') return { data: 'fixture-jpeg' };
        if (method === 'Runtime.evaluate') return { result: { value: 2 } };
        return {};
      }
    }
  };
  const control = new RemoteBrowserControl(api as any, { homeUrl: 'https://chatgpt.test/', leaseMs: 30000, imageQuality: 65, imageMaxWidth: 960 });
  return { control, api, tabs, attached, events };
}

test('remote input is disabled before an explicit session and after it ends', async t => {
  const f = browserFixture(); t.after(() => f.control.stop());
  await assert.rejects(f.control.input({ kind: 'click', x: 0.5, y: 0.5 }), /结束|开启/);
  await f.control.start(1);
  await f.control.input({ kind: 'click', x: 0.25, y: 0.5 });
  const clicks = f.events.filter(e => e.method === 'Input.dispatchMouseEvent');
  assert.equal(clicks.length, 2); assert.deepEqual(clicks.map(e => [e.params.x, e.params.y]), [[200, 300], [200, 300]]);
  await f.control.stop();
  assert.equal(f.attached.size, 0);
  await assert.rejects(f.control.frame(), /结束|开启/);
});

test('only a minimized Windows capture restores the dedicated window, without requesting focus', async t => {
  const f = browserFixture(); t.after(() => f.control.stop());
  const changes: any[] = [];
  const win = { state: 'minimized', focused: false };
  let os = 'win';
  f.tabs.get(1).windowId = 7;
  Object.assign(f.api, {
    runtime: { getPlatformInfo: async () => ({ os }) },
    windows: {
      get: async (id: number) => { assert.equal(id, 7); return win; },
      update: async (id: number, patch: any) => { assert.equal(id, 7); changes.push(patch); return Object.assign(win, patch); }
    }
  });
  await f.control.start(1);
  assert.deepEqual(changes, []);
  await f.control.frame(); await f.control.frame();
  assert.deepEqual(changes, [{ state: 'normal', focused: false }]);
  await f.control.stop();
  assert.equal(win.state, 'minimized');
  await f.control.start(1); await f.control.frame(); win.focused = true; await f.control.stop();
  assert.equal(win.state, 'normal', 'never minimize a window the user has taken over');
  win.focused = false; win.state = 'minimized'; os = 'mac';
  changes.length = 0; await f.control.start(1); await f.control.frame(); await f.control.stop();
  assert.deepEqual(changes, []);
});

test('a modal prompt uses the last frame without blocking on the frozen page', async t => {
  const f = browserFixture(); t.after(() => f.control.stop()); await f.control.start(1);
  const before = await f.control.frame();
  f.api.debugger.onEvent.emit({ tabId: 1 }, 'Page.javascriptDialogOpening', { type: 'prompt', message: '请输入' });
  const count = f.events.length, modal = await f.control.frame();
  assert.equal(modal.image, before.image); assert.equal(modal.dialog?.message, '请输入');
  assert.equal(f.events.length, count);
  await f.control.input({ kind: 'dialog', text: '确认', accept: true });
  assert.equal((await f.control.frame()).dialog, undefined);
  await f.control.stop(); await f.control.start(1);
  assert.equal((await f.control.frame()).dialog, undefined);
});

test('capture uses the existing viewport so a minimized browser does not have to repaint a resized surface', async t => {
  const f = browserFixture(); t.after(() => f.control.stop()); await f.control.start(1);
  const frame = await f.control.frame(); assert.equal(frame.width, 800); assert.equal(frame.height, 600);
  const capture = f.events.find(e => e.method === 'Page.captureScreenshot');
  assert.equal(capture?.params.fromSurface, true);
  assert.equal(capture?.params.clip, undefined);
  assert.ok(!f.events.some(e => e.method === 'Page.bringToFront'));
  await f.control.input({ kind: 'click', x: 0.5, y: 0.5 });
  assert.equal(f.events.find(e => e.method === 'Input.dispatchMouseEvent')?.params.x, 400);
});

test('only the fixed dot tab and its opened child tabs can be controlled', async t => {
  const f = browserFixture(); t.after(() => f.control.stop());
  await f.control.start(1);
  await assert.rejects(f.control.input({ kind: 'select-tab', tabId: 2 }), /标签/);
  const child = { id: 3, openerTabId: 1, url: 'https://example.test/form', title: 'form' };
  f.tabs.set(3, child); f.api.tabs.onCreated.emit(child);
  assert.deepEqual((await f.control.frame()).tabs.map(t => t.id), [1, 3]);
  await f.control.input({ kind: 'select-tab', tabId: 3 });
  assert.equal((await f.control.frame()).tabId, 3);
  f.api.tabs.onRemoved.emit(1);
  await assert.rejects(f.control.frame(), /结束|开启/);
});

test('malformed input cannot become an arbitrary browser command or leave a mouse button pressed', async t => {
  const f = browserFixture(); t.after(() => f.control.stop()); await f.control.start(1);
  for (const input of [{ kind: 'click', x: NaN, y: 0 }, { kind: 'click', x: -1, y: 0 }, { kind: 'key', key: 'arbitrary' }, { kind: 'Runtime.evaluate', expression: 'anything' }]) {
    await assert.rejects(f.control.input(input as any), /操作|坐标|按键/);
  }
  assert.equal(f.events.filter(e => e.method.startsWith('Input.')).length, 0);
  await f.control.input({ kind: 'drag', x: 0.1, y: 0.2, toX: 0.4, toY: 0.5 });
  assert.equal(f.events.filter(e => e.method === 'Input.dispatchMouseEvent').at(-1)?.params.type, 'mouseReleased');
});

test('file uploads target the intercepted chooser and expire on session end', async t => {
  const f = browserFixture(); t.after(() => f.control.stop()); await f.control.start(1);
  await assert.rejects(f.control.upload(['/temporary/file.txt']), /选择/);
  f.api.debugger.onEvent.emit({ tabId: 1 }, 'Page.fileChooserOpened', { backendNodeId: 21, mode: 'selectSingle' });
  assert.equal((await f.control.frame()).fileChooser?.multiple, false);
  await f.control.upload(['/temporary/file.txt']);
  const upload = f.events.find(e => e.method === 'DOM.setFileInputFiles');
  assert.deepEqual(upload?.params, { files: ['/temporary/file.txt'], backendNodeId: 21 });
  assert.equal((await f.control.frame()).fileChooser, undefined);
});

test('canceling Chrome debugging or navigating the root to login ends control', async t => {
  const f = browserFixture(); t.after(() => f.control.stop()); await f.control.start(1);
  f.api.debugger.onDetach.emit({ tabId: 1 }, 'canceled_by_user');
  await assert.rejects(f.control.frame(), /结束|开启/);
  await f.control.start(1);
  f.api.tabs.onUpdated.emit(1, { url: 'https://auth.example.test/login' });
  await assert.rejects(f.control.frame(), /结束|开启/);
});

test('a delayed start cannot revive remote control after cancellation', async () => {
  const f = browserFixture(); let resolve!: (value: any) => void;
  let first = true;
  f.api.tabs.get = id => first ? (first = false, new Promise(r => { resolve = r; })) : Promise.resolve(f.tabs.get(id));
  const starting = f.control.start(1);
  await new Promise(r => setImmediate(r));
  await f.control.stop(); resolve({ id: 1, url: 'https://chatgpt.test/dots/home' });
  await assert.rejects(starting, /结束|开启/);
  assert.equal(f.attached.size, 0);
});

test('phone control waits for composer work and blocks new automatic writes until released', async t => {
  const dot = new DotClient(defaults.dot);
  dot.profile = { id: 'dot', name: 'dot', roomId: 'room', accountId: '', userId: 'owner', url: 'https://chatgpt.test/dots/home' };
  let finishDraft!: () => void; const calls: string[] = [];
  dot.window = {
    url: async () => dot.profile!.url,
    run: async (action: string) => action === 'request' ? { status: 200, text: JSON.stringify({ user: { id: 'owner' } }) } : new Promise<boolean>(resolve => { finishDraft = () => resolve(true); }),
    remote: async (operation: string) => { calls.push(operation); return {}; }
  } as any;
  t.after(() => dot.endRemote());
  const clearing = dot.clearDraft('old draft', []);
  await new Promise(r => setImmediate(r));
  const opening = dot.beginRemote();
  await new Promise(r => setImmediate(r)); assert.deepEqual(calls, []);
  finishDraft(); await clearing; await opening;
  assert.equal(dot.remoteActive, true); assert.deepEqual(calls, ['bind', 'start']);
  await assert.rejects(dot.clearDraft('new draft', []), /手机|远程/);
  await dot.endRemote(); assert.equal(dot.remoteActive, false); assert.deepEqual(calls, ['bind', 'start', 'stop', 'unbind']);
});

test('an account or browser change revokes the remote session before exposing another frame', async t => {
  const dot = new DotClient(defaults.dot); let user = 'owner'; const calls: string[] = [];
  dot.profile = { id: 'dot', name: 'dot', roomId: 'room', accountId: '', userId: 'owner', url: defaults.dot.homeUrl };
  dot.window = { run: async () => ({ status: 200, text: JSON.stringify({ user: { id: user } }) }), remote: async (operation: string) => { calls.push(operation); return {}; } } as any;
  t.after(() => dot.endRemote());
  await dot.beginRemote(); user = 'someone-else';
  await assert.rejects(dot.remoteFrame(), /账号|登录|连接/);
  assert.equal(dot.remoteActive, false); assert.ok(!calls.includes('frame'));
});

test('stop cancels queued input immediately even while a screenshot is unresolved', async () => {
  const f = browserFixture(); await f.control.start(1);
  const original = f.api.debugger.sendCommand; let finish!: () => void;
  f.api.debugger.sendCommand = async (target, method, params) => method === 'Page.captureScreenshot' ? new Promise(resolve => { finish = () => resolve({ data: 'jpeg' }); }) : original(target, method, params);
  const frame = f.control.frame(); const frameRejected = assert.rejects(frame, /结束/);
  while (!finish) await new Promise(r => setImmediate(r));
  const input = f.control.input({ kind: 'click', x: 0.5, y: 0.5 }); const inputRejected = assert.rejects(input, /结束/);
  await f.control.stop(); finish(); await frameRejected; await inputRejected;
  assert.equal(f.events.filter(e => e.method.startsWith('Input.')).length, 0);
});

test('composer stays blocked until remote detach finishes and a new session waits for that barrier', async () => {
  const dot = new DotClient(defaults.dot); let finishStop!: () => void; const calls: string[] = [];
  dot.profile = { id: 'dot', name: 'dot', roomId: 'room', accountId: '', userId: 'owner', url: defaults.dot.homeUrl };
  dot.window = { run: async () => ({ status: 200, text: JSON.stringify({ user: { id: 'owner' } }) }), remote: async (operation: string) => {
    calls.push(operation); if (operation === 'stop') return new Promise(resolve => { finishStop = () => resolve({}); }); return {};
  } } as any;
  await dot.beginRemote(); const closing = dot.endRemote('released');
  assert.equal(dot.remoteActive, true, 'detach is still using the page');
  const opening = dot.beginRemote(); await new Promise(r => setImmediate(r));
  assert.equal(calls.filter(x => x === 'start').length, 1);
  finishStop(); await closing; await opening;
  const nextClosing = dot.endRemote(); await new Promise(r => setImmediate(r)); finishStop(); await nextClosing;
});

test('a workspace switch revokes a link even after the phone releases its control lease', async () => {
  const dot = new DotClient(defaults.dot); let ended = 0;
  dot.profile = { id: 'dot', name: 'dot', roomId: 'room', accountId: 'workspace-a', userId: 'owner', url: defaults.dot.homeUrl };
  dot.window = { run: async () => ({ status: 200, text: JSON.stringify({ user: { id: 'owner' } }) }), remote: async () => ({}) } as any;
  await dot.beginRemote(); await dot.endRemote('released'); dot.on('remote-ended', () => { ended++; });
  await (dot as any).observe('Network.requestWillBeSent', { request: { url: defaults.dot.homeUrl + 'backend-api/ping', method: 'GET', headers: { 'ChatGPT-Account-Id': 'workspace-b' } } });
  assert.equal(ended, 1);
  await dot.endRemote();
});
