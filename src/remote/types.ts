type Point = { x: number; y: number };
export type ChatGrid = { key: string; columns: number; rows: number; width: number; height: number };
export type ChatAction =
  | { kind: 'screen' | 'next' | 'previous' | 'grid' | 'original' }
  | { kind: 'point'; key: string; from: Point }
  | { kind: 'drag'; key: string; from: Point; to: Point }
  | { kind: 'choice'; messageId: string; label: string }
  | { kind: 'click' | 'fill'; key: string; text?: string };
export type ChatControl = { key: string; label: string; kind: 'button' | 'field' };
export type ChatResult = { controls: ChatControl[]; title?: string; image?: string; grid?: ChatGrid };

export type RemoteInput = (
  | { kind: 'control'; key: string }
  | { kind: 'click'; x: number; y: number }
  | { kind: 'drag'; x: number; y: number; toX: number; toY: number }
  | { kind: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: 'text'; text: string }
  | { kind: 'key'; key: string }
  | { kind: 'select-tab'; tabId: number }
  | { kind: 'back' }
  | { kind: 'dialog'; accept: boolean; text?: string }
) & { tabId?: number };

export interface RemoteFrame {
  task?: { title?: string; controls: ChatControl[]; editing?: boolean };
  image: string;
  width: number; height: number;
  tabId: number;
  tabs: Array<{ id: number; title: string }>;
  fileChooser?: { multiple: boolean };
  dialog?: { type: string; message: string; defaultPrompt?: string };
}
