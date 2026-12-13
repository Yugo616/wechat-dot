import type { ChatControl } from '../remote/types';
import { replyCode } from '../remote/chat';
import { encode } from './screenshot';

// A WeChat image is static. Put the exact reply beside each action, away from the original page.
export async function replySheet(title: string | undefined, controls: ChatControl[], maxWidth: number) {
  const width = 720, inset = 40, line = 100;
  const height = 160 + controls.length * line + 82;
  const scale = Math.min(1, maxWidth / width);
  const canvas = new OffscreenCanvas(Math.round(width * scale), Math.round(height * scale));
  const ctx = canvas.getContext('2d')!;
  ctx.scale(scale, scale);
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, width, height);
  ctx.textBaseline = 'middle';
  function label(text: string, x: number, y: number, font: string, color: string, space: number) {
    ctx.fillStyle = color; ctx.font = font + ' system-ui';
    const chars = Array.from(text.slice(0, 128));
    if (ctx.measureText(text).width > space) {
      while (chars.length && ctx.measureText(chars.join('') + '…').width > space) chars.pop();
      text = chars.join('') + '…';
    }
    ctx.fillText(text, x, y);
  }
  label('在微信里发右侧的文字', inset, 48, 'bold 24px', '#187456', width - 2 * inset);
  label(title || '想做什么？', inset, 107, 'bold 40px', '#13251f', width - 2 * inset);
  for (const [i, control] of controls.entries()) {
    const y = 160 + i * line;
    ctx.fillStyle = '#e6ede9'; ctx.fillRect(inset, y, width - inset * 2, 2);
    const code = replyCode(control, i);
    ctx.font = 'bold 30px system-ui';
    const length = Math.ceil(ctx.measureText(code).width) + 46;
    const left = width - inset - length;
    label(control.label, inset, y + line/2, '30px', '#20342e', left - inset - 26);
    ctx.fillStyle = '#e3f5ed'; ctx.beginPath(); ctx.roundRect(left, y + 20, length, 60, 14); ctx.fill();
    label(code, left + 23, y + line/2, 'bold 30px', '#0b684d', length - 40);
  }
  ctx.fillStyle = '#f5f8f6'; ctx.fillRect(0, height - 82, width, 82);
  label('发「看原图」查看完整页面', inset, height - 41, '24px', '#50655e', width - 2 * inset);
  return encode(canvas, .92);
}
