import type { ChatAction, ChatControl, ChatGrid, RemoteFrame } from '../remote/types';
import type { Config } from '../config';
import { decode, encode } from './screenshot';

let lastGrid: { grid: ChatGrid; tabId: number; pixels: ImageData } | undefined;
export function clearGrid() { lastGrid = undefined; }
// Only compare the cells involved. A blinking caret elsewhere is harmless.
export async function matchesGrid(frame: RemoteFrame, action: Extract<ChatAction, { kind: 'point' | 'drag' }>) {
  const saved = lastGrid;
  clearGrid();
  if (!saved || saved.grid.key !== action.key || saved.tabId !== frame.tabId) return false;
  const { grid, pixels } = saved;
  if (grid.width !== frame.width || grid.height !== frame.height) return false;
  const { ctx, canvas } = await decode(frame.image);
  if (pixels.width !== canvas.width || pixels.height !== canvas.height) return false;
  const w = canvas.width / grid.columns, h = canvas.height / grid.rows;
  return (action.kind === 'drag' ? [action.from, action.to] : [action.from]).every(point => {
    const x = Math.max(0, Math.round(point.x * canvas.width - w/2)), y = Math.max(0, Math.round(point.y * canvas.height - h/2));
    const region = ctx.getImageData(x, y, Math.min(Math.round(w), canvas.width-x), Math.min(Math.round(h), canvas.height-y));
    return region.data.every((byte, i) => pixels.data[((y + Math.floor(i/(4*region.width))) * pixels.width + x)*4 + i%(4*region.width)] === byte);
  });
}

export async function drawGrid(frame: RemoteFrame, config: Config['dot']['remote']) {
  const { width, height } = frame;
  const { ctx, canvas } = await decode(frame.image);
  const cell = Math.max(28, config.gridCellPx);
  const columns = Math.max(1, Math.min(26, Math.floor(config.gridMaxColumns), Math.ceil(canvas.width / cell)));
  const rows = Math.ceil(canvas.height / cell);
  const grid = { key: crypto.randomUUID(), width, height, columns, rows };
  lastGrid = { grid, tabId: frame.tabId, pixels: ctx.getImageData(0, 0, canvas.width, canvas.height) };
  // Keep labels outside the page, so even short buttons remain readable.
  const left = 44, top = 124;
  const output = new OffscreenCanvas(canvas.width, top + Math.round(canvas.height * (canvas.width - left) / canvas.width));
  const pen = output.getContext('2d')!;
  const w = (output.width - left) / columns, h = (output.height - top) / rows;
  pen.fillStyle = '#f1f6f3'; pen.fillRect(0, 0, output.width, output.height);
  pen.fillStyle = '#ffffff'; pen.fillRect(0, 0, output.width, top - 40);
  pen.fillStyle = '#102c23'; pen.font = 'bold 26px system-ui'; pen.textBaseline = 'middle';
  pen.fillText('在微信里回复坐标', 20, 28, output.width - 40);
  pen.fillStyle = '#50685f'; pen.font = '20px system-ui';
  pen.fillText('上方字母 + 左侧数字　　点击「点B3」　拖动「拖B3到D4」', 20, 61, output.width - 40);
  pen.drawImage(canvas, left, top, output.width - left, output.height - top);
  pen.font = 'bold 21px system-ui'; pen.textAlign = 'center'; pen.fillStyle = '#155e49';
  pen.strokeStyle = 'rgba(32,100,81,.23)'; pen.beginPath();
  for (let i = 0; i < columns; ++i) {
    const x = left + i*w;
    pen.fillText(String.fromCharCode(65 + i), x + w/2, top - 19);
    pen.moveTo(x, top); pen.lineTo(x, output.height);
  }
  for (let j = 0; j < rows; ++j) {
    const y = top + j*h;
    pen.fillText(String(j + 1), left/2, y + h/2);
    pen.moveTo(left, y); pen.lineTo(output.width, y);
  }
  pen.stroke();
  return { controls: [], image: await encode(output, .92), grid };
}

