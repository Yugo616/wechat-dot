export type RemoteInput = (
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
  image: string;
  width: number; height: number;
  tabId: number;
  tabs: Array<{ id: number; title: string }>;
  fileChooser?: { multiple: boolean };
  dialog?: { type: string; message: string; defaultPrompt?: string };
}
