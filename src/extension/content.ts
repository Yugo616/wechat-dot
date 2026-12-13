import { clearGrid, drawGrid, matchesGrid } from './chat-controls';
import { replySheet } from './chat-image';

window.addEventListener('message', event => {
  if (event.source !== window || event.origin !== location.origin || event.data?.source !== 'wechat-dot-network') return;
  void chrome.runtime.sendMessage({ type: 'network', method: event.data.method, params: event.data.params }).catch(() => {});
});

// Only the dedicated extension can request a drawing. No page DOM is added.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab || !['sheet', 'grid', 'match-grid'].includes(message.kind)) return;
  void (async () => {
    if (message.url !== location.href) throw new Error('页面已切换。');
    if (message.kind === 'match-grid') return { matches: await matchesGrid(message.frame, message.request) };
    if (message.kind === 'grid') return drawGrid(message.frame, message.config);
    clearGrid();
    return { image: await replySheet(message.title, message.controls, message.maxWidth) };
  })().then(respond, error => respond({ error: error.message }));
  return true;
});