// Runs in the extension's isolated world, scoped to the bound dot conversation.
export function chatControls(request: ChatAction | { kind: 'locate'; key: string }, url: string, limit: number) {
  const local = globalThis as typeof globalThis & {
    wechatDotTargets?: WeakMap<Element, { key: string; label: string; parent: Element | null; context: string }>;
  };
  if (location.href !== url) return { error: '专用窗口已切换，请重新查看画面。' };
  const root = document.querySelector('dialog[open],[role="dialog"][aria-modal="true"]') ?? document.querySelector('main, [role="main"]') ?? document.body;
  const targets = local.wechatDotTargets ??= new WeakMap();
  const selector = '[data-message-id],[data-message-uuid],[data-turn-id]';
  const fieldSelector = 'textarea,input:not([type]),input[type=text],input[type=search],input[type=email]';
  const entries: { element: HTMLElement; control: ChatControl; parent: Element | null; rect: DOMRect }[] = [];
  for (const element of root.querySelectorAll<HTMLElement>('button,[role=button],[role=radio],[role=option],a[href],'+fieldSelector)) {
    if (element.matches(':disabled,[readonly]') || element.closest('[inert],[hidden],[aria-disabled=true],[aria-hidden=true],nav,aside,[autocomplete="one-time-code"],[data-testid="composer"],[role=toolbar]')) continue;
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    if (!rect.width || !rect.height || style.visibility !== 'visible' || Number(style.opacity) === 0) continue;
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (!element.contains(document.elementFromPoint(x, y))) continue;
    const field = element.matches(fieldSelector);
    if (field && element.id === 'prompt-textarea') continue;
    const label = (element.innerText || element.getAttribute('aria-label') || element.getAttribute('placeholder') || element.title || (field ? '输入框' : '')).replace(/\s+/g, ' ').trim();
    if (!label) continue;
    entries.push({ element, parent: element.closest(selector), rect, control: { key: '', label, kind: field ? 'field' : 'button' } });
  }
  if (request.kind === 'choice') {
    const exact = entries.filter(({ control, parent }) => control.kind === 'button' && control.label === request.label.replace(/\s+/g, ' ') &&
      parent && [parent.getAttribute('data-message-id'), parent.getAttribute('data-message-uuid'), parent.getAttribute('data-turn-id')].includes(request.messageId));
    if (exact.length !== 1) return { error: '找不到原卡片。发「看画面」查看现在可操作的按钮。' };
    exact[0].element.click();
    return { controls: [] };
  }
  const card = entries.filter(e => e.parent).at(-1)?.parent;
  const relevant = entries.filter(e => !e.parent || e.parent === card);
  const headings = [...root.querySelectorAll<HTMLElement>('h1,h2,h3,legend,[role="heading"]')];
  const heading = headings.filter(h => {
    const rect = h.getBoundingClientRect();
    const group = h.closest(selector);
    return (!group || group === card) && rect.width && rect.bottom > 0 && rect.top < innerHeight && !h.closest('nav,aside,[hidden],[aria-hidden=true]') && getComputedStyle(h).visibility === 'visible';
  }).at(-1);
  const title = heading?.innerText.replace(/\s+/g, ' ').trim();
  // A form can reuse the same DOM nodes for the next question.
  const context = JSON.stringify([title, card?.getAttribute('data-message-id'), card?.getAttribute('data-message-uuid'), card?.getAttribute('data-turn-id')]);
  for (const { element, control, parent } of relevant) {
    let target = targets.get(element);
    if (!target || target.context !== context || target.label !== control.label || target.parent !== parent) {
      target = { key: crypto.randomUUID(), label: control.label, parent, context };
      targets.set(element, target);
    }
    control.key = target.key;
  }
  if (request.kind === 'click' || request.kind === 'fill') {
    const item = relevant.find(({ control }) => control.key === request.key);
    if (!item || item.control.kind !== (request.kind === 'fill' ? 'field' : 'button')) return { error: '画面变了，请发「看画面」重新选择。' };
    const el = item.element;
    if (request.kind === 'click') el.click();
    else {
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, request.text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { controls: [] };
  }
  if (request.kind === 'next' || request.kind === 'previous') {
    let area = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    while (area && !(area.scrollHeight > area.clientHeight && /scroll|auto/.test(getComputedStyle(area).overflowY))) area = area.parentElement;
    const scroll = area ?? document.scrollingElement;
    if (scroll) scroll.scrollBy({ top: (request.kind === 'next' ? 1 : -1) * scroll.clientHeight * 0.85, behavior: 'instant' });
    return { controls: [] };
  }
  if (request.kind === 'locate') {
    const entry = relevant.find(({ control }) => control.key === request.key && control.kind === 'button');
    if (!entry) return { error: '页面已变化，请重新选择。' };
    const rect = entry.element.getBoundingClientRect();
    return { x: (rect.left + rect.width/2) / innerWidth, y: (rect.top + rect.height/2) / innerHeight };
  }
  // Visual order is easier to follow than the order nested components were added.
  relevant.sort((a, b) => {
    const first = a.rect, second = b.rect;
    return Math.abs(first.top - second.top) < 4 ? first.left - second.left : first.top - second.top;
  });
  const editing = document.activeElement?.matches(fieldSelector + ',[contenteditable=true]') ?? false;
  return { controls: relevant.slice(0, limit).map(e => e.control), title, editing };
}
