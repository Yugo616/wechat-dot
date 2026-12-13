import type { AppStatus, BacklogSelection, BacklogSnapshot } from '../types';
import { connectionSummary, problemText } from '../status';
import { BacklogView } from './backlog';
declare global { interface Window { wechatDot: { status(): Promise<AppStatus>; backlog(): Promise<BacklogSnapshot>; manageBacklog(action: 'restore' | 'clear', selection: BacklogSelection): Promise<{ changed: number; snapshot: BacklogSnapshot }>; action(name: string, value?: string): Promise<void>; resize(height: number): void; onStatus(callback: (s: AppStatus) => void): void } } }
const el = (id: string) => document.getElementById(id)!;
const backlog = new BacklogView();
let current: AppStatus | undefined;
const busy = new Set<string>();
function render(s: AppStatus) {
  current = s;
  const labels = { idle: '未绑定', waiting: '处理中', ready: '已绑定', error: '需要处理' };
  for (const name of ['weixin', 'dot'] as const) {
    el(`${name}-badge`).textContent = labels[s[name]]; el(`${name}-badge`).dataset.status = s[name];
    el(`${name}-detail`).textContent = s[name === 'dot' ? 'dotDetail' : 'weixinDetail'];
    const step = el(`${name}-badge`).closest('.account-row')!.querySelector('.step')!;
    step.textContent = s[name] === 'ready' ? '✓' : name === 'weixin' ? '1' : '2';
    step.classList.toggle('ready', s[name] === 'ready');
  }
  el('version').textContent = `v${s.version}`;
  const summary = connectionSummary(s);
  el('detail').textContent = summary.detail;
  el('detail').hidden = !summary.detail;
  for (const name of ['weixin', 'dot']) {
    const detail = el(`${name}-detail`);
    detail.hidden = detail.textContent === summary.detail || (name === 'weixin' && (s.weixin === 'idle' || s.weixin === 'ready')) || (name === 'dot' && s.dot === 'idle');
  }
  el('detail').classList.toggle('problem', summary.attention);
  el('backlog-area').hidden = !s.skippedMessages;
  el('backlog-note').textContent = s.skippedMessages ? `${s.skippedMessages} 条消息已暂存` : '';
  el('remote-area').hidden = !s.remoteActive && !s.remoteDetail;
  el('remote-detail').textContent = s.remoteActive ? '正在手机上操作 dot，结束后继续发送微信问题。' : s.remoteDetail ?? '';
  el('remote-end').hidden = !s.remoteActive;
  backlog.update(s);
  const recovery = el('recovery-button');
  recovery.hidden = !summary.action;
  recovery.textContent = summary.action?.label ?? '';
  recovery.dataset.action = summary.action?.name ?? '';
  const dotAction = ['recover-dot', 'show-dot', 'download-browser'].includes(summary.action?.name ?? '');
  el('weixin-button').hidden = summary.action?.name === 'recover-weixin';
  el('dot-button').hidden = dotAction || Boolean(s.finishLogin);
  el('weixin-button').textContent = s.weixin === 'waiting' ? '取消扫码' : s.weixin === 'idle' ? '微信扫码' : '重新扫码';
  el('weixin-button').dataset.action = s.weixin === 'waiting' ? 'pause' : 'weixin';
  el('weixin-button').classList.toggle('next', s.weixin === 'idle');
  el('dot-button').classList.toggle('next', s.dot === 'idle' && s.weixin === 'ready');
  el('dot-button').textContent = s.extension ? '连接 Chrome' : s.dot === 'ready' ? '重新登录' : '登录 ChatGPT';
  const qr = el('qr') as HTMLImageElement; if (s.qr) { if (qr.getAttribute('src') !== s.qr) qr.src = s.qr; } else qr.removeAttribute('src');
  if (!s.verifyRequired) (el('verify-code') as HTMLInputElement).value = '';
  el('qr-area').hidden = !s.qr; el('verify-area').hidden = !s.verifyRequired;
  const active = s.running || s.connecting;
  el('toggle').hidden = !active && ['recover-weixin', 'recover-dot', 'download-browser'].includes(summary.action?.name ?? '');
  el('toggle').dataset.action = active ? 'pause' : 'start';
  el('toggle').textContent = active ? '暂停转发' : '开始转发';
  el('running').textContent = summary.title;
  el('status-dot').classList.toggle('active', s.running && !summary.retrying);
  el('status-dot').classList.toggle('problem', summary.attention);
  el('review').hidden = !s.needsReview;
  el('finish-login').hidden = !s.finishLogin;
  el('extension-area').hidden = !s.extension;
  el('dot-actions').hidden = dotAction || s.dot === 'idle' || Boolean(s.finishLogin);
  el('recheck').hidden = s.dot === 'ready';
  const update = s.update ?? { phase: 'idle' };
  const updating = ['checking', 'downloading', 'installing'].includes(update.phase);
  const updateButton = el('update-button') as HTMLButtonElement;
  updateButton.textContent = update.phase === 'checking' ? '正在检查…' : update.phase === 'downloading' ? `下载中 ${update.percent ?? 0}%` : update.phase === 'ready' ? '重启更新' : update.phase === 'installing' ? '正在安装…' : '检查更新';
  updateButton.dataset.action = update.phase === 'ready' ? 'install-update' : 'check-update';
  el('update-area').hidden = update.phase === 'idle' || update.phase === 'checking';
  if (update.phase === 'error') updateButton.textContent = '重试更新';
  el('update-detail').textContent = update.message ? problemText(update.message, update.phase === 'ready' ? '安装未完成，可再次点击「重启更新」或打开下载页面。' : '暂时无法完成更新，可点击「重试更新」或打开下载页面。') : update.phase === 'current' ? '已是最新版本' : update.phase === 'downloading' ? `正在下载 v${update.version}` : update.phase === 'ready' ? `v${update.version} 已下载，重启后生效` : update.phase === 'installing' ? '正在保存连接并安装更新…' : '';
  el('download').hidden = !update.message;
  for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-action]')) {
    button.disabled = busy.has(button.dataset.action!);
  }
  (el('dot-button') as HTMLButtonElement).disabled ||= s.weixin === 'waiting';
  (el('weixin-button') as HTMLButtonElement).disabled ||= s.dot === 'waiting' && s.weixin !== 'waiting';
  (el('toggle') as HTMLButtonElement).disabled ||= !active && (s.weixin !== 'ready' || s.dot !== 'ready');
  updateButton.disabled ||= updating;
  el('exit-button').textContent = s.exitAction === 'minimize' ? '最小化' : '退出';
  const dialog = el('exit-dialog') as HTMLDialogElement;
  if (s.exitPrompt && !dialog.open) { (el('remember-exit') as HTMLInputElement).checked = false; dialog.showModal(); }
  else if (!s.exitPrompt && dialog.open) dialog.close();
}
document.addEventListener('click', async e => {
  const button = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
  if (!button) return;
  const name = button.dataset.action!;
  if (button.disabled || busy.has(name)) return;
  busy.add(name); if (current) render(current);
  const value = name.startsWith('exit-') ? ((el('remember-exit') as HTMLInputElement).checked ? 'remember' : '') : name === 'verify' ? (el('verify-code') as HTMLInputElement).value : undefined;
  try { await window.wechatDot.action(name, value); }
  finally { busy.delete(name); render(await window.wechatDot.status()); }
});
el('verify-code').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) el('verify-area').querySelector('button')!.click();
});
el('exit-dialog').addEventListener('cancel', () => { void window.wechatDot.action('cancel-exit'); });
new ResizeObserver(() => window.wechatDot.resize(document.querySelector('main')!.getBoundingClientRect().height)).observe(document.querySelector('main')!);
window.wechatDot.onStatus(render);
void window.wechatDot.status().then(render);
setInterval(() => { if (current && Object.keys(current.retries ?? {}).length) render(current); }, 1000);
