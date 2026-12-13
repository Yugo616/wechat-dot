import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import defaults from '../config/defaults.json';
import { StateStore } from '../src/state';
import { Bridge } from '../src/bridge';
import { acceptDot, acceptWeixin } from '../src/queue';

async function until(predicate: () => boolean) {
  const end = Date.now() + 1500;
  while (!predicate()) { if (Date.now() > end) assert.fail('Worker waited for the polling interval'); await delay(5); }
}
const question = (id: string) => ({ message_id: id, message_type: 1, from_user_id: 'owner', context_token: id,
  item_list: [{ text_item: { text: id } }] });
const reply = (id: string, status = 'completed') => ({ id, account_user_id: 'dot', content: { text: id }, generation: { status } });
async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'wd-worker-'));
  const store = new StateStore(dir);
  await store.update(s => {
    s.weixin = { botId: 'bot', userId: 'owner', token: '', baseUrl: '' }; s.weixinPrimed = true; s.dotCursor = 'base'; s.contextToken = 'initial';
  });
  const config = structuredClone(defaults);
  config.dot.pollIntervalMs = config.weixin.retryDelayMs = 30000;
  config.dot.activePollIntervalMs = 30;
  const questions: string[] = [], answers: string[] = [], replies: any[] = [];
  const wx: any = { updates: async () => ({}), send: async ([item]: any) => { answers.push(item.text_item?.text ?? 'file'); } };
  const dot: any = Object.assign(new EventEmitter(), {
    members: new Set(['dot']), profile: { name: 'dot' }, messages: async () => replies.splice(0),
    send: async (text: string, _: any, __: any, before: () => Promise<void>) => {
      await before(); questions.push(text); replies.push(reply(text + '!')); return 'post-' + text;
    }
  });
  const remote = { link: async () => 'link', close: async () => {} };
  const bridge = new Bridge(store, wx, dot, config, () => {}, remote);
  t.after(async () => { await bridge.pause(); await rm(dir, { recursive: true, force: true }); });
  return { store, config, wx, dot, bridge, questions, answers, replies, remote };
}

test('two long-poll batches drain in order and replies wake immediately even with a long idle interval', async t => {
  const { wx, bridge, questions, answers, store } = await setup(t);
  let polls = 0;
  wx.updates = async () => { await delay(15); return ++polls < 3 ? { msgs: [question('q' + polls)] } : {}; };
  await bridge.start();
  await until(() => answers.length === 2 && store.data.outbound.every(j => j.phase === 'done'));
  assert.deepEqual(questions, ['q1', 'q2']); assert.deepEqual(answers, ['q1!', 'q2!']);
  assert.equal(polls, 3, 'an instant empty poll must back off');
});

test('a remote lease release and a pushed update wake sleeping workers, listeners are removed on pause', async t => {
  const { bridge, store, dot, questions, answers, replies } = await setup(t);
  await acceptWeixin(store, [question('hello')]); dot.remoteActive = true;
  await bridge.start(); await delay(40); assert.deepEqual(questions, []);
  replies.push(reply('first')); dot.emit('update');
  await until(() => answers.length === 1);
  dot.remoteActive = false; dot.emit('remote-active', false);
  await until(() => questions.length === 1);
  await bridge.pause();
  assert.equal(dot.listenerCount('remote-active') + dot.listenerCount('update'), 0);
});

test('a quoted message reaches dot as context, never as a local command or private transport fields', async t => {
  const { bridge, store, questions } = await setup(t);
  const msg = question('打开操作页');
  Object.assign(msg.item_list[0], { ref_msg: { svr_id: 'private-id', message_item: { text_item: { text: '前面的问题' } } } });
  await acceptWeixin(store, [msg]); await (bridge as any).submit();
  assert.deepEqual(questions, ['引用「前面的问题」\n打开操作页']);
});

test('unchanged streaming and duplicate messages reuse the persisted snapshot', async t => {
  const { store, dot } = await setup(t);
  for (const status of ['in_progress', 'completed']) {
    const messages = [reply('r1', status)];
    await acceptDot(store, messages, dot.members);
    const snapshot = store.data;
    await acceptDot(store, messages, dot.members);
    assert.equal(store.data === snapshot, true);
  }
});

test('a short history limit preserves old receipts, held content, unconfirmed drafts and the last context', async t => {
  const { store, dot } = await setup(t);
  const limited = new StateStore(store.directory, 1); await limited.load();
  await acceptWeixin(limited, ['first', 'held', 'draft', 'last'].map(question));
  await acceptDot(limited, [reply('r1'), reply('r2')], dot.members);
  await limited.update(s => {
    for (const job of s.inbound) job.phase = 'done';
    s.inbound[1].expired = true;
    s.inbound[2].composing = true;
    for (const job of s.outbound) job.phase = 'done';
  });
  await store.load();
  assert.equal(store.data.inbound[0].message.item_list, undefined);
  assert.equal(store.data.outbound[0].message.text, '');
  assert.deepEqual(store.data.inbound.slice(1).map(j => j.message.item_list?.[0].text_item?.text), ['held', 'draft', 'last']);
  await acceptWeixin(store, [question('first')]);
  await acceptDot(store, [reply('r1')], dot.members);
  assert.equal(store.data.contextToken, 'last');
  assert.equal(store.data.inbound.length, 4);
  assert.equal(store.data.outbound.length, 2);
});

test('slow links cannot block unrelated attachments, including the last part after a text', async t => {
  const { store, bridge, dot, answers, remote } = await setup(t);
  let release!: (url: string) => void;
  remote.link = () => new Promise(resolve => { release = resolve; });
  t.after(() => release?.('url'));
  dot.download = async () => ({ path: 'unused', name: 'file', mime: 'text/plain' });
  (bridge as any).weixinMedia.upload = async () => ({ type: 4 });
  await store.update(s => {
    const base = { complete: true, text: '', createdAt: '', attachments: [] };
    s.outbound.push({ id: 'operation-page:link', part: 0, phase: 'pending', message: { ...base, id: 'link', interactive: { kind: 'card' } } },
      { id: 'file', part: 0, phase: 'pending', message: { ...base, id: 'file', text: 'read', attachments: [{ id: 'file', name: 'file', mime: 'text/plain' }] } });
  });
  await bridge.start();
  try { await until(() => answers.length >= 2); assert.deepEqual(answers, ['read', 'file']); }
  finally { release?.('url'); }
  await until(() => answers.length === 3 && store.data.outbound.every(j => j.phase === 'done'));
});
