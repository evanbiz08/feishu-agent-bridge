import type {
  BotConfig,
  BotRuntimeStatus,
  BotStats,
  BridgePluginMeta,
  FeishuChatType,
  LogLevel
} from '../../shared/types'

export interface ParsedSlashCommand {
  /** Normalized lowercase command name without leading '/' (e.g. 'git'). */
  command: string
  /** Trimmed text following the command name. */
  args: string
}

export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match || !match[1]) return null
  return {
    command: match[1].toLowerCase(),
    args: (match[2] ?? '').trim()
  }
}

export interface PluginStorageApi {
  get<T = unknown>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

export interface PluginExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

export interface PluginBaseContext {
  /** Active host locale ('zh' | 'en') so plugins can localize replies. */
  locale: 'zh' | 'en'
  bot: BotConfig
  stats: BotStats
  runtime: BotRuntimeStatus
  sessionKey: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  senderOpenId?: string
  messageId: string
  /** Merged per-bot plugin configuration (schema defaults + user overrides). */
  config: Record<string, unknown>
  /** Reply with plain text to the originating Feishu chat/thread. */
  reply: (text: string) => Promise<void>
  /** Reply with a standard Feishu Markdown card (no raw card JSON needed). */
  sendMarkdownCard: (title: string, markdown: string, footer?: string) => Promise<void>
  /** Reply with a raw Feishu interactive card JSON object. */
  sendCard: (card: Record<string, unknown>) => Promise<void>
  /** Send a proactive text message to any Feishu chat_id. */
  sendMessage: (chatId: string, text: string) => Promise<void>
  /** Scoped JSON key-value storage persisted per plugin under ~/.feishu-agent-bridge/plugin-data/. */
  storage: PluginStorageApi
  /** Cross-platform CLI runner (uses `which` + `cross-spawn` with timeout). */
  exec: (
    command: string,
    args: string[],
    opts?: { cwd?: string; timeoutMs?: number }
  ) => Promise<PluginExecResult>
  /** Emit a scoped log entry visible in the plugin Logs tab. */
  log: (level: LogLevel, message: string) => void
}

/** Inbound hook 1: fires on every accepted Feishu message (before commands & Agent). */
export interface MessageHookContext extends PluginBaseContext {
  rawText: string
  messageType: string
  attachmentCount: number
}

export type MessageHookResult =
  | {
      action: 'handled'
      reply?: string
      card?: Record<string, unknown>
    }
  | {
      action: 'continue'
      reply?: string
      card?: Record<string, unknown>
      modifiedText?: string
      extraContext?: string
    }
  | {
      action: 'pass'
    }
  | void

/**
 * Earliest inbound hook: runs on the raw Feishu event before the host's
 * user-message parser and permission pipeline. It is intended for plugins
 * that must authenticate application/bot senders using structured event data.
 */
export interface BeforeMessageParseContext {
  locale: 'zh' | 'en'
  bot: BotConfig
  /** Raw `im.message.receive_v1` event. Treat every field as untrusted input. */
  rawEvent: unknown
  /** Merged per-bot plugin configuration (schema defaults + user overrides). */
  config: Record<string, unknown>
  storage: PluginStorageApi
  /**
   * Safely reads the same interactive card after verifying message_id,
   * chat_id, deletion state and message type. Returns undefined on mismatch.
   */
  fetchCardContent: (chatId: string, messageId: string) => Promise<string | undefined>
  log: (level: LogLevel, message: string) => void
}

export type BeforeMessageParseResult =
  | { action: 'handled' }
  | { action: 'pass' }
  | void

/** Inbound hook 2: fires on `/command` messages. */
export interface CommandHookContext extends PluginBaseContext {
  command: string
  args: string
  rawText: string
}

export type CommandHookResult = MessageHookResult

/** Inbound hook 3: fires right before the final prompt is dispatched to Orca Agent. */
export interface BeforePromptContext extends PluginBaseContext {
  prompt: string
}

export type BeforePromptResult =
  | {
      prompt?: string
      extraContext?: string
      abort?: boolean
      reply?: string
      card?: Record<string, unknown>
    }
  | void

/** Presentation hook 1: fires before the approval/confirmation card is built. */
export interface BeforeConfirmContext extends PluginBaseContext {
  agentName: string
  workspaceName?: string
  workspaceId?: string
  cwd: string
  promptPreview: string
  model?: string
  replyInThread: boolean
  isTopLevelGroupMention: boolean
}

export type BeforeConfirmResult =
  | {
      agentName?: string
      workspaceName?: string
      cwd?: string
      /** false removes workspace/path and model from the compact meta line. */
      showWorkspace?: boolean
      /** Full replacement card; later hooks can still receive it. */
      card?: Record<string, unknown>
    }
  | void

/** Presentation hook 2: fires after routing, before approval/final replies are sent. */
export interface ResolveReplyTargetContext extends PluginBaseContext {
  /** The chat type the user actually sent into: group for a top-level mention. */
  sourceChatType: FeishuChatType
  /** Effective type after group-mention-to-thread mapping. */
  effectiveChatType: FeishuChatType
  isTopLevelGroupMention: boolean
  replyInThread: boolean
  replyToMessageId?: string
}

export type ResolveReplyTargetResult =
  | {
      replyInThread?: boolean
      replyToMessageId?: string
    }
  | void

/** Outbound hook 1: fires after Agent finishes, right before sending the reply to Feishu. */
export interface AfterReplyContext extends PluginBaseContext {
  prompt: string
  replyText: string
  ok: boolean
  durationMs: number
}

export type AfterReplyResult =
  | {
      replyText?: string
      /** If true, suppress the default Feishu reply (e.g. plugin already sent its own card). */
      suppress?: boolean
      extraReply?: string
      extraCard?: Record<string, unknown>
    }
  | void

/** Outbound hook 2: fires after the reply has been delivered to Feishu (for archival/metrics). */
export interface AfterSendContext extends PluginBaseContext {
  prompt: string
  replyText: string
  ok: boolean
  durationMs: number
  sentMessageId?: string
}

/** Interactive hook: fires when a user clicks a button on a Feishu interactive card. */
export interface CardActionHookContext {
  bot: BotConfig
  config: Record<string, unknown>
  actionValue: Record<string, unknown>
  operatorOpenId?: string
  openMessageId?: string
  storage: PluginStorageApi
  sendMessage: (chatId: string, text: string) => Promise<void>
  log: (level: LogLevel, message: string) => void
}

export type CardActionHookResult =
  | {
      handled: true
      toast?: string
    }
  | { handled?: false }
  | void

/** Error hook: fires when an Agent task fails. */
export interface ErrorHookContext extends PluginBaseContext {
  prompt: string
  error: string
  durationMs: number
}

export interface PluginEventContext {
  bot: BotConfig
  event: string
  payload: unknown
  config: Record<string, unknown>
  storage: PluginStorageApi
  log: (level: LogLevel, message: string) => void
}

/**
 * Community-facing plugin contract for Feishu Agent Bridge.
 * Export as `export default plugin` from an ESM `.mjs` file under `~/.feishu-agent-bridge/plugins/`.
 */
export interface BridgePlugin {
  meta: BridgePluginMeta
  beforeMessageParse?: (
    ctx: BeforeMessageParseContext
  ) => Promise<BeforeMessageParseResult> | BeforeMessageParseResult
  onMessage?: (ctx: MessageHookContext) => Promise<MessageHookResult> | MessageHookResult
  onCommand?: (ctx: CommandHookContext) => Promise<CommandHookResult> | CommandHookResult
  beforePrompt?: (ctx: BeforePromptContext) => Promise<BeforePromptResult> | BeforePromptResult
  beforeConfirm?: (ctx: BeforeConfirmContext) => Promise<BeforeConfirmResult> | BeforeConfirmResult
  resolveReplyTarget?: (
    ctx: ResolveReplyTargetContext
  ) => Promise<ResolveReplyTargetResult> | ResolveReplyTargetResult
  afterReply?: (ctx: AfterReplyContext) => Promise<AfterReplyResult> | AfterReplyResult
  afterSend?: (ctx: AfterSendContext) => Promise<void> | void
  onCardAction?: (
    ctx: CardActionHookContext
  ) => Promise<CardActionHookResult> | CardActionHookResult
  onError?: (ctx: ErrorHookContext) => Promise<void> | void
  onEvent?: (ctx: PluginEventContext) => Promise<void> | void
}
