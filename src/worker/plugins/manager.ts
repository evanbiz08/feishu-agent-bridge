import { copyFile, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  BotConfig,
  BotRuntimeStatus,
  BotStats,
  BridgePluginHookName,
  BridgePluginMeta,
  FeishuChatType,
  LogLevel
} from '../../shared/types'
import { findBinary, spawnCli } from '../agents/cliRunner'
import type { LogStore } from '../store/logStore'
import {
  parseSlashCommand,
  type BridgePlugin,
  type BeforeMessageParseContext,
  type PluginBaseContext,
  type PluginExecResult,
  type PluginStorageApi
} from './types'

export const EXTERNAL_PLUGINS_DIR = path.join(os.homedir(), '.feishu-agent-bridge', 'plugins')
export const PLUGIN_DATA_DIR = path.join(os.homedir(), '.feishu-agent-bridge', 'plugin-data')

export interface HookBaseParams {
  bot: BotConfig
  stats: BotStats
  runtime: BotRuntimeStatus
  sessionKey: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  senderOpenId?: string
  messageId: string
  reply: (text: string) => Promise<void>
  sendMarkdownCard: (title: string, markdown: string, footer?: string) => Promise<void>
  sendCard: (card: Record<string, unknown>) => Promise<void>
  sendMessage: (chatId: string, text: string) => Promise<void>
}

export interface InboundChainOutcome {
  intercepted: boolean
  text: string
  extraContexts: string[]
}

export interface BeforePromptOutcome {
  aborted: boolean
  prompt: string
}

export interface AfterReplyOutcome {
  replyText: string
  suppressed: boolean
}

export interface ConfirmHookOutcome {
  agentName: string
  workspaceName?: string
  workspaceId?: string
  cwd: string
  showWorkspace: boolean
  card?: Record<string, unknown>
}

export interface ReplyTargetOutcome {
  replyInThread: boolean
  replyToMessageId?: string
}

function detectHooks(plugin: BridgePlugin): BridgePluginHookName[] {
  const hooks: BridgePluginHookName[] = []
  if (typeof plugin.beforeMessageParse === 'function') hooks.push('beforeMessageParse')
  if (typeof plugin.onMessage === 'function') hooks.push('onMessage')
  if (typeof plugin.onCommand === 'function') hooks.push('onCommand')
  if (typeof plugin.beforePrompt === 'function') hooks.push('beforePrompt')
  if (typeof plugin.beforeConfirm === 'function') hooks.push('beforeConfirm')
  if (typeof plugin.resolveReplyTarget === 'function') hooks.push('resolveReplyTarget')
  if (typeof plugin.afterReply === 'function') hooks.push('afterReply')
  if (typeof plugin.afterSend === 'function') hooks.push('afterSend')
  if (typeof plugin.onCardAction === 'function') hooks.push('onCardAction')
  if (typeof plugin.onError === 'function') hooks.push('onError')
  if (typeof plugin.onEvent === 'function') hooks.push('onEvent')
  return hooks
}

