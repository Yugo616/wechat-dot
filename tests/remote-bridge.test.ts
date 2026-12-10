import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import defaults from '../config/defaults.json';
import { StateStore, connectionKey } from '../src/state';
import { Bridge } from '../src/bridge';
import { DotRemoteBusyError } from '../src/dot/client';
import { normalizeDotMessage } from '../src/dot/protocol';
import { acceptDot, expireBacklog } from '../src/queue';
import { manageBacklog } from '../src/backlog';

const members = new Set(['dot']);
const raw = (id: string, status = 'in_progress', text = '') => ({ id, account_user_id: 'dot', generation: { status }, content: { text, elicitation: { id: 'question' } } });
async function setup(t: any) {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-dot-remote-bridge-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new StateStore(directory); await store.load();
  await store.update(s => {
    s.weixin = { userId: 'owner', botId: 'bot', baseUrl: '', token: '' }; s.contextToken = 'context';
    s.dot = { id: 'dot', roomId: 'room', userId: 'user', accountId: 'account', name: 'dot', url: '' };
  });
  return store;
}

test('rich replies preserve visible text and files while recognizing cards and browser handoff', () => {
  const card = normalizeDotMessage(raw('card'), members)!;
  assert.deepEqual(card.interactive, { kind: 'card' }); assert.equal(card.complete, false);
  assert.deepEqual(normalizeDotMessage({ id: 'options', account_user_id: 'dot', message_metadata: { option_picker: { options: ['A', 'B'] } }, content: { text: '选一个' } }, members)?.interactive, { kind: 'card' });
  const browser = normalizeDotMessage({ ...raw('browser', 'completed', '请帮我操作'), content: { text: '请帮我操作', attachments: [{ type: 'file', file_id: 'file' }] }, message_metadata: { cloud_browser_handoff: {} } }, members)!;
  assert.deepEqual(browser.interactive, { kind: 'browser' }); assert.equal(browser.text, '请帮我操作'); assert.equal(browser.attachments.length, 1);
  const hidden = normalizeDotMessage({ id: 'hidden', raw_messages: [{ author: { role: 'assistant' }, channel: 'analysis', content: { parts: ['private'] }, metadata: { browser_activity: {} } }], attachments: [{ type: 'widget', metadata: { hidden: true } }] }, members)!;
  assert.equal(hidden.interactive, undefined); assert.equal(hidden.text, '');
  const unknown = normalizeDotMessage({ id: 'unknown', account_user_id: 'dot', content: { attachments: [{ type: 'future-type' }] } }, members)!;
  assert.equal(unknown.interactive, undefined);
});

test('a waiting card notifies once even behind an unfinished response without completing the final message', async t => {
  const store = await setup(t);
  const waiting = raw('card');
  const first = { id: 'first', account_user_id: 'dot', generation: { status: 'in_progress' }, content: { text: 'stream fragment' } };
  await acceptDot(store, [first, waiting], members); await acceptDot(store, [first, waiting], members);
  assert.deepEqual(store.data.outbound.map(j => j.id), ['interaction:card']);
  assert.equal(store.data.outbound[0].message.complete, true);
  assert.equal(store.data.outbound[0].message.text, '', 'Do not forward incomplete response text');
  assert.equal(store.data.dotCursor, undefined);
  await acceptDot(store, [{ ...first, generation: { status: 'completed' } }, raw('card', 'completed', '完成了')], members);
  assert.deepEqual(store.data.outbound.map(j => j.id), ['interaction:card', 'first', 'card']);
  assert.equal(store.data.outbound.find(j => j.id === 'card')!.message.interactive, undefined);
  assert.equal(store.data.dotCursor, 'card');
});

test('held interaction notices can be restored or cleared without regenerating a cleared notice', async t => {
  const store = await setup(t); await acceptDot(store, [raw('card'), raw('other')], members);
  await expireBacklog(store, 1, Date.now() + 10);
  await manageBacklog(store, 'clear', { connection: connectionKey(store.data)!, keys: ['outbound:interaction:card'] });
  await manageBacklog(store, 'restore', { connection: connectionKey(store.data)!, keys: ['outbound:interaction:other'] });
  await acceptDot(store, [raw('card'), raw('other')], members);
  assert.equal(store.data.outbound.length, 2);
  assert.equal(store.data.outbound[0].dismissed, true); assert.equal(store.data.outbound[0].message.interactive, undefined);
  assert.equal(store.data.outbound[1].phase, 'pending'); assert.ok(store.data.outbound[1].message.interactive);
});

test('phone control prevents both draft cleanup and sending, including the acquisition race', async t => {
  const store = await setup(t); let cleared = 0, sent = 0;
  await store.update(s => { s.inbound = [
    { id: 'old', phase: 'done', expired: true, composing: true, message: {} },
    { id: 'new', phase: 'pending', message: { item_list: [{ text_item: { text: '你好' } }] } }
  ]; });
  const dot = { remoteActive: true, clearDraft: async () => { cleared++; }, send: async () => { sent++; throw new DotRemoteBusyError(); } };
  const bridge = new Bridge(store, {} as any, dot as any, defaults, () => {});
  await (bridge as any).submit(); assert.equal(cleared, 0); assert.equal(sent, 0);
  dot.remoteActive = false;
  await (bridge as any).submit(); assert.equal(cleared, 1); assert.equal(sent, 1);
  assert.equal(store.data.inbound[1].phase, 'pending'); assert.equal(store.data.inbound[1].lastError, undefined);
});

test('the exact WeChat command queues a page link locally and ordinary wording still reaches dot', async t => {
  const store = await setup(t); const sent: string[] = [];
  await store.update(s => { s.inbound = ['打开操作页', '怎么打开操作页？'].map((text, i) => ({ id: String(i), phase: 'pending', message: { item_list: [{ text_item: { text } }] } })); });
  const dot = { send: async (text: string) => { sent.push(text); return 'delivered'; } };
  const bridge = new Bridge(store, {} as any, dot as any, defaults, () => {}, { link: async () => 'https://fixture.example/#token', close: async () => {} });
  await (bridge as any).submit();
  assert.deepEqual(sent, []); assert.ok(store.data.outbound[0].message.interactive);
  await (bridge as any).submit(); assert.deepEqual(sent, ['怎么打开操作页？']);
});

test('a slow operation page never blocks later plain-text replies and links are not saved as credentials', async t => {
  const store = await setup(t); const sent: string[] = []; let ready!: () => void;
  await acceptDot(store, [raw('card', 'completed', '选一个'), { id: 'text', account_user_id: 'dot', content: { text: '普通回复' } }], members);
  const panel = { link: () => new Promise<string>(resolve => { ready = () => resolve('https://fixture.example/#secret'); }), close: async () => {} };
  const bridge = new Bridge(store, { send: async (items: any[]) => { sent.push(items[0].text_item.text); } } as any, {} as any, defaults, () => {}, panel);
  const signal = new AbortController().signal;
  const linking = (bridge as any).deliver(signal, 'media');
  await new Promise(r => setImmediate(r)); await (bridge as any).deliver(signal, 'text');
  assert.deepEqual(sent, ['选一个', '普通回复']);
  ready(); await linking;
  assert.match(sent.at(-1)!, /打开操作页[\s\S]*https:\/\/fixture.example\/#secret/);
  assert.ok(!JSON.stringify(store.data).includes('secret'));
  assert.ok(store.data.outbound.every(j => j.phase === 'done'));
});
