import type { ChatAction, ChatControl, ChatGrid } from './types';
import type { DotMessage } from '../types';

export const seeScreen = '回复「看画面」查看可选操作。';

export const replyCode = (control: ChatControl, index: number) => control.kind === 'field' ? '填' + (index + 1) + ' 内容' : '点' + (index + 1);

export function cardText(interaction: NonNullable<DotMessage['interactive']>, limit: number): string {
  const lines = interaction.options?.map((label, index) => label.replace(/\s+/g, ' ') + '　回复「选' + (index + 1) + '」');
  if (lines?.length) {
    const text = [interaction.title || '选一个回复即可', ...lines].join('\n');
    if (text.length <= limit) return text;
  }
  return (interaction.kind === 'browser' ? 'dot 需要你操作浏览器。' : 'dot 有一张互动卡片。') + '\n' + seeScreen;
}

export function screenText(controls: ChatControl[], limit: number, grid?: ChatGrid, title?: string): string {
  if (grid) return '先看上方字母，再看左侧数字。回复「点B3」点击格子中心，或「拖B3到D4」拖动。';
  if (!controls.length) return '回复「打开操作页」直接点选，或发「看网格」按坐标操作。';
  const lines = controls.map((c, i) => c.label + '　回复「' + replyCode(c, i) + '」');
  const text = [title, ...lines, '回复「看原图」查看完整页面。'].filter(Boolean).join('\n');
  return text.length <= limit ? text : '按图中提示回复，或发「看原图」查看完整页面。';
}

// Only the last delivered card and last delivered screenshot are actionable.
// Never persist browser handles or infer an action from normal chat or a bare number.
export class ChatMenu {
  private options?: { messageId: string; labels: string[]; at: number };
  private screen?: { controls: ChatControl[]; at: number; grid?: ChatGrid };
  private pending?: { id: string; controls: ChatControl[]; grid?: ChatGrid; at: number };
  constructor(private lifetime: number) {}
  reset() { this.options = this.screen = this.pending = undefined; }
  stage(id: string, controls: ChatControl[], grid?: ChatGrid) {
    this.screen = undefined;
    this.pending = { id, controls, at: Date.now(), grid };
  }
  delivered(id: string, options?: string[]) {
    if (id.startsWith('interaction:')) {
      this.options = options && { messageId: id.slice('interaction:'.length), labels: options, at: Date.now() };
    }
    if (this.pending?.id === id) { this.screen = this.pending; this.pending = undefined; }
  }
  parse(text: string): ChatAction | string | undefined {
    if (text === '看画面') return { kind: 'screen' };
    if (text === '看原图') return { kind: 'original' };
    if (text === '看网格') return { kind: 'grid' };
    const point = /^点\s*([A-Z]\d+)$/i.exec(text) ?? /^拖\s*([A-Z]\d+)\s*到\s*([A-Z]\d+)$/i.exec(text);
    if (point) {
      const grid = this.screen?.grid;
      if (!grid || Date.now() - this.screen!.at >= this.lifetime) return '请发「看网格」获取最新画面。';
      const center = (cell: string) => {
        const column = cell.toUpperCase().charCodeAt(0) - 65, row = Number(cell.slice(1)) - 1;
        if (column < grid.columns && row >= 0 && row < grid.rows) return { x: (column + .5) / grid.columns, y: (row + .5) / grid.rows };
      };
      const from = center(point[1]), to = point[2] && center(point[2]);
      if (!from || (point[2] && !to)) return '格子超出画面，请按图上的编号重试。';
      this.screen = undefined;
      return to ? { kind: 'drag', key: grid.key, from, to } : { kind: 'point', key: grid.key, from };
    }
    if (text === '上一屏' || text === '下一屏') return { kind: text === '上一屏' ? 'previous' : 'next' };
    const match = /^(选|点|填)\s*(\d+)(?:\s+([\s\S]+))?$/.exec(text);
    if (!match || (match[1] !== '填' && match[3])) return;
    const index = Number(match[2]) - 1;
    if (match[1] === '选') {
      const card = this.options;
      if (!card || Date.now() - card.at >= this.lifetime || !card.labels[index]) return '选项已变化或编号不对。' + seeScreen;
      this.options = undefined;
      return { kind: 'choice', label: card.labels[index], messageId: card.messageId };
    }
    const control = this.screen?.controls[index];
    if (!control || !this.screen || Date.now() - this.screen.at >= this.lifetime) return '请发「看画面」获取最新编号。';
    if (control.kind === 'field' && (match[1] !== '填' || !match[3])) return '回复「填' + match[2] + ' 内容」填写这个输入框。';
    if (control.kind === 'button' && match[1] !== '点') return '回复「点' + match[2] + '」点击这个按钮。';
    this.screen = undefined;
    return control.kind === 'field' ? { kind: 'fill', key: control.key, text: match[3] } : { kind: 'click', key: control.key };
  }
}
