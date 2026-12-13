export interface WeixinAccount { token: string; botId: string; userId: string; baseUrl: string }
export interface DotProfile { id: string; name: string; roomId: string; accountId: string; userId: string; url: string }
export interface LocalFile { path: string; name: string; mime: string }
export interface DotAttachment { id: string; name: string; mime: string; url?: string; snapshot?: boolean }
export interface DotMessage { id: string; text: string; createdAt: string; complete: boolean; attachments: DotAttachment[]; interactive?: { kind: 'card' | 'browser'; title?: string; options?: string[] } }
export interface WeixinItem {
  type?: number;
  text_item?: { text?: string };
  image_item?: { media?: CdnMedia; aeskey?: string; mid_size?: number };
  file_item?: { media?: CdnMedia; file_name?: string; len?: string };
  voice_item?: { media?: CdnMedia; text?: string; sample_rate?: number; encode_type?: number };
  ref_msg?: { title?: string; svr_id?: string; message_item?: WeixinItem };
}
export interface CdnMedia { encrypt_query_param?: string; aes_key?: string; full_url?: string; encrypt_type?: number }
export interface WeixinMessage {
  message_id?: string; from_user_id?: string; to_user_id?: string;
  message_type?: number; message_state?: number; create_time_ms?: number;
  item_list?: WeixinItem[]; context_token?: string;
}
export interface InboundJob { id: string; message: WeixinMessage; phase: 'pending' | 'sending' | 'done'; queuedAt?: number; expired?: boolean; dismissed?: boolean; restoredAt?: number; resumePhase?: 'pending' | 'sending'; composing?: boolean; lastError?: string; requestId?: string; text?: string; dotMessageId?: string; beforeCursor?: string; prepared?: { text: string; files: LocalFile[] } }
export interface OutboundJob { id: string; message: DotMessage; part: number; phase: 'pending' | 'sending' | 'done'; queuedAt?: number; expired?: boolean; dismissed?: boolean; restoredAt?: number; media?: Record<number, { file: LocalFile; item?: WeixinItem }>; contentErrors?: Record<number, string> }
export interface BacklogItem { key: string; direction: 'inbound' | 'outbound'; text: string; timestamp?: number; partial: boolean }
export interface BacklogSnapshot { connection: string; items: BacklogItem[] }
export interface BacklogSelection { connection: string; keys: string[] }
export interface BridgeState {
  version: 1; weixin?: WeixinAccount; dot?: DotProfile;
  weixinCursor: string; weixinPrimed?: boolean; dotCursor?: string; dotPending?: string[]; dotPendingSince?: Record<string, number>; contextToken?: string; weixinSendError?: string;
  inbound: InboundJob[]; outbound: OutboundJob[]; enabled: boolean;
  exitAction?: 'minimize' | 'quit';
  savedConnections?: Record<string, ConnectionProgress & { dot?: DotProfile }>;
}
export type ConnectionProgress = Pick<BridgeState, 'weixinCursor' | 'weixinPrimed' | 'dotCursor' | 'dotPending' | 'dotPendingSince' | 'contextToken' | 'weixinSendError' | 'inbound' | 'outbound'>;
export type BridgeTask = 'weixinReceive' | 'dotReceive' | 'dotSend' | 'textSend' | 'mediaSend' | 'linkSend';
export interface RetryStatus { attempt: number; nextRetryAt?: number }
export type ConnectionStatus = 'idle' | 'waiting' | 'ready' | 'error';
export interface AppStatus {
  weixin: ConnectionStatus; dot: ConnectionStatus; running: boolean;
  connecting?: boolean;
  weixinDetail: string; dotDetail: string; detail: string;
  dotName?: string; qr?: string; verifyRequired?: boolean;
  version: string; updatedAt?: string; updateUrl?: string;
  update?: import('./updates/controller').UpdateStatus;
  needsReview?: boolean;
  finishLogin?: boolean;
  problem?: string;
  weixinRetry?: string; dotRetry?: string;
  retries?: Partial<Record<BridgeTask, RetryStatus>>;
  skippedMessages?: number;
  backlogConnection?: string;
  weixinSendError?: string;
  extension?: boolean;
  remoteActive?: boolean; remoteDetail?: string;
  exitAction?: 'minimize' | 'quit'; exitPrompt?: boolean;
}
