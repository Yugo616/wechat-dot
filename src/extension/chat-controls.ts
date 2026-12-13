import type { ChatAction, ChatControl, ChatGrid, RemoteFrame } from '../remote/types';
import type { Config } from '../config';

import { decode, encode } from './screenshot';

let lastGrid: { grid: ChatGrid; tabId: number; pixels: ImageData } | undefined;
export function clearGrid() { lastGrid = undefined; }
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

// Only the two cells involved in a drag must stay still. A blinking caret elsewhere is harmless.
export async function drawGrid(frame: RemoteFrame, config: Config['dot']['remote']) {
  const { width, height } = frame;
  const { ctx, canvas } = await decode(frame.image);
  const cell = Math.max(28, config.gridCellPx);
  const columns = Math.max(1, Math.min(26, Math.floor(config.gridMaxColumns), Math.ceil(canvas.width / cell)));
  const rows = Math.ceil(canvas.height / cell);
  const grid = { key: crypto.randomUUID(), width, height, columns, rows };
  lastGrid = { grid, tabId: frame.tabId, pixels: ctx.getImageData(0, 0, canvas.width, canvas.height) };
  const w = canvas.width / columns, h = canvas.height / rows;
  ctx.font = 'bold 13px sans-serif';
  for (let i = 0; i < columns; ++i) for (let j = 0; j < rows; ++j) {
    const x = i * w, y = j * h;
    ctx.strokeStyle = 'rgba(11,100,81,.5)'; ctx.strokeRect(x, y, w, h);
    ctx.fillStyle = 'rgba(6,74,59,.86)'; ctx.fillRect(x, y, 28, 16);
    ctx.fillStyle = 'white'; ctx.fillText(String.fromCharCode(65 + i) + (j + 1), x + 2, y + 13);
    ctx.fillStyle = '#11805f'; ctx.fillRect(x+w/2-1, y+h/2-1, 3, 3);
  }
  return { controls: [], image: await encode(canvas, .88), grid };
}

// Runs in the extension's isolated world, scoped to the bound dot conversation.
export function chatControls(request: ChatAction | { kind: 'clear' }, url: string, limit: number) {
  const local = globalThis as typeof globalThis & {
    wechatDotOverlay?: HTMLElement;
    wechatDotTargets?: WeakMap<Element, { key: string; label: string; parent: Element | null }>;
  };
  local.wechatDotOverlay?.remove();
  if (request.kind === 'clear') return;
  if (location.href !== url) return { error: '专用窗口已切换，请重新查看画面。' };
  const root = document.querySelector('main, [role="main"]') ?? document.body;
  const targets = local.wechatDotTargets ??= new WeakMap();
  const selector = '[data-message-id],[data-message-uuid],[data-turn-id]';
  const fieldSelector = 'textarea,input:not([type]),input[type=text],input[type=search],input[type=email]';
  const entries: { element: HTMLElement; control: ChatControl; parent: Element | null }[] = [];
  for (const element of root.querySelectorAll<HTMLElement>('button,[role=button],[role=radio],[role=option],a[href],'+fieldSelector)) {
    if (element.matches(':disabled,[readonly]') || element.closest('[inert],[hidden],[aria-disabled=true],[aria-hidden=true],nav,aside,[autocomplete="one-time-code"]')) continue;
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    if (!rect.width || !rect.height || style.visibility !== 'visible' || Number(style.opacity) === 0) continue;
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (!element.contains(document.elementFromPoint(x, y))) continue;
    const field = element.matches(fieldSelector);
    if (field && (element.id === 'prompt-textarea' || element.closest('[data-testid="composer"]'))) continue;
    const label = (element.innerText || element.getAttribute('aria-label') || element.getAttribute('placeholder') || element.title || (field ? '输入框' : '')).replace(/\s+/g, ' ').trim();
    if (!label) continue;
    const parent = element.closest(selector);
    let target = targets.get(element);
    if (!target || target.label !== label || target.parent !== parent) {
      target = { key: crypto.randomUUID(), label, parent };
      targets.set(element, target);
    }
    entries.push({ element, parent, control: { key: target.key, label, kind: field ? 'field' : 'button' } });
  }
  if (request.kind === 'choice') {
    const exact = entries.filter(({ control, parent }) => control.kind === 'button' && control.label === request.label.replace(/\s+/g, ' ') &&
      parent && [parent.getAttribute('data-message-id'), parent.getAttribute('data-message-uuid'), parent.getAttribute('data-turn-id')].includes(request.messageId));
    if (exact.length !== 1) return { error: '找不到原卡片。发「看画面」查看现在可操作的按钮。' };
    exact[0].element.click();
    return { controls: [] };
  }
  if (request.kind === 'click' || request.kind === 'fill') {
    const item = entries.find(({ control }) => control.key === request.key);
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
  const overlay = local.wechatDotOverlay = document.createElement('div');
  overlay.setAttribute('aria-hidden', 'true');
  Object.assign(overlay.style, { position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '2147483647' });
  const controls = entries.slice(0, limit).map(({ element, control }, index) => {
    const rect = element.getBoundingClientRect(), badge = document.createElement('span');
    badge.textContent = String(index + 1);
    Object.assign(badge.style, { position: 'absolute', left: Math.max(0, rect.left - 12) + 'px', top: Math.max(0, rect.top - 12) + 'px',
      color: 'white', background: '#14654f', border: '2px solid white', borderRadius: '14px', font: 'bold 17px/24px system-ui',
      minWidth: '24px', padding: '0 4px', textAlign: 'center', boxSizing: 'content-box' });
    overlay.append(badge);
    return control;
  });
  document.body.append(overlay);
  return { controls };
}
