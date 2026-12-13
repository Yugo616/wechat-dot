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
import { cardText, ChatMenu, screenText } from '../src/remote/chat';

test('WeChat tells people exactly what to type and keeps the raw view separate', () => {
  const menu = new ChatMenu(defaults.storage.maxBacklogAgeMs);
  const options = ['香港', '上海'];
  const text = cardText({ kind: 'card', options }, defaults.weixin.maxTextLength);
  assert.match(text, /香港.*选1/);
  assert.match(text, /上海.*选2/);
  assert.ok(!text.includes('网格'));
  const controls = [{ label: '香港', key: 'hk', kind: 'button' as const }, { label: '备注', key: 'note', kind: 'field' as const }];
  const steps = screenText(controls, defaults.weixin.maxTextLength);
  assert.match(steps, /香港.*点1/); assert.match(steps, /备注.*填2 /);
  assert.ok(!steps.includes('网格'));
  assert.deepEqual(menu.parse('看原图'), {kind:'original'});
  assert.equal(menu.parse('我想看原图'), undefined);
  menu.delivered('interaction:travel', options);
  assert.equal(menu.parse('香港'), undefined, 'ordinary words must not trigger clicks');
});

test('WeChat uses the current visible question and choices without guessing the topic', () => {
  const menu = new ChatMenu(defaults.storage.maxBacklogAgeMs);
  for (const [id, question, options] of [
    ['format', '导出哪种格式？', ['PDF', 'Word 文档']],
    ['schedule', '什么时候提醒？', ['一小时后', '明天上午']]
  ] as const) {
    const card = normalizeDotMessage({ id, account_user_id: 'dot', message_metadata: { option_picker: {
      question, options: [{ label: 'hidden', hidden: true }, ...options, { label: 'disabled', disabled: true }]
    } } }, new Set(['dot']))!.interactive!;
    const text = cardText(card, defaults.weixin.maxTextLength);
    assert.equal(text.split('\n')[0], question);
    assert.ok(text.includes(options[0] + '　回复「选1」') && text.includes(options[1] + '　回复「选2」'));
    assert.doesNotMatch(text, /disabled|hidden/);
    menu.delivered('interaction:' + id, card.options);
  }
  assert.deepEqual(menu.parse('选1'), { kind: 'choice', messageId: 'schedule', label: '一小时后' });
});

test('grid actions require a delivered frame, use cell centers, and expire after one use', () => {
  const menu = new ChatMenu(defaults.storage.maxBacklogAgeMs);
  const grid = { key: 'test', columns: 8, rows: 5, width: 800, height: 500 };
  assert.equal(typeof menu.parse('点B3'), 'string');
  menu.stage('image', [], grid); assert.equal(typeof menu.parse('点B3'), 'string');
  menu.delivered('image');
  assert.equal(typeof menu.parse('点J5'), 'string');
  assert.deepEqual(menu.parse('拖 B3 到 D4'), { kind: 'drag', key: 'test', from: { x: 1.5/8, y: 2.5/5 }, to: { x: 3.5/8, y: 3.5/5 } });
  assert.equal(typeof menu.parse('点B3'), 'string');
  assert.equal(menu.parse('帮我点B3'), undefined);
});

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
  assert.deepEqual(normalizeDotMessage({ id: 'options', account_user_id: 'dot', message_metadata: { option_picker: { options: ['A', 'B'] } }, content: { text: '选一个' } }, members)?.interactive, { kind: 'card', options: ['A', 'B'] });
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