function validateLoadedPlugin(mod: unknown, sourcePath: string): BridgePlugin {
  const candidate = ((mod as { default?: unknown })?.default ?? mod) as Partial<BridgePlugin> | null
  if (!candidate || typeof candidate !== 'object' || !candidate.meta || typeof candidate.meta !== 'object') {
    throw new Error('Plugin module must export default `{ meta, ...hooks }`.')
  }
  const meta = candidate.meta as Partial<BridgePluginMeta>
  if (!meta.id || typeof meta.id !== 'string' || !/^[a-zA-Z0-9._-]{2,64}$/.test(meta.id)) {
    throw new Error('Plugin meta.id must be 2-64 chars of [a-zA-Z0-9._-].')
  }
  if (!meta.name || typeof meta.name !== 'string') {
    throw new Error('Plugin meta.name is required.')
  }
  const normalizedMeta: BridgePluginMeta = {
    id: meta.id,
    name: meta.name,
    nameEn: meta.nameEn,
    version: typeof meta.version === 'string' && meta.version ? meta.version : '1.0.0',
    author: typeof meta.author === 'string' && meta.author ? meta.author : 'Community',
    description: typeof meta.description === 'string' ? meta.description : '',
    descriptionEn: meta.descriptionEn,
    ...(typeof meta.docs === 'string' ? { docs: meta.docs } : {}),
    ...(typeof meta.docsEn === 'string' ? { docsEn: meta.docsEn } : {}),
    ...(meta.i18n && typeof meta.i18n === 'object' ? { i18n: meta.i18n } : {}),
    category: meta.category ?? 'command',
    builtin: false,
    sourcePath,
    defaultEnabled: meta.defaultEnabled ?? true,
    commands: Array.isArray(meta.commands) ? meta.commands.map(String) : undefined,
    hooks: detectHooks(candidate as BridgePlugin),
    configSchema: Array.isArray(meta.configSchema) ? meta.configSchema : []
  }
  return {
    ...(candidate as BridgePlugin),
    meta: normalizedMeta
  }
}

function createPluginStorage(pluginId: string): PluginStorageApi {
  const safeId = pluginId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const filePath = path.join(PLUGIN_DATA_DIR, `${safeId}.json`)

  const readStore = async (): Promise<Record<string, unknown>> => {
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  }

  const writeStore = async (data: Record<string, unknown>): Promise<void> => {
    await mkdir(PLUGIN_DATA_DIR, { recursive: true })
    await writeFile(filePath, JSON.stringify(data, null, 2), 'utf8')
  }

  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const store = await readStore()
      return store[key] as T | undefined
    },
    async set(key: string, value: unknown): Promise<void> {
      const store = await readStore()
      store[key] = value
      await writeStore(store)
    },
    async delete(key: string): Promise<void> {
      const store = await readStore()
      delete store[key]
      await writeStore(store)
    }
  }
}

async function execPluginCommand(
  command: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number }
): Promise<PluginExecResult> {
  const bin = await findBinary(command)
  if (!bin) {
    throw new Error(`Command not found in PATH: ${command}`)
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), Math.min(30_000, Math.max(500, opts?.timeoutMs ?? 8000)))
  try {
    const res = await spawnCli({
      binaryPath: bin,
      args,
      cwd: opts?.cwd,
      signal: ctrl.signal
    })
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode
    }
  } finally {
    clearTimeout(timer)
  }
}

export class PluginManager {
  private readonly plugins: BridgePlugin[] = []
  private readonly logs: LogStore

  constructor(logs: LogStore) {
    this.logs = logs
  }

  register(plugin: BridgePlugin): void {
    const idx = this.plugins.findIndex((p) => p.meta.id === plugin.meta.id)
    if (idx >= 0) {
      this.plugins[idx] = plugin
    } else {
      this.plugins.push(plugin)
    }
  }

  listMeta(): BridgePluginMeta[] {
    return this.plugins.map((p) => p.meta)
  }

  async loadExternalPlugins(): Promise<{ loaded: number; errors: string[] }> {
    for (let i = this.plugins.length - 1; i >= 0; i--) {
      if (!this.plugins[i]!.meta.builtin) {
        this.plugins.splice(i, 1)
      }
    }

    const errors: string[] = []
    let loaded = 0
    await mkdir(EXTERNAL_PLUGINS_DIR, { recursive: true }).catch(() => undefined)

    let entries: string[] = []
    try {
      entries = await readdir(EXTERNAL_PLUGINS_DIR)
    } catch {
      return { loaded: 0, errors: [] }
    }

    for (const entry of entries.sort()) {
      if (!entry.endsWith('.mjs') && !entry.endsWith('.js')) continue
      const fullPath = path.join(EXTERNAL_PLUGINS_DIR, entry)
      try {
        const url = `${pathToFileURL(fullPath).href}?t=${Date.now()}`
        const mod = await import(url)
        const plugin = validateLoadedPlugin(mod, fullPath)
        this.register(plugin)
        loaded += 1
        this.logs.info('plugins', `Loaded external plugin "${plugin.meta.id}" from ${entry}`)
      } catch (err) {
        const msg = `${entry}: ${err instanceof Error ? err.message : String(err)}`
        errors.push(msg)
        this.logs.warn('plugins', `Failed to load external plugin ${msg}`)
      }
    }

    return { loaded, errors }
  }

