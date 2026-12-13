import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import { buildExtension } from '../scripts/extension.mjs';
import { fixtureArguments } from './fixture-browser.cjs';

const require = createRequire(import.meta.url);
const { DotClient } = require('../src/dot/client.ts');
const { RemotePanel } = require('../src/remote/server.ts');
const { configureRuntime } = require('../src/runtime.ts');
const data = await mkdtemp(join(tmpdir(), 'wechat-dot-remote-ui-'));
const resources = join(data, 'resources'); await mkdir(resources);
if (process.env.WECHAT_DOT_BROWSER_RUNTIME) await symlink(resolve(process.env.WECHAT_DOT_BROWSER_RUNTIME), join(data, 'Browser Runtime'), process.platform === 'win32' ? 'junction' : 'dir');
const config = JSON.parse(await readFile('config/defaults.json', 'utf8'));
config.dot.backgroundArguments = fixtureArguments(config.dot.backgroundArguments);
const external = process.env.WECHAT_DOT_TEST_TUNNEL === '1';
const events = []; let loads = 0;
const server = createServer(async (req, res) => {
  if (req.url === '/api/auth/session') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ user: { id: 'fixture-owner' } })); }
  if (req.url === '/event') { const parts = []; for await (const part of req) parts.push(part); events.push(JSON.parse(Buffer.concat(parts))); return res.end('{}'); }
  if (req.url === '/seen') { loads++; return res.end('{}'); }
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><meta charset="utf-8"><title>dot · 测试卡片</title><style>body{font:18px system-ui;background:#f9f8f4;color:#252823;padding:20px}button,textarea,input{position:absolute;left:30px;box-sizing:border-box;width:260px}h2{margin:0}button{top:100px;height:50px;border:1px solid #bac9be;border-radius:8px;background:#e1eee5}textarea{top:170px;height:70px}input{top:270px}p{margin-top:320px}</style>
  <h2>选择导出格式</h2><div data-message-id="card"><button onclick="report({kind:event.isTrusted?'choice':'inline',trusted:event.isTrusted});if(!event.isTrusted){document.querySelector('h2').textContent='导出文档';this.textContent='重新选择格式'}">导出为 PDF</button></div>
  <textarea id="notes" placeholder="其他要求" oninput="report({kind:'text',value:this.value})"></textarea>
  <div id="prompt-textarea" contenteditable="true"></div>
  <button style="top:100px;left:305px;width:100px" onclick="report({kind:'confirm',value:confirm('继续操作吗？')})">确认</button>
  <div style="position:absolute;top:170px;left:305px;width:200px;height:40px;background:#ddd" onpointerdown="this.setPointerCapture(event.pointerId);this.start=event.clientX" onpointerup="report({kind:'drag',value:event.clientX-this.start})">拖动</div>
  <input type="file" onchange="this.files[0].text().then(value=>report({kind:'file',value}))"><p>这是本地测试页面，不包含任何真实账号。</p>
  <script>function report(value){return fetch('/event',{method:'POST',body:JSON.stringify(value)})}fetch('/seen')</script>`);
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
config.dot.homeUrl = origin + '/';
if (!external) config.remote.pollMs = 250;
await buildExtension(resources, config.dot);
configureRuntime({ userDirectory: data, extensionDirectory: resources, fetch });
const dot = new DotClient(config.dot);
const started = Date.now();
const progress = text => console.log(`${Date.now()-started}ms: ${text}`);
if (external) { const getFrame = dot.remoteFrame.bind(dot); dot.remoteFrame = async () => { const frame = await getFrame(); progress(`frame ${frame.width}x${frame.height}, ${frame.image.length} base64 bytes`); return frame; }; dot.on('remote-ended', reason => progress('control ended: ' + reason)); dot.on('remote-active', active => progress('control active: ' + active)); }
const panel = new RemotePanel(dot, config, data, external ? { status: progress } : { startTunnel: async url => ({ url, close: async () => {} }) });
const wait = async (check, label, ms = 15000) => { const deadline = Date.now() + ms; while (!await check()) { if (Date.now() > deadline) throw new Error(label); await new Promise(r => setTimeout(r, 100)); } };
let phone;
try {
  await dot.open(false); await wait(() => loads > 0, 'fixture did not load');
  dot.profile = { id: 'fixture-dot', name: '测试 dot', roomId: 'fixture-room', accountId: '', userId: 'fixture-owner', url: origin + '/dots/home' };
  if (!external) {
    await dot.showConversation(false);
    await dot.window.hide();
    progress('reading WeChat reply sheet while minimized');
    const shot = await dot.interact({ kind: 'screen' });
    assert.equal(shot.title, '选择导出格式');
    if (process.env.WECHAT_DOT_CARD_SCREENSHOT) await writeFile(process.env.WECHAT_DOT_CARD_SCREENSHOT, Buffer.from(shot.image, 'base64'));
    progress('reading original image while minimized');
    const original = await dot.interact({ kind: 'original' });
    assert.ok(original.image.startsWith('/9j/') && original.image !== shot.image);
    assert.ok(shot.image.startsWith('/9j/')); assert.ok(shot.controls.some(c => c.label === '导出为 PDF'));
    const jpeg = Buffer.from(shot.image, 'base64');
    const header = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
    assert.ok(header >= 0 && jpeg.readUInt16BE(header + 7) <= config.dot.remote.imageMaxWidth);
    assert.equal(dot.remoteActive, false);
    const choice = { kind: 'choice', messageId: 'card', label: '导出为 PDF' };
    await assert.rejects(dot.interact({ ...choice, messageId: 'old-card' }));
    await dot.interact(choice);
    await wait(() => events.some(e => e.kind === 'inline'), 'WeChat option failed');
    const changed = await dot.interact({kind:'screen'});
    assert.equal(changed.title, '导出文档');
    assert.equal(changed.controls[0].label, '重新选择格式');
    assert.notEqual(changed.controls[0].key, shot.controls[0].key);
    await assert.rejects(dot.interact({kind:'click',key:shot.controls[0].key}), /画面变了/);
    const oldField = shot.controls.find(c => c.kind === 'field');
    const field = changed.controls.find(c => c.kind === 'field');
    assert.notEqual(field.key, oldField.key, 'when the question changes an unchanged input must not accept old replies');
    await assert.rejects(dot.interact({ kind: 'fill', key: oldField.key, text: 'private' }), /画面变了/);
    await assert.rejects(dot.interact({ kind: 'fill', key: 'stale', text: 'private' }));
    await dot.interact({ kind: 'fill', key: field.key, text: '备注' });
    await wait(() => events.some(e => e.kind === 'text' && e.value === '备注'), 'WeChat fill failed');
    assert.ok(!events.some(e => e.value === 'private'));
    progress('reading WeChat grid');
    let grid = await dot.interact({ kind: 'grid' });
    assert.ok(grid.grid?.key && grid.image.startsWith('/9j/'));
    const cell = { x: 130 / grid.grid.width, y: 125 / grid.grid.height };
    await assert.rejects(dot.interact({ kind: 'point', key: 'old', from: cell }));
    grid = await dot.interact({ kind: 'grid' });
    progress('clicking grid');
    const afterPoint = await dot.interact({ kind: 'point', key: grid.grid.key, from: cell });
    await wait(() => events.some(e => e.kind === 'choice' && e.trusted), 'WeChat grid click failed');
    assert.ok(afterPoint.grid?.key && afterPoint.image.startsWith('/9j/'));
    const { width, height, key } = afterPoint.grid;
    progress('dragging on grid');
    if (process.env.WECHAT_DOT_GRID_SCREENSHOT) await writeFile(process.env.WECHAT_DOT_GRID_SCREENSHOT, Buffer.from(afterPoint.image, 'base64'));
    await dot.interact({ kind: 'drag', key, from: { x: 315/width, y: 192/height }, to: { x: 470/width, y: 192/height } });
    progress('drag distance ' + events.find(e => e.kind === 'drag')?.value);
    await wait(() => events.some(e => e.kind === 'drag' && Number(e.value) > 50), 'WeChat grid drag failed');
    const updated = await dot.interact({ kind: 'screen' });
    await dot.interact({ kind: 'fill', key: updated.controls.find(c => c.kind === 'field').key, text: '' });
    await wait(() => events.some(e => e.kind === 'text' && e.value === ''), 'reset fixture field failed');
    events.length = 0;
    progress('WeChat-only choice, marked frame, field input and stale control rejection passed');
  }
  const link = await panel.link(); if (external) progress('public link ready');
  const target = config.dot.runtime.platforms[`${process.platform}-${process.arch}`];
  phone = await chromium.launch({ executablePath: join(data, 'Browser Runtime', `${target.platform}-${config.dot.runtime.version}`, target.executable), headless: true });
  const context = await phone.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  if (!external) {
    page.on('response', r => { if (!r.ok()) progress('test API ' + new URL(r.url()).pathname + ' ' + r.status()); });
    dot.on('remote-ended', reason => progress('session ' + reason));
  }
  await wait(async () => { try { return (await fetch(new URL(link).origin)).ok; } catch { return false; } }, 'external page did not become reachable', 30000);
  await page.goto(link); if (external) progress('phone page loaded');
  await page.locator('#choices button').first().waitFor({ state: 'visible', timeout: 30000 });
  assert.equal(await page.locator('#screen').isVisible(), false, 'direct choices come first');
  if (external) progress('phone frame visible');
  assert.equal(await dot.window.url(), dot.profile.url, 'phone must show the original dot rather than the browser home page');
  assert.equal(new URL(page.url()).hash, '', 'phone does not retain the access token in visible URL');
  const click = async (x, y) => {
    await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('已连接'));
    const frame = await dot.remoteFrame(), box = await page.locator('#screen').boundingBox();
    await page.touchscreen.tap(box.x + x / frame.width * box.width, box.y + y / frame.height * box.height);
  };
  if (!external) {
    let frames = 0;
    const originalFrame = dot.remoteFrame.bind(dot);
    dot.remoteFrame = async () => { frames++; return originalFrame(); };
    await page.waitForTimeout(config.remote.pollMs * 10);
    assert.ok(frames > 0 && frames < 8, 'unchanged pages should take fewer screenshots: ' + frames);
    progress('idle refreshes in 10 polling intervals: ' + frames);
    dot.remoteFrame = originalFrame;
    await page.setViewportSize({ width: 320, height: 640 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    await page.setViewportSize({ width: 390, height: 844 });
  }
  if (process.env.WECHAT_DOT_TASK_SCREENSHOT) await page.locator('#task').screenshot({ path: process.env.WECHAT_DOT_TASK_SCREENSHOT });
  await page.getByRole('button', {name: external ? '导出为 PDF' : '重新选择格式', exact: true}).click();
  await wait(() => events.some(e => e.kind === 'choice' && e.trusted), 'direct phone button failed');
  await page.locator('#preview').click();
  await page.locator('#screen').waitFor({state:'visible'});
  const normal = await page.locator('#screen').boundingBox();
  if (!external) {
    assert.equal(await page.locator('#drag').isVisible(), false);
    await page.locator('#more').click(); await page.locator('#drag').waitFor({state:'visible'});
    await page.locator('#more').click();
  }
  events.length = 0;
  await page.locator('#zoom').click();
  assert.ok((await page.locator('#screen').boundingBox()).width > normal.width);
  await click(130, 125); await wait(() => events.some(e => e.kind === 'choice' && e.trusted), 'phone choice did not reach original card');
  await page.locator('#zoom').click();
  if (!external) {
    progress('opening dialog');
    await click(340, 125);
    await page.locator('#dialogYes').waitFor({ state: 'visible', timeout: 6000 });
    progress('answering dialog');
    await page.locator('#dialogYes').click();
    await wait(() => events.some(e => e.kind === 'confirm' && e.value), 'modal confirmation failed');
    await page.locator('#dialog').waitFor({ state: 'hidden' });
    progress('dialog dismissed');
  }
  let releaseFocus, sawFocus;
  const focusing = new Promise(resolve => { sawFocus = resolve; }), heldFocus = new Promise(resolve => { releaseFocus = resolve; });
  await page.route('**/api/input', async route => { sawFocus(); await heldFocus; await route.continue(); }, { times: 1 });
  await click(130, 200); await focusing;
  const disabledWhileFocusing = await page.locator('#send').isDisabled(); releaseFocus();
  assert.equal(disabledWhileFocusing, true, 'send must not silently discard text while the previous focus action is pending');
  let releaseFrame, sawFrame, frameHeld = false;
  const frameStarted = new Promise(resolve => { sawFrame = resolve; }), heldFrame = new Promise(resolve => { releaseFrame = resolve; });
  await page.route('**/api/frame', async route => {
    if (!frameHeld && events.some(e => e.kind === 'text')) { frameHeld = true; sawFrame(); await heldFrame; }
    await route.continue();
  });
  await page.locator('#text').waitFor({ state: 'visible', timeout: config.remote.requestTimeoutMs });
  await page.locator('#text').fill('中文输入，保留原卡片'); await page.locator('#send').click();
  await wait(() => events.some(e => e.kind === 'text' && e.value === '中文输入，保留原卡片'), 'phone text failed');
  await frameStarted;
  const safeWhileRefreshing = await page.locator('#send').isDisabled() || await page.locator('#text').inputValue() === '';
  releaseFrame(); assert.equal(safeWhileRefreshing, true, 'an acknowledged draft cannot be sent a second time while its new frame is delayed');
  await page.waitForFunction(() => document.getElementById('text').value === '');
  assert.equal(events.filter(e => e.kind === 'text' && e.value === '中文输入，保留原卡片').length, 1);
  await click(100, 280); await page.locator('#file').waitFor({ state: 'visible' });
  const file = join(data, 'phone.txt'); await writeFile(file, 'phone file 中文');
  const choosing = page.waitForEvent('filechooser'); await page.locator('#file').click(); const chooser = await choosing;
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(dot.remoteActive, true, 'native file picker must retain the browser chooser');
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await chooser.setFiles(file);
  await wait(() => events.some(e => e.kind === 'file' && e.value === 'phone file 中文'), 'phone file failed');
  await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('已连接'));
  await page.screenshot({ path: process.env.WECHAT_DOT_PHONE_SCREENSHOT || join(data, 'phone.png'), fullPage: true });
  await context.setOffline(true);
  await page.waitForFunction(() => document.getElementById('send').disabled);
  assert.doesNotMatch(await page.locator('#status').textContent(), /fetch|networkerror/i);
  await page.locator('#resume').waitFor({ state: 'visible', timeout: config.dot.remote.leaseMs + config.remote.requestTimeoutMs + 5000 });
  await page.locator('#end').click(); assert.doesNotMatch(await page.locator('#status').textContent(), /操作已结束/, 'failed close must not claim confirmation');
  await context.setOffline(false); await page.locator('#resume').click();
  await page.locator('#preview').click();
  await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('已连接'));
  assert.equal(events.filter(e => e.kind === 'choice').length, 1, 'network recovery must not replay input');
  await page.reload(); await page.locator('#resume, #screen, #preview').filter({ visible: true }).first().waitFor();
  if (await page.locator('#resume').isVisible()) await page.locator('#resume').click();
  await page.locator('#preview').click();
  await page.locator('#screen').waitFor({ state: 'visible' });
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.locator('#resume').waitFor({ state: 'visible' });
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await page.locator('#end').click(); await wait(() => !dot.remoteActive, 'end did not release composer');
  await page.locator('#screen').waitFor({ state: 'hidden' });
  await page.locator('#send').waitFor({ state: 'hidden' });
  await new Promise(r => setTimeout(r, 20)); assert.equal((await fetch(new URL(link).origin + '/api/connect', { method: 'POST', headers: { Authorization: 'Bearer ' + new URL(link).hash.slice(1) }, body: '{}' })).status, 410, 'ending a paused page revokes its token');
  assert.equal(errors.length, 0, errors.join('\n'));
  console.log(`PASS: ${external ? 'external HTTPS tunnel' : 'loopback'} phone page: actual dedicated Chrome card click, Chinese input, upload, token removal, offline recovery without replay, reload and end. HTML ${Buffer.byteLength(require('../src/remote/page.ts').remotePage)} bytes. Fixtures only.`);
} finally {
  await phone?.close(); await panel.close(); await dot.dispose(); server.closeAllConnections(); await new Promise(r => server.close(r));
  await rm(data, { recursive: true, force: true, maxRetries: 4 });
}