test('a slow operation page never blocks plain text or card menus and links are not saved as credentials', async t => {
  const store = await setup(t); const sent: string[] = []; let ready!: () => void;
  await acceptDot(store, [{ id: 'text', account_user_id: 'dot', content: { text: '普通回复' } }], members);
  await store.update(s => { s.inbound = [{ id: 'manual', phase: 'pending', message: { item_list: [{ text_item: { text: '打开操作页' } }] } }]; });
  const panel = { link: () => new Promise<string>(resolve => { ready = () => resolve('https://fixture.example/#secret'); }), close: async () => {} };
  const bridge = new Bridge(store, { send: async (items: any[]) => { sent.push(items[0].text_item.text); } } as any, {} as any, defaults, () => {}, panel);
  const signal = new AbortController().signal;
  await (bridge as any).submit();
  const linking = (bridge as any).deliver(signal, 'link');
  await acceptDot(store, [raw('after-link')], members);
  await new Promise(r => setImmediate(r)); await (bridge as any).deliver(signal, 'text');
  assert.equal(sent[0], '普通回复');
  assert.match(sent[1] ?? '', /看画面/);
  ready(); await linking;
  assert.match(sent.at(-1)!, /打开操作页[\s\S]*https:\/\/fixture.example\/#secret/);
  assert.ok(!JSON.stringify(store.data).includes('secret'));
  assert.ok(store.data.outbound.every(j => j.phase === 'done'));
});

test('WeChat card choices stay in chat, never open a tunnel and never replay a click after a lost reply', async t => {
  const store = await setup(t), messages: string[] = [], calls: any[] = [], ordinary: string[] = [];
  const dot = { interact: async (request: any) => { calls.push(request); throw new Error('fetch failed'); },
    send: async (text: string) => { ordinary.push(text); return 'sent'; } };
  let links = 0;
  const bridge = new Bridge(store, { send: async ([item]: any[]) => messages.push(item.text_item.text) } as any,
    dot as any, defaults, () => {}, { link: async () => { links++; return 'url'; }, close: async () => {} });
  await acceptDot(store, [{ ...raw('choose'), message_metadata: { option_picker: { options: [{ label: '香港', value: 'internal' }, { label: '上海' }] } } }], members);
  const signal = new AbortController().signal;
  await (bridge as any).deliver(signal);
  assert.match(messages[0], /香港.*选1[\s\S]*上海.*选2/);
  assert.doesNotMatch(messages[0], /internal|http/); assert.equal(links, 0);
  await store.update(s => { s.inbound = ['2', '选2'].map((text, i) => ({ id: String(i), phase: 'pending', message: { item_list: [{ text_item: { text } }] } })); });
  await (bridge as any).submit(); await (bridge as any).submit(); await (bridge as any).submit();
  await (bridge as any).deliver(signal);
  assert.deepEqual(ordinary, ['2']); assert.equal(calls.length, 1);
  assert.equal(calls[0].label, '上海'); assert.equal(calls[0].messageId, 'choose');
  assert.match(messages.at(-1)!, /未确认|看画面/);
  assert.ok(store.data.inbound.every(j => j.phase === 'done'));
});

test('WeChat screen command sends a marked JPEG through the media queue and never a public link', async t => {
  const store = await setup(t), sent: any[] = [], requests: any[] = [];
  const dot = { interact: async (request: any) => { requests.push(request); return { image: 'anBlZw==', controls: [{ label: '姓名', kind: 'field', key: 'name' }] }; } };
  const bridge = new Bridge(store, { send: async ([item]: any) => sent.push(item) } as any, dot as any, defaults, () => {},
    { link: async () => { throw new Error('unexpected tunnel'); }, close: async () => {} });
  (bridge as any).weixinMedia.upload = async (file: any) => { assert.equal(file.mime, 'image/jpeg'); return { type: 2 }; };
  for (const text of ['看画面', '填1 小明']) {
    await store.update(s => { s.inbound.push({ id: text, phase: 'pending', message: { item_list: [{ text_item: { text } }] } }); });
    await (bridge as any).submit(); await (bridge as any).deliver(new AbortController().signal);
  }
  assert.deepEqual(sent.map(item => item.type), [1, 2, 1, 2]);
  assert.match(sent[0].text_item.text, /姓名/); assert.equal(requests[1].text, '小明');
  assert.equal(requests[1].key, 'name'); assert.ok(!JSON.stringify(store.data).includes('anBlZw=='));
});
