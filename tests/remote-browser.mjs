import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { buildExtension } from '../scripts/extension.mjs';
import { fixtureArguments, headed } from './fixture-browser.cjs';

const require = createRequire(import.meta.url);
const { ExtensionBrowser } = require('../src/dot/extension-browser.ts');
const { configureRuntime } = require('../src/runtime.ts');

const data = await mkdtemp(join(tmpdir(), 'wechat-dot-remote-browser-'));
const resources = join(data, 'resources'); await mkdir(resources);
if (process.env.WECHAT_DOT_BROWSER_RUNTIME) await symlink(resolve(process.env.WECHAT_DOT_BROWSER_RUNTIME), join(data, 'Browser Runtime'), process.platform === 'win32' ? 'junction' : 'dir');
const defaults = JSON.parse(await readFile('config/defaults.json', 'utf8'));
const events = []; let loads = 0;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, base);
  if (url.pathname === '/event') { const parts = []; for await (const p of req) parts.push(p); events.push(JSON.parse(Buffer.concat(parts))); return res.end('{}'); }
  if (url.pathname === '/seen') { loads++; return res.end('{}'); }
  if (url.pathname === '/iframe') { res.setHeader('Content-Type', 'text/html'); return res.end(`<button style="position:absolute;left:0;top:0;width:200px;height:40px" onclick="parent.postMessage({kind:'iframe',trusted:event.isTrusted},'*')">iframe button</button>`); }
  if (url.pathname === '/child') { res.setHeader('Content-Type', 'text/html'); return res.end('<title>Child page</title><h1>Child page</h1>'); }
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>Remote fixture</title><style>body{height:2200px}button,textarea,input,iframe{position:absolute;left:20px;box-sizing:border-box;width:200px}button{top:40px;height:40px}textarea{top:100px;height:60px}input[type=file]{top:190px}input[type=range]{top:250px;height:40px}iframe{top:320px;height:60px;border:0}#child{top:400px}</style>
    <button onclick="report({kind:'click',trusted:event.isTrusted,webdriver:navigator.webdriver})">Card choice</button>
    <textarea id="prompt-textarea" oninput="report({kind:'input',value:this.value})"></textarea>
    <input type="file" onchange="this.files[0].text().then(value=>report({kind:'file',value}))">
    <input type="range" value="0" min="0" max="100" oninput="report({kind:'drag',value:this.value})">
    <iframe src="http://localhost:${server.address().port}/iframe"></iframe>
    <button id="child" onclick="window.open('/child','_blank')">Open child</button>
    <script>function report(value){return fetch('/event',{method:'POST',body:JSON.stringify(value)})}fetch('/seen');addEventListener('message',e=>{if(e.data?.kind==='iframe')report(e.data)});addEventListener('scroll',()=>report({kind:'scroll',value:scrollY}));</script>`);
});
server.listen(0); await once(server, 'listening'); const base = `http://127.0.0.1:${server.address().port}`;
const config = { ...defaults.dot, homeUrl: base + '/', requestTimeoutMs: 15000, pollIntervalMs: 200, remote: { ...defaults.dot.remote, leaseMs: 15000 } };
config.backgroundArguments = fixtureArguments(config.backgroundArguments);
await buildExtension(resources, config);
configureRuntime({ userDirectory: data, extensionDirectory: resources, fetch });
const browser = new ExtensionBrowser(config);
const remote = (operation, args = {}) => browser.remote(operation, { bindingId: "fixture-link", sessionId: "fixture-control", url: config.homeUrl, ...args });
const wait = async (check, label) => { const end = Date.now() + 10000; while (!check()) { if (Date.now() > end) throw new Error(label); await new Promise(r => setTimeout(r, 50)); } };
let frame;
const click = (x, y) => remote('input', { input: { kind: 'click', tabId: frame.tabId, x: x / frame.width, y: y / frame.height } });
try {
  await browser.open(false); await wait(() => loads > 0, 'fixture page did not load');
  await remote('bind'); await remote('start'); frame = await remote('frame');
  assert.ok(frame.image.startsWith('/9j/')); assert.ok(frame.width > 0 && frame.height > 0);
  await click(100, 60); await wait(() => events.some(e => e.kind === 'click'), 'trusted click did not reach the page');
  const pressed = events.find(e => e.kind === 'click'); assert.equal(pressed.trusted, true);
  if (headed) assert.equal(pressed.webdriver, false, 'normal Chrome should use the production login mode');
  await click(100, 130); await remote('input', { input: { kind: 'text', text: '中文 remote input' } });
  await wait(() => events.some(e => e.kind === 'input' && e.value === '中文 remote input'), 'Chinese input failed');
  await click(80, 200); frame = await remote('frame'); assert.equal(frame.fileChooser.multiple, false);
  const file = join(data, 'upload.txt'); await writeFile(file, 'remote upload 中文');
  await remote('upload', { files: [file] }); await wait(() => events.some(e => e.kind === 'file' && e.value === 'remote upload 中文'), 'file selection failed');
  await remote('input', { input: { kind: 'drag', x: 30 / frame.width, y: 270 / frame.height, toX: 190 / frame.width, toY: 270 / frame.height } });
  await wait(() => events.some(e => e.kind === 'drag' && Number(e.value) > 50), 'drag failed');
  await click(100, 340); await wait(() => events.some(e => e.kind === 'iframe' && e.trusted), 'iframe click failed');
  await remote('input', { input: { kind: 'scroll', x: 0.8, y: 0.7, deltaX: 0, deltaY: 500 } });
  await wait(() => events.some(e => e.kind === 'scroll' && e.value > 0), 'scroll failed');
  await remote('input', { input: { kind: 'scroll', x: 0.8, y: 0.7, deltaX: 0, deltaY: -500 } });
  await wait(() => events.at(-1)?.kind === 'scroll' && events.at(-1)?.value === 0, 'scroll reset failed');
  await click(100, 420);
  for (let i = 0; i < 30; i++) { frame = await remote('frame'); if (frame.tabs.length > 1) break; await new Promise(r => setTimeout(r, 100)); }
  assert.equal(frame.tabs.length, 2); const child = frame.tabs.find(t => t.id !== frame.tabId);
  await remote('input', { input: { kind: 'select-tab', tabId: child.id } });
  assert.equal((await remote('frame')).tabId, child.id);
  await remote('stop'); await assert.rejects(remote('frame'), /结束/);
  assert.equal(new URL(await browser.url()).origin, base, 'original dot connection remains usable');
  console.log('PASS: dedicated Chrome (' + (headed ? 'window' : 'headless') + '), JPEG, trusted clicks, Chinese text, file upload, drag, iframe, scroll, child tab, stop and connection reuse. Local fixtures only.');
} finally { await browser.dispose(); server.closeAllConnections(); await new Promise(r => server.close(r)); await rm(data, { recursive: true, force: true, maxRetries: 4 }); }
