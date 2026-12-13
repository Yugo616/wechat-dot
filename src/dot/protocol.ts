import type { DotAttachment, DotMessage } from '../types';

const hidden = (value: any) => value?.is_hidden || value?.hidden || value?.is_visually_hidden_from_conversation;
const plain = (value: unknown): string => ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : '';

function visiblePart(part: any): string {
  if (typeof part === 'string') return part;
  if (!part || hidden(part) || hidden(part.metadata)) return '';
  const type = part.type ?? part.content_type;
  if (type === 'text' || type === 'output_text' || type === 'markdown') return plain(part.text);
  if (type === 'table' && Array.isArray(part.rows)) {
    return [part.headers, ...part.rows].filter(Array.isArray).map(row => row.map(plain).join(' ｜ ')).join('\n');
  }
  return '';
}

function choiceMenu(picker: any) {
  const options = picker?.options ?? picker?.choices;
  if (!Array.isArray(options) || !options.length) return;
  const labels = options.filter(o => !hidden(o) && !o?.disabled).map(o => plain(o?.label ?? o?.title ?? o?.text ?? o).replace(/\s+/g, ' ').trim());
  if (!labels.length || !labels.every(Boolean) || new Set(labels).size !== labels.length) return;
  const title = (plain(picker.question) || plain(picker.title)).replace(/\s+/g, ' ').trim();
  return { options: labels, ...(title ? { title } : {}) };
}

export function messageBaseline(items: any[], members: Set<string>): { cursor: string; pending: string[] } {
  return { cursor: items.at(-1)?.id ?? '', pending: items.filter(raw => normalizeDotMessage(raw, members)?.complete === false).map(raw => raw.id) };
}

export function normalizeDotMessage(raw: any, dotMembers: Set<string>): DotMessage | null {
  if (!raw?.id || raw.deleted_at || raw.deletedAt || hidden(raw)) return null;
  const projected = Array.isArray(raw.raw_messages);
  if (!projected && !dotMembers.has(raw.account_user_id)) return null;
  const visible = projected ? raw.raw_messages.filter((m: any) =>
    m.author?.role === 'assistant' && m.channel !== 'analysis' && !hidden(m) && !hidden(m.content) &&
    !m.metadata?.is_hidden && !m.metadata?.hidden && !m.metadata?.is_visually_hidden_from_conversation &&
    (!m.recipient || m.recipient === 'all')
  ) : [];
  const contents = projected ? visible.map((m: any) => m.content) : [raw.content];
  const parts: string[] = contents.filter((c: any) => !hidden(c)).flatMap((c: any) =>
    Array.isArray(c?.parts) ? c.parts.map(visiblePart).filter(Boolean) : [plain(c?.text)]).filter(Boolean);
  const files = projected ? raw.attachments : hidden(raw.content) ? [] : raw.content?.attachments;
  const source = Array.isArray(files) ? files.filter((a: any) => a && !hidden(a) && !hidden(a.metadata)) : [];
  const attachments: DotAttachment[] = (source ?? []).flatMap((a: any): DotAttachment[] => {
    if (a.type === 'file' || (['audio', 'video', 'media'].includes(a.type) && (a.file_id || a.file?.id) && !a.image_url)) return [{ id: a.file_id ?? a.file?.id ?? a.attachment_id,
      name: a.file?.name ?? a.name ?? '附件', mime: a.file?.mime_type ?? a.mime_type ?? 'application/octet-stream' }];
    if (a.type === 'media' && a.image_url) return [{ id: a.attachment_id ?? a.image_url,
      name: a.name ?? '图片', mime: a.mime_type ?? 'application/octet-stream', url: a.image_url }];
    return [];
  }).filter((a: DotAttachment) => !!a.id);
  const metadata = [raw.message_metadata ?? raw.messageMetadata, ...visible.map((m: any) => m.metadata)].filter((m: any) => m && !hidden(m));
  const browser = metadata.some((m: any) => m.browser_activity || m.cloud_browser_handoff);
  const pickers = [...metadata.flatMap((m: any) => [m.option_picker, m.elicitation]), ...contents.filter((c: any) => !hidden(c)).map((c: any) => c?.elicitation)].filter(p => p && !hidden(p));
  const card = pickers.length || source?.some((a: any) => a.type === 'widget');
  const interactive: DotMessage['interactive'] = browser ? { kind: 'browser' } : card ? { kind: 'card', ...pickers.map(choiceMenu).find(Boolean) } : undefined;
  let text = parts.join('\n\n').trim();
  const urls = new Set<string>();
  for (const m of metadata) for (const cite of Array.isArray(m.citations) ? m.citations : []) {
    const url = cite?.url ?? cite?.metadata?.url;
    if (hidden(cite) || hidden(cite?.metadata) || typeof url !== 'string' || !/^https?:\/\/\S+$/i.test(url) || text.includes(url) || urls.has(url)) continue;
    urls.add(url);
    text += (text ? '\n' : '') + (plain(cite.title ?? cite.metadata?.title) || '来源') + ' ' + url;
  }
  const unfinished = ['in_progress', 'pending', 'generating'].includes(raw.generation?.status) || source?.some((a: any) => a.generating);
  return { id: raw.id, text, createdAt: raw.created_at ?? '', complete: !unfinished, attachments, ...(interactive ? { interactive } : {}) };
}

export async function collectNewMessages(cursor: string, pageSize: number, getPage: (after: string, limit: number, before?: string) => Promise<any>): Promise<any[]> {
  const result: any[] = [];
  const visited = new Set<string>();
  if (!cursor) {
    let before: string | undefined;
    do {
      const page = await getPage('', pageSize, before);
      if (!Array.isArray(page.items)) throw new Error('dot 消息格式已变化，请检查更新。');
      result.unshift(...page.items);
      before = page.prev_cursor ?? undefined;
      if (!before || visited.has(before)) break;
      visited.add(before);
    } while (before);
    return [...new Map(result.map(item => [item.id, item])).values()];
  }
  while (!visited.has(cursor)) {
    visited.add(cursor);
    const page = await getPage(cursor, pageSize);
    if (!Array.isArray(page.items)) throw new Error('dot 消息格式已变化，请检查更新。');
    result.push(...page.items);
    const next = page.next_cursor ?? (page.items.length >= pageSize ? page.items.at(-1)?.id : null);
    if (!next || page.items.length === 0) break;
    cursor = next;
  }
  return [...new Map(result.map(item => [item.id, item])).values()];
}