  async importPlugin(params: {
    sourcePath?: string
    fileName?: string
    code?: string
  }): Promise<BridgePluginMeta> {
    await mkdir(EXTERNAL_PLUGINS_DIR, { recursive: true })
    let destPath: string

    if (params.sourcePath?.trim()) {
      const src = params.sourcePath.trim().replace(/^["']|["']$/g, '')
      const base = path.basename(src)
      const safeName = base.endsWith('.mjs') || base.endsWith('.js') ? base : `${base}.mjs`
      destPath = path.join(EXTERNAL_PLUGINS_DIR, safeName)
      if (path.resolve(src) !== path.resolve(destPath)) {
        await copyFile(src, destPath)
      }
    } else if (params.code?.trim()) {
      const rawName = (params.fileName?.trim() || `plugin-${Date.now()}.mjs`).replace(/[^a-zA-Z0-9._-]/g, '-')
      const safeName = rawName.endsWith('.mjs') || rawName.endsWith('.js') ? rawName : `${rawName}.mjs`
      destPath = path.join(EXTERNAL_PLUGINS_DIR, safeName)
      await writeFile(destPath, params.code, 'utf8')
    } else {
      throw new Error('Provide either sourcePath or code to import a plugin.')
    }

    try {
      const url = `${pathToFileURL(destPath).href}?t=${Date.now()}`
      const mod = await import(url)
      const plugin = validateLoadedPlugin(mod, destPath)
      this.register(plugin)
      this.logs.info('plugins', `Imported external plugin "${plugin.meta.id}" -> ${destPath}`)
      return plugin.meta
    } catch (err) {
      await unlink(destPath).catch(() => undefined)
      throw err
    }
  }

  async removePlugin(id: string): Promise<void> {
    const idx = this.plugins.findIndex((p) => p.meta.id === id)
    if (idx < 0) return
    const plugin = this.plugins[idx]!
    if (plugin.meta.builtin) {
      throw new Error('Built-in plugins cannot be uninstalled; disable them instead.')
    }
    this.plugins.splice(idx, 1)
    if (plugin.meta.sourcePath) {
      await unlink(plugin.meta.sourcePath).catch(() => undefined)
    }
    this.logs.info('plugins', `Removed external plugin "${id}"`)
  }

  isEnabledForBot(bot: BotConfig, plugin: BridgePlugin): boolean {
    const setting = bot.plugins?.[plugin.meta.id]
    if (setting !== undefined) return Boolean(setting.enabled)
    return plugin.meta.defaultEnabled
  }

  resolveConfig(bot: BotConfig, plugin: BridgePlugin): Record<string, unknown> {
    const defaults: Record<string, unknown> = {}
    for (const field of plugin.meta.configSchema) {
      if (field.defaultValue !== undefined) {
        defaults[field.key] = field.defaultValue
      }
    }
    const overrides = bot.plugins?.[plugin.meta.id]?.config
    return overrides ? { ...defaults, ...overrides } : defaults
  }

  private makeLog(pluginId: string, botId: string) {
    return (level: LogLevel, message: string) => {
      const prefix = `[plugin:${pluginId}] ${message}`
      if (level === 'error') this.logs.error('plugins', prefix, botId)
      else if (level === 'warn') this.logs.warn('plugins', prefix, botId)
      else this.logs.info('plugins', prefix, botId)
    }
  }

  private makeBaseCtx(plugin: BridgePlugin, params: HookBaseParams): PluginBaseContext {
    const sysLocale = Intl.DateTimeFormat().resolvedOptions().locale || 'en'
    const locale: 'zh' | 'en' = sysLocale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
    return {
      locale,
      bot: params.bot,
      stats: params.stats,
      runtime: params.runtime,
      sessionKey: params.sessionKey,
      chatId: params.chatId,
      chatType: params.chatType,
      threadId: params.threadId,
      senderOpenId: params.senderOpenId,
      messageId: params.messageId,
      config: this.resolveConfig(params.bot, plugin),
      reply: params.reply,
      sendMarkdownCard: params.sendMarkdownCard,
      sendCard: params.sendCard,
      sendMessage: params.sendMessage,
      storage: createPluginStorage(plugin.meta.id),
      exec: execPluginCommand,
      log: this.makeLog(plugin.meta.id, params.bot.id)
    }
  }

  async runBeforeMessageParseHooks(params: {
    bot: BotConfig
    rawEvent: unknown
    fetchCardContent: BeforeMessageParseContext['fetchCardContent']
  }): Promise<{ handled: boolean }> {
    const sysLocale = Intl.DateTimeFormat().resolvedOptions().locale || 'en'
    const locale: 'zh' | 'en' = sysLocale.toLowerCase().startsWith('zh') ? 'zh' : 'en'

    for (const plugin of this.plugins) {
      if (!plugin.beforeMessageParse || !this.isEnabledForBot(params.bot, plugin)) continue
      const log = this.makeLog(plugin.meta.id, params.bot.id)
      try {
        const res = await plugin.beforeMessageParse({
          locale,
          bot: params.bot,
          rawEvent: params.rawEvent,
          config: this.resolveConfig(params.bot, plugin),
          storage: createPluginStorage(plugin.meta.id),
          fetchCardContent: params.fetchCardContent,
          log
        })
        if (res?.action === 'handled') {
          log('info', 'Handled raw incoming message before host parsing')
          return { handled: true }
        }
      } catch (err) {
        log('warn', `beforeMessageParse failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { handled: false }
  }

  async runMessageHooks(
    params: HookBaseParams & { text: string; messageType: string; attachmentCount: number }
  ): Promise<InboundChainOutcome> {
    let currentText = params.text
    const extraContexts: string[] = []

    for (const plugin of this.plugins) {
      if (!plugin.onMessage || !this.isEnabledForBot(params.bot, plugin)) continue
      const base = this.makeBaseCtx(plugin, params)
      try {
        const res = await plugin.onMessage({
          ...base,
          rawText: currentText,
          messageType: params.messageType,
          attachmentCount: params.attachmentCount
        })
        if (!res || res.action === 'pass') continue
        if (res.reply?.trim()) await params.reply(res.reply)
        if (res.card) await params.sendCard(res.card)
        if (res.action === 'handled') {
          base.log('info', 'Intercepted incoming message')
          return { intercepted: true, text: currentText, extraContexts }
        }
        if (res.action === 'continue') {
          if (res.modifiedText !== undefined) currentText = res.modifiedText
          if (res.extraContext?.trim()) extraContexts.push(res.extraContext.trim())
        }
      } catch (err) {
        base.log('warn', `onMessage failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { intercepted: false, text: currentText, extraContexts }
  }

  async runCommandHooks(params: HookBaseParams & { text: string }): Promise<InboundChainOutcome> {
    let currentText = params.text
    const extraContexts: string[] = []
    if (!parseSlashCommand(currentText)) {
      return { intercepted: false, text: currentText, extraContexts }
    }

    for (const plugin of this.plugins) {
      if (!plugin.onCommand || !this.isEnabledForBot(params.bot, plugin)) continue
      const currentParsed = parseSlashCommand(currentText)
      if (!currentParsed) break

      const base = this.makeBaseCtx(plugin, params)
      try {
        const res = await plugin.onCommand({
          ...base,
          command: currentParsed.command,
          args: currentParsed.args,
          rawText: currentText
        })
        if (!res || res.action === 'pass') continue
        if (res.reply?.trim()) await params.reply(res.reply)
        if (res.card) await params.sendCard(res.card)
        if (res.action === 'handled') {
          base.log('info', `Intercepted /${currentParsed.command}`)
          return { intercepted: true, text: currentText, extraContexts }
        }
        if (res.action === 'continue') {
          if (res.modifiedText !== undefined) currentText = res.modifiedText
          if (res.extraContext?.trim()) extraContexts.push(res.extraContext.trim())
          base.log('info', `Processed /${currentParsed.command} (continue)`)
        }
      } catch (err) {
        base.log('warn', `onCommand failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { intercepted: false, text: currentText, extraContexts }
  }

  async runBeforePromptHooks(
    params: HookBaseParams & { prompt: string }
  ): Promise<BeforePromptOutcome> {
    let prompt = params.prompt
    for (const plugin of this.plugins) {
      if (!plugin.beforePrompt || !this.isEnabledForBot(params.bot, plugin)) continue
      const base = this.makeBaseCtx(plugin, params)
      try {
        const res = await plugin.beforePrompt({ ...base, prompt })
        if (!res) continue
        if (res.reply?.trim()) await params.reply(res.reply)
        if (res.card) await params.sendCard(res.card)
        if (res.abort) {
          base.log('info', 'Aborted prompt before Agent dispatch')
          return { aborted: true, prompt }
        }
        if (res.prompt !== undefined) prompt = res.prompt
        if (res.extraContext?.trim()) prompt = `${res.extraContext.trim()}\n\n${prompt}`
      } catch (err) {
        base.log('warn', `beforePrompt failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { aborted: false, prompt }
  }

  async runBeforeConfirmHooks(
    params: HookBaseParams & {
      agentName: string
      workspaceName?: string
      workspaceId?: string
      cwd: string
      promptPreview: string
      model?: string
      replyInThread: boolean
      isTopLevelGroupMention: boolean
    }
  ): Promise<ConfirmHookOutcome> {
    let agentName = params.agentName
    let workspaceName = params.workspaceName
    let workspaceId = params.workspaceId
    let cwd = params.cwd
    let showWorkspace = true
    let card: Record<string, unknown> | undefined

    for (const plugin of this.plugins) {
      if (!plugin.beforeConfirm || !this.isEnabledForBot(params.bot, plugin)) continue
      const base = this.makeBaseCtx(plugin, params)
      try {
        const res = await plugin.beforeConfirm({
          ...base,
          agentName,
          ...(workspaceName !== undefined ? { workspaceName } : {}),
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          cwd,
          promptPreview: params.promptPreview,
          ...(params.model !== undefined ? { model: params.model } : {}),
          replyInThread: params.replyInThread,
          isTopLevelGroupMention: params.isTopLevelGroupMention
        })
        if (!res) continue
        if (res.agentName !== undefined) agentName = res.agentName
        if (res.workspaceName !== undefined) workspaceName = res.workspaceName
        if (res.cwd !== undefined) cwd = res.cwd
        if (typeof res.showWorkspace === 'boolean') showWorkspace = res.showWorkspace
        if (res.card) card = res.card
      } catch (err) {
        base.log('warn', `beforeConfirm failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    return {
      agentName,
      ...(workspaceName !== undefined ? { workspaceName } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      cwd,
      showWorkspace,
      ...(card ? { card } : {})
    }
  }

  async runReplyTargetHooks(
    params: HookBaseParams & {
      sourceChatType: FeishuChatType
      effectiveChatType: FeishuChatType
      isTopLevelGroupMention: boolean
      replyInThread: boolean
      replyToMessageId?: string
    }
  ): Promise<ReplyTargetOutcome> {
    let replyInThread = params.replyInThread
    let replyToMessageId = params.replyToMessageId

    for (const plugin of this.plugins) {
      if (!plugin.resolveReplyTarget || !this.isEnabledForBot(params.bot, plugin)) continue
      const base = this.makeBaseCtx(plugin, params)
      try {
        const res = await plugin.resolveReplyTarget({
          ...base,
          sourceChatType: params.sourceChatType,
          effectiveChatType: params.effectiveChatType,
          isTopLevelGroupMention: params.isTopLevelGroupMention,
          replyInThread,
          ...(replyToMessageId !== undefined ? { replyToMessageId } : {})
        })
        if (!res) continue
        if (typeof res.replyInThread === 'boolean') replyInThread = res.replyInThread
        if (res.replyToMessageId !== undefined) replyToMessageId = res.replyToMessageId
      } catch (err) {
        base.log('warn', `resolveReplyTarget failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    return {
      replyInThread,
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {})
    }
  }

  async runAfterReplyHooks(
    params: HookBaseParams & { prompt: string; replyText: string; ok: boolean; durationMs: number }
  ): Promise<AfterReplyOutcome> {
    let replyText = params.replyText
    let suppressed = false

    for (const plugin of this.plugins) {
      if (!plugin.afterReply || !this.isEnabledForBot(params.bot, plugin)) continue
      const base = this.makeBaseCtx(plugin, params)
      try {
        const res = await plugin.afterReply({
          ...base,
          prompt: params.prompt,
          replyText,
          ok: params.ok,
          durationMs: params.durationMs
        })
        if (!res) continue
        if (res.replyText !== undefined) replyText = res.replyText
        if (res.extraReply?.trim()) await params.reply(res.extraReply)
        if (res.extraCard) await params.sendCard(res.extraCard)
        if (res.suppress) suppressed = true
      } catch (err) {
        base.log('warn', `afterReply failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { replyText, suppressed }
  }

  async runAfterSendHooks(
    params: HookBaseParams & {
      prompt: string
      replyText: string
      ok: boolean
      durationMs: number
      sentMessageId?: string
    }
  ): Promise<void> {
    for (const plugin of this.plugins) {
      if (!plugin.afterSend || !this.isEnabledForBot(params.bot, plugin)) continue
      const base = this.makeBaseCtx(plugin, params)
      try {
        await plugin.afterSend({
          ...base,
          prompt: params.prompt,
          replyText: params.replyText,
          ok: params.ok,
          durationMs: params.durationMs,
          sentMessageId: params.sentMessageId
        })
      } catch (err) {
        base.log('warn', `afterSend failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  async runErrorHooks(
    params: HookBaseParams & { prompt: string; error: string; durationMs: number }
  ): Promise<void> {
    for (const plugin of this.plugins) {
      if (!plugin.onError || !this.isEnabledForBot(params.bot, plugin)) continue
      const base = this.makeBaseCtx(plugin, params)
      try {
        await plugin.onError({
          ...base,
          prompt: params.prompt,
          error: params.error,
          durationMs: params.durationMs
        })
      } catch (err) {
        base.log('warn', `onError failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  async runCardActionHooks(params: {
    bot: BotConfig
    actionValue: Record<string, unknown>
    operatorOpenId?: string
    openMessageId?: string
    sendMessage: (chatId: string, text: string) => Promise<void>
  }): Promise<{ handled: boolean; toast?: string }> {
    for (const plugin of this.plugins) {
      if (!plugin.onCardAction || !this.isEnabledForBot(params.bot, plugin)) continue
      const log = this.makeLog(plugin.meta.id, params.bot.id)
      try {
        const res = await plugin.onCardAction({
          bot: params.bot,
          config: this.resolveConfig(params.bot, plugin),
          actionValue: params.actionValue,
          operatorOpenId: params.operatorOpenId,
          openMessageId: params.openMessageId,
          storage: createPluginStorage(plugin.meta.id),
          sendMessage: params.sendMessage,
          log
        })
        if (res?.handled) {
          return { handled: true, toast: res.toast }
        }
      } catch (err) {
        log('warn', `onCardAction failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { handled: false }
  }
}
