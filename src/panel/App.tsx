import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import '../shared/protocol'
import {
  DEFAULT_CHAT_CONTEXT_MESSAGE_LIMIT,
  DEFAULT_TASK_TIMEOUT_SEC,
  MAX_CHAT_CONTEXT_MESSAGE_LIMIT,
  MAX_TASK_TIMEOUT_SEC,
  MIN_TASK_TIMEOUT_SEC,
  type BotConfig,
  type BotConnectionState,
  type BotCreateInput,
  type BotPluginSetting,
  type BotUpdateInput,
  type BotView,
  type BridgeSnapshot,
  type FeishuChatType,
  type FeishuDomain,
  type LogLevel,
  type ReplyFormat,
  type ReplyStyle,
  type SafetyMode,
  type SessionRecord,
  type TestConnectionResult,
  type TrustedNotificationScope,
  type VerifiedSenderSuggestion
} from '../shared/types'
import { detectInitialLocale, getDictionary, type Locale } from './i18n'
import { SessionTarget } from './components/SessionTarget'
import { AddBotWizard } from './components/AddBotWizard'
import { ChatPicker } from './components/ChatPicker'
import { CheckboxRow } from './components/CheckboxRow'
import { ListsSection } from './components/ListsSection'
import { BotStrokeIcon, CheckStrokeIcon, PlusStrokeIcon, RefreshStrokeIcon } from './components/Icons'
import { BotListScroll } from './components/BotListScroll'
import { PluginDocsModal, PluginImportModal, PluginsTab } from './components/PluginsTab'
import { ScrollRow } from './components/ScrollRow'
import { WorkspaceSelect } from './components/WorkspaceSelect'
import {
  appendAllowedSender,
  applyChatSelectionToDraft,
  findVerifiedSenderSuggestionForChats,
  hasUsableTrustedChatScope,
  isAllowedSenderInList,
  parseChatIdList,
  resetChatPickerOnBotSwitch,
  resolveTrustedNotificationSave,
  type ChatPickerTarget
} from './chatPickerState'
import { requestWorker } from './rpc'

type DetailTab = 'overview' | 'rules' | 'agent' | 'plugins' | 'sessions' | 'logs'

function parseIdList(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter((s, idx, arr) => s.length > 0 && arr.indexOf(s) === idx)
}

function formatIdList(list: string[]): string {
  return list.join('\n')
}

function statusLabel(state: BotConnectionState, t: ReturnType<typeof getDictionary>): string {
  switch (state) {
    case 'connected':
      return t.statusConnected
    case 'connecting':
      return t.statusConnecting
    case 'reconnecting':
      return t.statusReconnecting
    case 'error':
      return t.statusError
    default:
      return t.statusStopped
  }
}

function chatTypeLabel(chatType: FeishuChatType, t: ReturnType<typeof getDictionary>): string {
  switch (chatType) {
    case 'topic':
      return t.chatTypeTopic
    case 'group':
      return t.chatTypeGroup
    default:
      return t.chatTypeP2P
  }
}

// Exclude runtime-managed metadata: enabling/reconnecting a bot does not edit its form.
function editableConfigKey(config: BotConfig): string {
  const { enabled: _enabled, updatedAt: _updatedAt, avatarDataUri: _avatar, botOpenId: _openId, ...settings } = config
  return JSON.stringify(settings)
}

function sessionPrimaryTitle(sess: SessionRecord): string {
  if (sess.chatType === 'topic') {
    if (sess.threadId) return sess.threadId
    const parts = sess.sessionKey.split(':')
    return parts[2] || sess.sessionKey
  }
  if (sess.chatType === 'group') {
    return sess.chatId || sess.sessionKey
  }
  return sess.senderOpenId || sess.chatId || sess.sessionKey
}

export function App() {
  const [locale, setLocale] = useState<Locale>(detectInitialLocale)
  const t = useMemo(() => getDictionary(locale), [locale])

  const [snapshot, setSnapshot] = useState<BridgeSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null)
  const [pendingBotId, setPendingBotId] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<DetailTab>('overview')
  const [showWizard, setShowWizard] = useState(false)
  const [showPluginDocs, setShowPluginDocs] = useState(false)
  const [showPluginImport, setShowPluginImport] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [confirmClearSessions, setConfirmClearSessions] = useState<{
    botId: string
    sessionKey?: string
  } | null>(null)
  const [toast, setToast] = useState('')
  const [logFilter, setLogFilter] = useState<'all' | LogLevel>('all')
  const [sessionFilter, setSessionFilter] = useState<'all' | FeishuChatType>('all')

  // Editable draft for the currently selected bot
  const [draftName, setDraftName] = useState('')
  const [draftDesc, setDraftDesc] = useState('')
  const [draftDomain, setDraftDomain] = useState<FeishuDomain>('feishu')
  const [draftAppId, setDraftAppId] = useState('')
  const [draftAppSecret, setDraftAppSecret] = useState('')
  const [draftVerificationToken, setDraftVerificationToken] = useState('')
  const [draftEncryptKey, setDraftEncryptKey] = useState('')
  const [draftSystemPrompt, setDraftSystemPrompt] = useState('')
  const [draftAgentId, setDraftAgentId] = useState('')
  const [draftModel, setDraftModel] = useState('')
  const [draftEnvironment, setDraftEnvironment] = useState('local')
  const [draftWorkspaceId, setDraftWorkspaceId] = useState('')
  const [draftCwd, setDraftCwd] = useState('')
  const [draftContextDir, setDraftContextDir] = useState('')
  const [draftReplyAllP2P, setDraftReplyAllP2P] = useState(true)
  const [draftGroupMention, setDraftGroupMention] = useState(true)
  const [draftWhitelistOnly, setDraftWhitelistOnly] = useState(true)
  const [draftAllowUsers, setDraftAllowUsers] = useState('')
  const [draftAllowChats, setDraftAllowChats] = useState('')
  const [draftDenyUsers, setDraftDenyUsers] = useState('')
  const [draftDenyChats, setDraftDenyChats] = useState('')
  const [draftAdminUsers, setDraftAdminUsers] = useState('')
  const [draftTrustedScope, setDraftTrustedScope] = useState<TrustedNotificationScope>('chat')
  // True only when the operator actually touched the merged group list; that is
  // what adopts it as the trusted scope and clears the legacy pin.
  const [trustedGroupListEdited, setTrustedGroupListEdited] = useState(false)
  // No standalone switch: a real edit inside the merged allow-list section is
  // the opt-in. This flag only records that explicit interaction, and is reset
  // whenever the draft is (re)loaded from stored config.
  const [trustedExplicitEdit, setTrustedExplicitEdit] = useState(false)
  const [chatPicker, setChatPicker] = useState<{ botId: string; target: ChatPickerTarget } | null>(
    null
  )
  const [verifiedSenders, setVerifiedSenders] = useState<VerifiedSenderSuggestion[]>([])
  const [draftReplyFormat, setDraftReplyFormat] = useState<ReplyFormat>('card')
  const [draftReactionEnabled, setDraftReactionEnabled] = useState(true)
  const [draftReplyStyle, setDraftReplyStyle] = useState<ReplyStyle>('stream')
  const [draftSafetyMode, setDraftSafetyMode] = useState<SafetyMode>('confirm')
  const [draftTimeoutSec, setDraftTimeoutSec] = useState(DEFAULT_TASK_TIMEOUT_SEC)
  const [draftMaxConcurrency, setDraftMaxConcurrency] = useState(2)
  const [draftMaxHistoryTurns, setDraftMaxHistoryTurns] = useState(10)
  const [draftProactiveAlerts, setDraftProactiveAlerts] = useState(true)
  const [draftAutoFetchThreadContext, setDraftAutoFetchThreadContext] = useState(true)
  const [draftChatContextMessageLimit, setDraftChatContextMessageLimit] = useState(
    String(DEFAULT_CHAT_CONTEXT_MESSAGE_LIMIT)
  )
  const [draftAutoArtifactOnLongReply, setDraftAutoArtifactOnLongReply] = useState(true)
  const [draftPlugins, setDraftPlugins] = useState<Record<string, BotPluginSetting>>({})

  const [saving, setSaving] = useState(false)
  const [refreshingAgents, setRefreshingAgents] = useState(false)
  const [testingBot, setTestingBot] = useState(false)
  const [botTestResult, setBotTestResult] = useState<TestConnectionResult | null>(null)
  const [saveError, setSaveError] = useState('')
  const [draftBase, setDraftBase] = useState<BotConfig | null>(null)

  const discardDialogRef = useRef<HTMLDialogElement>(null)
  const logBoxRef = useRef<HTMLDivElement | null>(null)

  const showToast = (msg: string) => {
    setToast(msg)
    setTimeout(() => {
      setToast((prev) => (prev === msg ? '' : prev))
    }, 2400)
  }

  const selectedBot: BotView | null = useMemo(() => {
    if (!snapshot || snapshot.bots.length === 0) return null
    return snapshot.bots.find((b) => b.config.id === selectedBotId) ?? snapshot.bots[0] ?? null
  }, [snapshot, selectedBotId])

  function loadDraft(c: BotConfig) {
    setDraftBase(c)
    setDraftName(c.name)
    setDraftDesc(c.description)
    setDraftDomain(c.domain)
    setDraftAppId(c.appId)
    setDraftAppSecret('')
    setDraftVerificationToken('')
    setDraftEncryptKey('')
    setDraftSystemPrompt(c.systemPrompt)
    setDraftAgentId(c.agentId)
    setDraftModel(c.model ?? '')
    setDraftEnvironment(c.environment || 'local')
    setDraftWorkspaceId(c.workspaceId ?? '')
    setDraftCwd(c.cwd)
    setDraftContextDir(c.contextDir ?? '')
    setDraftReplyAllP2P(c.triggers.replyAllP2P)
    setDraftGroupMention(c.triggers.groupRequireMention)
    setDraftWhitelistOnly(c.triggers.whitelistOnly)
    setDraftAllowUsers(formatIdList(c.triggers.allowUsers))
    setDraftAllowChats(formatIdList(c.triggers.allowChats))
    setDraftDenyUsers(formatIdList(c.triggers.denyUsers))
    setDraftDenyChats(formatIdList(c.triggers.denyChats))
    setDraftAdminUsers(formatIdList(c.triggers.adminUsers))
    setDraftTrustedScope(c.trustedNotifications?.scope ?? 'chat')
    setTrustedGroupListEdited(false)
    setTrustedExplicitEdit(false)
    setDraftReplyFormat(c.replyFormat ?? 'card')
    setDraftReactionEnabled(c.reactionEnabled ?? true)
    setDraftReplyStyle(c.replyStyle)
    setDraftSafetyMode(c.safetyMode)
    setDraftTimeoutSec(c.timeoutSec)
    setDraftMaxConcurrency(c.maxConcurrency)
    setDraftMaxHistoryTurns(c.maxHistoryTurns)
    setDraftProactiveAlerts(c.proactiveAlerts ?? true)
    setDraftAutoFetchThreadContext(c.autoFetchThreadContext ?? true)
    setDraftChatContextMessageLimit(String(c.chatContextMessageLimit ?? DEFAULT_CHAT_CONTEXT_MESSAGE_LIMIT))
    setDraftAutoArtifactOnLongReply(c.autoArtifactOnLongReply ?? true)
    setDraftPlugins(c.plugins ? JSON.parse(JSON.stringify(c.plugins)) : {})
    setBotTestResult(null)
    setSaveError('')
  }

  const isDirty = useMemo(() => {
    if (!draftBase) return false
    const c = draftBase
    return (
      draftName !== c.name ||
      draftDesc !== c.description ||
      draftDomain !== c.domain ||
      draftAppId !== c.appId ||
      draftAppSecret.length > 0 ||
      draftVerificationToken.length > 0 ||
      draftEncryptKey.length > 0 ||
      draftSystemPrompt !== c.systemPrompt ||
      draftAgentId !== c.agentId ||
      draftModel !== (c.model ?? '') ||
      draftEnvironment !== (c.environment || 'local') ||
      draftWorkspaceId !== (c.workspaceId ?? '') ||
      draftCwd !== c.cwd ||
      draftContextDir !== (c.contextDir ?? '') ||
      draftReplyAllP2P !== c.triggers.replyAllP2P ||
      draftGroupMention !== c.triggers.groupRequireMention ||
      draftWhitelistOnly !== c.triggers.whitelistOnly ||
      draftAllowUsers !== formatIdList(c.triggers.allowUsers) ||
      draftAllowChats !== formatIdList(c.triggers.allowChats) ||
      draftDenyUsers !== formatIdList(c.triggers.denyUsers) ||
      draftDenyChats !== formatIdList(c.triggers.denyChats) ||
      draftAdminUsers !== formatIdList(c.triggers.adminUsers) ||
      draftTrustedScope !== (c.trustedNotifications?.scope ?? 'chat') ||
      trustedExplicitEdit ||
      draftReplyFormat !== (c.replyFormat ?? 'card') ||
      draftReactionEnabled !== (c.reactionEnabled ?? true) ||
      draftReplyStyle !== c.replyStyle ||
      draftSafetyMode !== c.safetyMode ||
      draftTimeoutSec !== c.timeoutSec ||
      draftMaxConcurrency !== c.maxConcurrency ||
      draftMaxHistoryTurns !== c.maxHistoryTurns ||
      draftProactiveAlerts !== (c.proactiveAlerts ?? true) ||
      draftAutoFetchThreadContext !== (c.autoFetchThreadContext ?? true) ||
      draftChatContextMessageLimit !== String(c.chatContextMessageLimit ?? DEFAULT_CHAT_CONTEXT_MESSAGE_LIMIT) ||
      draftAutoArtifactOnLongReply !== (c.autoArtifactOnLongReply ?? true) ||
      JSON.stringify(draftPlugins) !== JSON.stringify(c.plugins ?? {})
    )
  }, [
    draftBase,
    draftName,
    draftDesc,
    draftDomain,
    draftAppId,
    draftAppSecret,
    draftVerificationToken,
    draftEncryptKey,
    draftSystemPrompt,
    draftAgentId,
    draftModel,
    draftEnvironment,
    draftWorkspaceId,
    draftCwd,
    draftContextDir,
    draftReplyAllP2P,
    draftGroupMention,
    draftWhitelistOnly,
    draftAllowUsers,
    draftAllowChats,
    draftDenyUsers,
    draftDenyChats,
    draftAdminUsers,
    draftTrustedScope,
    trustedExplicitEdit,
    draftReplyFormat,
    draftReactionEnabled,
    draftReplyStyle,
    draftSafetyMode,
    draftTimeoutSec,
    draftMaxConcurrency,
    draftMaxHistoryTurns,
    draftProactiveAlerts,
    draftAutoFetchThreadContext,
    draftChatContextMessageLimit,
    draftAutoArtifactOnLongReply,
    draftPlugins
  ])

  const selectedConfig = selectedBot?.config
  const configChanged = !!draftBase && !!selectedConfig &&
    editableConfigKey(draftBase) !== editableConfigKey(selectedConfig)

  useLayoutEffect(() => {
    if (!selectedConfig) {
      setDraftBase(null)
    } else if (draftBase?.id !== selectedConfig.id || (!isDirty && !saving && configChanged)) {
      loadDraft(selectedConfig)
    }
  }, [selectedConfig, draftBase, isDirty, saving, configChanged])

  useLayoutEffect(() => {
    const dialog = discardDialogRef.current
    if (!pendingBotId || !dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [pendingBotId])

  // The group picker and any verified-sender hint belong to one bot identity.
  // Switching the editor must drop them instead of showing stale results.
  useEffect(() => {
    const currentBotId = selectedBot?.config.id ?? null
    setChatPicker((previous) => resetChatPickerOnBotSwitch(previous, currentBotId))
    setVerifiedSenders([])
  }, [selectedBot?.config.id])

  // The merged group picker is only meaningful in the pinned scope.
  useEffect(() => {
    if (draftTrustedScope !== 'chat') {
      setChatPicker((previous) => (previous?.target === 'allowChats' ? null : previous))
    }
  }, [draftTrustedScope])

  useEffect(() => {
    let mounted = true

    const load = async () => {
      try {
        setLoading(true)
        const data = await requestWorker('bridge.getState', undefined)
        if (!mounted) return
        setSnapshot(data)
        if (data.bots.length > 0) {
          setSelectedBotId((prev) => prev ?? data.bots[0]!.config.id)
        }
        setLoadError('')
      } catch (err) {
        if (!mounted) return
        setLoadError(err instanceof Error ? err.message : String(err))
      } finally {
        if (mounted) setLoading(false)
      }
    }

    void load()

    if (!window.orca?.plugin) return

    const disposables = [
      window.orca.plugin.on('bridge.botUpdated', ({ bot }) => {
        setSnapshot((prev) => {
          if (!prev) return prev
          const exists = prev.bots.some((b) => b.config.id === bot.config.id)
          const bots = exists
            ? prev.bots.map((b) => (b.config.id === bot.config.id ? bot : b))
            : [...prev.bots, bot]
          return { ...prev, bots }
        })
      }),
      window.orca.plugin.on('bridge.botDeleted', ({ id }) => {
        setSnapshot((prev) => {
          if (!prev) return prev
          return {
            ...prev,
            bots: prev.bots.filter((b) => b.config.id !== id),
            sessions: prev.sessions.filter((s) => s.botId !== id),
            recentTasks: prev.recentTasks.filter((item) => item.botId !== id)
          }
        })
      }),
      window.orca.plugin.on('bridge.botRuntime', ({ id, runtime, stats }) => {
        setSnapshot((prev) => {
          if (!prev) return prev
          return {
            ...prev,
            bots: prev.bots.map((b) => (b.config.id === id ? { ...b, runtime, stats } : b))
          }
        })
      }),
      window.orca.plugin.on('bridge.log', ({ entry }) => {
        setSnapshot((prev) => {
          if (!prev) return prev
          const next = [...prev.logs, entry].slice(-300)
          return { ...prev, logs: next }
        })
      }),
      window.orca.plugin.on('bridge.taskUpdated', ({ task }) => {
        setSnapshot((prev) => {
          if (!prev) return prev
          const others = prev.recentTasks.filter((item) => item.id !== task.id)
          return { ...prev, recentTasks: [task, ...others].slice(0, 50) }
        })
      }),
      window.orca.plugin.on('bridge.sessionsUpdated', ({ botId, sessions }) => {
        setSnapshot((prev) => {
          if (!prev) return prev
          const others = prev.sessions.filter((s) => s.botId !== botId)
          return { ...prev, sessions: [...sessions, ...others] }
        })
      }),
      window.orca.plugin.on('bridge.agentsUpdated', ({ agents }) => {
        setSnapshot((prev) => (prev ? { ...prev, agents } : prev))
      }),
      window.orca.plugin.on('bridge.pluginsUpdated', ({ plugins }) => {
        setSnapshot((prev) => (prev ? { ...prev, plugins } : prev))
      })
    ]

    return () => {
      mounted = false
      for (const d of disposables) d.dispose()
    }
  }, [])

  const handleSaveBotRef = useRef<() => Promise<void>>(async () => undefined)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (pendingBotId) return
      if (e.key === 'Escape') {
        setShowWizard(false)
        setShowPluginDocs(false)
        setShowPluginImport(false)
        setConfirmDeleteId(null)
        setConfirmClearSessions(null)
        setChatPicker(null)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if (selectedBot && isDirty && !saving && !showWizard && !confirmDeleteId && !confirmClearSessions) {
          void handleSaveBotRef.current()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedBot, isDirty, saving, pendingBotId, showWizard, confirmDeleteId, confirmClearSessions])

  useEffect(() => {
    if (activeTab === 'logs' && logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight
    }
  }, [activeTab, snapshot?.logs.length])

  const handleSelectBot = (id: string) => {
    if (saving || id === selectedBot?.config.id) return
    if (isDirty) {
      setPendingBotId(id)
    } else {
      setSelectedBotId(id)
    }
  }

  const closeDiscardDialog = () => {
    discardDialogRef.current?.close()
    setPendingBotId(null)
  }

  const handleCreateBot = async (input: BotCreateInput) => {
    const { bot } = await requestWorker('bots.create', input)
    // Keep the current editor open if it contains a draft.
    if (!isDirty) setSelectedBotId(bot.config.id)
    showToast(t.savedToast)
  }

  const openChatPicker = (target: ChatPickerTarget) => {
    if (!selectedBot) return
    setChatPicker({ botId: selectedBot.config.id, target })
  }

  // A pick is only a draft edit. Picking a group in the merged list is one of
  // the explicit interactions that opts in on Save; picking deny groups never
  // does.
  const handleChatPicked = (chatId: string) => {
    const target = chatPicker?.target
    if (!target) return
    const next = applyChatSelectionToDraft(
      { allowChats: draftAllowChats, denyChats: draftDenyChats },
      target,
      chatId
    )
    if (target === 'allowChats') {
      setDraftAllowChats(next.allowChats)
      setTrustedGroupListEdited(true)
      setTrustedExplicitEdit(true)
    } else {
      setDraftDenyChats(next.denyChats)
    }
    setChatPicker(null)
  }

  // Editing the merged group list is the only action that adopts it as the
  // trusted chat scope and clears a legacy pin.
  const handleAllowChatsInput = (value: string) => {
    setDraftAllowChats(value)
    setTrustedGroupListEdited(true)
    setTrustedExplicitEdit(true)
  }

  const handleTrustedScopeChange = (scope: TrustedNotificationScope) => {
    setDraftTrustedScope(scope)
    setTrustedExplicitEdit(true)
  }

  const senderSuggestion = useMemo(
    () =>
      draftTrustedScope === 'chat'
        ? findVerifiedSenderSuggestionForChats(verifiedSenders, draftAllowChats)
        : null,
    [draftTrustedScope, verifiedSenders, draftAllowChats]
  )

  const handleUseSenderSuggestion = () => {
    if (!senderSuggestion) return
    setDraftAllowUsers((previous) => appendAllowedSender(previous, senderSuggestion.openId))
    setTrustedExplicitEdit(true)
  }

  // No standalone enable toggle: an explicit edit in the merged section plus
  // Save turns it on; loading the page or saving unrelated settings keeps the
  // stored value as-is.
  const trustedSave = useMemo(
    () =>
      resolveTrustedNotificationSave(
        draftBase?.trustedNotifications,
        {
          scope: draftTrustedScope,
          allowChats: draftAllowChats,
          adoptGroupList: trustedGroupListEdited
        },
        trustedExplicitEdit,
        formatIdList(draftBase?.triggers.allowChats ?? [])
      ),
    [
      draftBase,
      draftTrustedScope,
      draftAllowChats,
      trustedGroupListEdited,
      trustedExplicitEdit
    ]
  )

  const handleSaveBot = async () => {
    if (!selectedBot || !isDirty || saving) return
    if (configChanged) {
      setSaveError(t.configChanged)
      return
    }
    if (!draftName.trim() || !draftAppId.trim()) {
      setSaveError(t.errRequired)
      return
    }
    const chatContextMessageLimit = draftChatContextMessageLimit === ''
      ? DEFAULT_CHAT_CONTEXT_MESSAGE_LIMIT
      : Number(draftChatContextMessageLimit)
    if (
      !Number.isInteger(chatContextMessageLimit) ||
      chatContextMessageLimit < 1 ||
      chatContextMessageLimit > MAX_CHAT_CONTEXT_MESSAGE_LIMIT
    ) {
      setSaveError(t.chatContextMessageLimitError)
      return
    }
    // Pre-enable gate: never turn on a `chat` scope with no group. The merged
    // empty list must not silently become `anyGroup`.
    if (
      trustedExplicitEdit &&
      !hasUsableTrustedChatScope(trustedSave.scope ?? 'chat', draftAllowChats, trustedSave.chatId)
    ) {
      setSaveError(t.trustedChatScopeEmptyError)
      return
    }
    setSaveError('')
    setSaving(true)
    try {
      const payload: BotUpdateInput = {
        id: selectedBot.config.id,
        name: draftName.trim(),
        description: draftDesc.trim(),
        domain: draftDomain,
        appId: draftAppId.trim(),
        appSecret: draftAppSecret.trim() || undefined,
        verificationToken: draftVerificationToken.trim() || undefined,
        encryptKey: draftEncryptKey.trim() || undefined,
        systemPrompt: draftSystemPrompt,
        agentId: draftAgentId,
        model: draftModel.trim(),
        environment: draftEnvironment || 'local',
        workspaceId: draftWorkspaceId,
        cwd: draftWorkspaceId ? (selectedWorkspace?.path ?? draftCwd.trim()) : '',
        contextDir: draftContextDir.trim(),
        triggers: {
          replyAllP2P: draftReplyAllP2P,
          groupRequireMention: draftGroupMention,
          whitelistOnly: draftWhitelistOnly,
          allowUsers: parseIdList(draftAllowUsers),
          allowChats: parseIdList(draftAllowChats),
          denyUsers: parseIdList(draftDenyUsers),
          denyChats: parseIdList(draftDenyChats),
          adminUsers: parseIdList(draftAdminUsers)
        },
        trustedNotifications: trustedSave,
        replyFormat: draftReplyFormat,
        reactionEnabled: draftReactionEnabled,
        replyStyle: draftReplyStyle,
        safetyMode: draftSafetyMode,
        timeoutSec: Math.min(
          MAX_TASK_TIMEOUT_SEC,
          Math.max(MIN_TASK_TIMEOUT_SEC, Number(draftTimeoutSec) || DEFAULT_TASK_TIMEOUT_SEC)
        ),
        maxConcurrency: Math.min(10, Math.max(1, Number(draftMaxConcurrency) || 2)),
        maxHistoryTurns: Math.min(50, Math.max(1, Number(draftMaxHistoryTurns) || 10)),
        proactiveAlerts: draftProactiveAlerts,
        autoFetchThreadContext: draftAutoFetchThreadContext,
        chatContextMessageLimit,
        autoArtifactOnLongReply: draftAutoArtifactOnLongReply,
        plugins: draftPlugins
      }
      const { bot } = await requestWorker('bots.update', payload)
      setSnapshot((prev) => prev && ({
        ...prev,
        bots: prev.bots.map((item) =>
          item.config.id === bot.config.id && item.config.updatedAt < bot.config.updatedAt ? bot : item
        )
      }))
      loadDraft(bot.config)
      showToast(t.savedToast)
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }
  handleSaveBotRef.current = handleSaveBot

  const handleDiscard = () => {
    if (selectedConfig) loadDraft(selectedConfig)
  }

  const handleToggleBot = async (bot: BotView) => {
    try {
      await requestWorker('bots.toggle', {
        id: bot.config.id,
        enabled: !bot.config.enabled
      })
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    }
  }

  const handleReconnectBot = async () => {
    if (!selectedBot) return
    try {
      await requestWorker('bots.reconnect', { id: selectedBot.config.id })
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRefreshAgents = async () => {
    setRefreshingAgents(true)
    try {
      const { agents } = await requestWorker('agents.refresh', undefined)
      setSnapshot((prev) => (prev ? { ...prev, agents } : prev))
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    } finally {
      setRefreshingAgents(false)
    }
  }

  const handleTestSelectedBot = async () => {
    if (!selectedBot) return
    setTestingBot(true)
    setBotTestResult(null)
    try {
      const res = await requestWorker('bots.testConnection', {
        domain: draftDomain,
        appId: draftAppId.trim(),
        appSecret: draftAppSecret.trim() || undefined,
        botId: selectedBot.config.id
      })
      setBotTestResult(res)
    } catch (err) {
      setBotTestResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setTestingBot(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!confirmDeleteId) return
    try {
      await requestWorker('bots.delete', { id: confirmDeleteId })
      if (selectedBotId === confirmDeleteId) setSelectedBotId(null)
      setConfirmDeleteId(null)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    }
  }

  const handleConfirmClearSessions = async () => {
    if (!confirmClearSessions) return
    try {
      await requestWorker('sessions.clear', confirmClearSessions)
      setConfirmClearSessions(null)
      showToast(t.savedToast)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    }
  }

  const missingCapabilities = useMemo(() => {
    const caps = snapshot?.capabilities
    if (!caps) return []
    const missing: string[] = []
    if (!caps.hasStorage) missing.push('storage:own')
    if (!caps.hasSecrets) missing.push('secrets:own')
    if (!caps.hasNotifications) missing.push('notifications:show')
    if (!caps.hasWorkspaceRead) missing.push('workspace:read')
    return missing
  }, [snapshot?.capabilities])

  const envWorkspaces = useMemo(() => {
    if (!snapshot) return []
    const targetEnv = draftEnvironment || 'local'
    return snapshot.workspaces.filter((w) => (w.environment || 'local') === targetEnv)
  }, [snapshot, draftEnvironment])

  const selectedWorkspace = useMemo(() => {
    if (!snapshot) return undefined
    const wanted = draftWorkspaceId || (draftEnvironment === 'local' ? snapshot.defaultWorkspaceId : '')
    return envWorkspaces.find((w) => w.id === wanted) ?? snapshot.workspaces.find((w) => w.id === wanted)
  }, [snapshot, envWorkspaces, draftEnvironment, draftWorkspaceId])

  const effectiveAgentId = draftAgentId || selectedWorkspace?.defaultAgentId || ''
  const agentDisplayName = (id: string): string =>
    snapshot?.agents.find((a) => a.id === id)?.displayName ?? id
  const selectedAgentInfo = useMemo(() => {
    if (!snapshot || !effectiveAgentId) return undefined
    return snapshot.agents.find((a) => a.id === effectiveAgentId)
  }, [snapshot, effectiveAgentId])

  const botSessions = useMemo(() => {
    if (!snapshot || !selectedBot) return []
    return snapshot.sessions.filter((s) => s.botId === selectedBot.config.id)
  }, [snapshot, selectedBot])

  const sessionCounts = useMemo(() => {
    const counts = { all: botSessions.length, p2p: 0, group: 0, topic: 0 }
    for (const s of botSessions) {
      if (s.chatType === 'topic') counts.topic += 1
      else if (s.chatType === 'group') counts.group += 1
      else counts.p2p += 1
    }
    return counts
  }, [botSessions])

  const filteredSessions = useMemo(() => {
    if (sessionFilter === 'all') return botSessions
    return botSessions.filter((s) => s.chatType === sessionFilter)
  }, [botSessions, sessionFilter])

  const botTasks = useMemo(() => {
    if (!snapshot || !selectedBot) return []
    return snapshot.recentTasks.filter((x) => x.botId === selectedBot.config.id).slice(0, 10)
  }, [snapshot, selectedBot])

  const filteredLogs = useMemo(() => {
    if (!snapshot) return []
    return snapshot.logs.filter((entry) => {
      if (selectedBot && entry.botId && entry.botId !== selectedBot.config.id) return false
      if (logFilter !== 'all' && entry.level !== logFilter) return false
      return true
    })
  }, [snapshot, selectedBot, logFilter])

  const copyLogs = async () => {
    const text = filteredLogs
      .map(
        (l) =>
          `[${new Date(l.timestamp).toLocaleTimeString()}][${l.level}][${l.scope}] ${l.message}`
      )
      .join('\n')
    try {
      await navigator.clipboard.writeText(text)
      showToast(t.logsCopied)
    } catch {
      showToast('Clipboard unavailable')
    }
  }

  if (loading) {
    return (
      <div class="fab-shell fab-loading-screen">
        <div class="fab-load-track" role="progressbar" aria-label={t.loadingPanel} />
      </div>
    )
  }

  const saveKey =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘S' : 'Ctrl+S'
  const hasBots = !!snapshot && snapshot.bots.length > 0 && !!selectedBot

  const brand = (
    <div class="fab-brand">
      <span class="fab-brand-icon-wrap">
        <img src="./icon.png" width="28" height="28" alt="" />
      </span>
      <div class="fab-brand-text">
        <div class="fab-brand-title">{t.appTitle}</div>
        <div class="fab-brand-sub">{t.appSubtitle}</div>
      </div>
    </div>
  )

  const langButton = (
    <button
      type="button"
      class="fab-btn fab-btn-ghost fab-btn-sm"
      onClick={() => setLocale((l) => (l === 'zh' ? 'en' : 'zh'))}
      title="Switch Language"
    >
      {locale === 'zh' ? 'EN' : '中文'}
    </button>
  )

  return (
    <div class="fab-shell">
      {!hasBots && (
        <header class="fab-topbar">
          {brand}
          {langButton}
        </header>
      )}

      {(snapshot?.capabilities.secretsProtection === 'unavailable' ||
        missingCapabilities.length > 0) && (
        <div class="fab-alert fab-alert-danger fab-alert-banner">
          <strong>{t.capabilityWarningTitle}: </strong>
          {snapshot?.capabilities.secretsProtection === 'unavailable' && (
            <span>{t.secretsUnavailable} </span>
          )}
          {missingCapabilities.length > 0 && (
            <span>
              {t.missingCapsPrefix} {missingCapabilities.join(', ')}
            </span>
          )}
        </div>
      )}

      {loadError && (
        <div class="fab-loading">
          <div class="fab-alert fab-alert-danger">{loadError}</div>
        </div>
      )}

      {snapshot && snapshot.bots.length === 0 && (
        <div class="fab-empty">
          <div class="fab-empty-inner">
            <h1>{t.noBotsTitle}</h1>
            <p>{t.noBotsSubtitle}</p>
            <button
              type="button"
              class="fab-btn fab-btn-primary fab-btn-lg"
              onClick={() => setShowWizard(true)}
            >
              <PlusStrokeIcon />
              {t.startSetup}
            </button>
          </div>
        </div>
      )}

      {hasBots && snapshot && selectedBot && (
        <div class="fab-main">
          <aside class="fab-sidebar" aria-label="Bots">
            <div class="fab-sidebar-brand">{brand}</div>
            <BotListScroll label={t.botListLabel}>
              {snapshot.bots.map((bot) => {
                const isSelected = bot.config.id === selectedBot.config.id
                return (
                  <div key={bot.config.id} class={`fab-bot-row ${isSelected ? 'is-selected' : ''}`}>
                    <button
                      type="button"
                      class="fab-bot-select"
                      aria-current={isSelected ? 'true' : undefined}
                      disabled={saving}
                      onClick={() => handleSelectBot(bot.config.id)}
                    >
                      <span class="fab-avatar" aria-hidden="true">
                        {bot.config.avatarDataUri ? (
                          <img src={bot.config.avatarDataUri} alt="" />
                        ) : (
                          <BotStrokeIcon size={17} />
                        )}
                        <span class={`fab-connection-dot ${bot.runtime.state}`} />
                      </span>
                      <span class="fab-bot-meta">
                        <span class="fab-bot-name">{bot.config.name}</span>
                        <span class="fab-bot-status-line">{statusLabel(bot.runtime.state, t)}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      class="fab-switch"
                      role="switch"
                      aria-checked={bot.config.enabled}
                      aria-label={`${t.botEnabled}: ${bot.config.name}`}
                      disabled={saving}
                      onClick={() => handleToggleBot(bot)}
                    >
                      <span class="fab-switch-thumb" />
                    </button>
                  </div>
                )
              })}
            </BotListScroll>
            <div class="fab-sidebar-foot">
              <button
                type="button"
                class="fab-btn fab-btn-block fab-add-bot"
                aria-label={t.addBot}
                title={t.addBot}
                disabled={saving}
                onClick={() => setShowWizard(true)}
              >
                <PlusStrokeIcon />
                <span class="fab-add-bot-label">{t.addBot}</span>
              </button>
              {langButton}
            </div>
          </aside>

          <section class={`fab-detail${isDirty ? ' has-savebar' : ''}`}>
            <div class="fab-detail-header">
              <div class="fab-detail-title-group">
                <div class="fab-avatar fab-avatar-lg" aria-hidden="true">
                  {selectedBot.config.avatarDataUri ? (
                    <img src={selectedBot.config.avatarDataUri} alt="" />
                  ) : (
                    <BotStrokeIcon size={22} />
                  )}
                  <span class={`fab-connection-dot ${selectedBot.runtime.state}`} />
                </div>
                <div class="fab-detail-title-text">
                  <h2 class="fab-detail-title">{selectedBot.config.name}</h2>
                  <div class="fab-detail-meta">
                    <span class={`fab-connection-label ${selectedBot.runtime.state}`} role="status" title={
                      selectedBot.runtime.state === 'connected' && selectedBot.runtime.connectedAt
                        ? `${t.connectedSince} ${new Date(selectedBot.runtime.connectedAt).toLocaleString()}`
                        : undefined
                    }>
                      {statusLabel(selectedBot.runtime.state, t)}
                    </span>
                    <span class="fab-detail-desc">
                      {selectedBot.config.description ||
                        `${selectedBot.config.domain.toUpperCase()} · ${selectedBot.config.appId}`}
                    </span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                class="fab-btn fab-btn-sm fab-reconnect"
                aria-label={t.reconnect}
                title={t.reconnect}
                disabled={saving}
                onClick={handleReconnectBot}
              >
                <RefreshStrokeIcon />
                <span class="fab-reconnect-label">{t.reconnect}</span>
              </button>
            </div>

            {saveError && <div class="fab-alert fab-alert-danger fab-alert-inline" role="alert">{saveError}</div>}

            <nav class="fab-tabs" role="tablist">
              {(
                [
                  ['overview', t.tabOverview],
                  ['rules', t.tabRules],
                  ['agent', t.tabAgent],
                  ['plugins', t.tabPlugins],
                  ['sessions', `${t.tabSessions} (${botSessions.length})`],
                  ['logs', t.tabLogs]
                ] as [DetailTab, string][]
              ).map(([tabId, label]) => (
                <button
                  key={tabId}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tabId}
                  class={`fab-tab ${activeTab === tabId ? 'is-active' : ''}`}
                  onClick={() => setActiveTab(tabId)}
                >
                  {label}
                </button>
              ))}
            </nav>

            <div class="fab-tab-body" inert={saving} aria-busy={saving}>
              {activeTab === 'overview' && (
                <>
                  {selectedBot.runtime.lastError && (
                    <div class={`fab-alert ${selectedBot.runtime.state === 'error' ? 'fab-alert-danger' : 'fab-alert-warn'}`}>
                      <strong>{statusLabel(selectedBot.runtime.state, t)}: </strong>
                      {selectedBot.runtime.lastError}
                    </div>
                  )}

                  <div class="fab-kpi-grid">
                    <div class="fab-kpi">
                      <div class="fab-kpi-label">{t.todayMessages}</div>
                      <div class="fab-kpi-value">{selectedBot.stats.todayMessages}</div>
                    </div>
                    <div class="fab-kpi">
                      <div class="fab-kpi-label">{t.successRate}</div>
                      <div class="fab-kpi-value">
                        {selectedBot.stats.totalTasks === 0
                          ? '—'
                          : `${Math.round((selectedBot.stats.successTasks / selectedBot.stats.totalTasks) * 100)}%`}
                      </div>
                    </div>
                    <div class="fab-kpi">
                      <div class="fab-kpi-label">{t.avgDuration}</div>
                      <div class="fab-kpi-value">
                        {selectedBot.stats.totalTasks === 0
                          ? '—'
                          : `${(selectedBot.stats.avgDurationMs / 1000).toFixed(1)}s`}
                      </div>
                    </div>
                    <div class="fab-kpi">
                      <div class="fab-kpi-label">{t.activeTasks}</div>
                      <div class="fab-kpi-value">{selectedBot.runtime.activeTasks}</div>
                    </div>
                  </div>

                  <div class="fab-card">
                    <div class="fab-card-header">
                      <h3 class="fab-card-title">{t.recentTasks}</h3>
                      {botTasks.length > 0 && (
                        <button
                          type="button"
                          class="fab-btn fab-btn-ghost fab-btn-sm"
                          onClick={async () => {
                            await requestWorker('history.clear', {
                              botId: selectedBot.config.id
                            })
                            setSnapshot((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    recentTasks: prev.recentTasks.filter(
                                      (x) => x.botId !== selectedBot.config.id
                                    )
                                  }
                                : prev
                            )
                          }}
                        >
                          {t.clearTasks}
                        </button>
                      )}
                    </div>
                    {botTasks.length === 0 ? (
                      <div class="fab-empty-inline">{t.noTasksYet}</div>
                    ) : (
                      <div class="fab-task-list">
                        {botTasks.map((task) => (
                          <div key={task.id} class="fab-task-row">
                            <span class={`fab-task-dot ${task.status}`} />
                            <div class="fab-task-main">
                              <div class="fab-task-title">{task.promptPreview}</div>
                              <div
                                class="fab-task-meta"
                                title={task.errorSummary ? task.errorSummary : undefined}
                              >
                                {new Date(task.createdAt).toLocaleTimeString()} ·{' '}
                                {chatTypeLabel(task.chatType, t)}
                                {task.threadId ? ` (${task.threadId.slice(-6)})` : ''}
                                {task.errorSummary ? ` · ${task.errorSummary}` : ''}
                              </div>
                            </div>
                            <span class="fab-badge">
                              {task.status} · {(task.durationMs / 1000).toFixed(1)}s
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <details class="fab-details">
                    <summary class="fab-details-summary">
                      <span class="fab-details-chevron" aria-hidden="true" />
                      <span class="fab-card-title">{t.credentialsSection}</span>
                    </summary>
                    <div class="fab-details-body fab-stack">
                    <div class="fab-field-row">
                      <div class="fab-field">
                        <label class="fab-label">{t.botName}</label>
                        <input
                          class="fab-input"
                          value={draftName}
                          onInput={(e) => setDraftName(e.currentTarget.value)}
                        />
                      </div>
                      <div class="fab-field">
                        <label class="fab-label">{t.domain}</label>
                        <select
                          class="fab-select"
                          value={draftDomain}
                          onChange={(e) => setDraftDomain(e.currentTarget.value as FeishuDomain)}
                        >
                          <option value="feishu">{t.domainFeishu}</option>
                          <option value="lark">{t.domainLark}</option>
                        </select>
                      </div>
                    </div>

                    <div class="fab-field">
                      <label class="fab-label">{t.botDesc}</label>
                      <input
                        class="fab-input"
                        value={draftDesc}
                        placeholder={t.botDescPlaceholder}
                        onInput={(e) => setDraftDesc(e.currentTarget.value)}
                      />
                    </div>

                    <div class="fab-field-row">
                      <div class="fab-field">
                        <label class="fab-label-nowrap">{t.appId}</label>
                        <input
                          class="fab-input"
                          value={draftAppId}
                          onInput={(e) => setDraftAppId(e.currentTarget.value)}
                        />
                      </div>
                      <div class="fab-field">
                        <label class="fab-label-nowrap">{t.appSecret}</label>
                        <input
                          class="fab-input"
                          type="password"
                          value={draftAppSecret}
                          placeholder={
                            selectedBot.secrets.hasAppSecret
                              ? `************ (${selectedBot.secrets.appSecretMasked})`
                              : t.appSecretPlaceholderNew
                          }
                          onInput={(e) => setDraftAppSecret(e.currentTarget.value)}
                        />
                      </div>
                    </div>

                    <div class="fab-field-row">
                      <div class="fab-field">
                        <label class="fab-label-nowrap">{t.verificationToken}</label>
                        <input
                          class="fab-input"
                          type="password"
                          value={draftVerificationToken}
                          placeholder={
                            selectedBot.secrets.hasVerificationToken
                              ? `************ (${selectedBot.secrets.verificationTokenMasked})`
                              : t.appSecretPlaceholderKeep
                          }
                          onInput={(e) => setDraftVerificationToken(e.currentTarget.value)}
                        />
                      </div>
                      <div class="fab-field">
                        <label class="fab-label-nowrap">{t.encryptKey}</label>
                        <input
                          class="fab-input"
                          type="password"
                          value={draftEncryptKey}
                          placeholder={
                            selectedBot.secrets.hasEncryptKey
                              ? `************ (${selectedBot.secrets.encryptKeyMasked})`
                              : t.appSecretPlaceholderKeep
                          }
                          onInput={(e) => setDraftEncryptKey(e.currentTarget.value)}
                        />
                      </div>
                    </div>

                    {botTestResult && (
                      <div class={`fab-alert ${botTestResult.ok ? '' : 'fab-alert-danger'}`}>
                        {botTestResult.ok
                          ? `${t.testSuccess}: ${botTestResult.botName ?? ''}`
                          : `${t.testFailed}: ${botTestResult.error ?? ''}`}
                      </div>
                    )}

                      <div class="fab-row-between">
                        <button
                          type="button"
                          class="fab-btn fab-btn-sm"
                          disabled={testingBot}
                          onClick={handleTestSelectedBot}
                        >
                          {testingBot ? t.testing : t.testConnection}
                        </button>
                      </div>
                    </div>
                  </details>

                  <div class="fab-danger-zone">
                    <div class="fab-danger-text">
                      <div class="fab-danger-title">{t.dangerZone}</div>
                      <div class="fab-hint">{t.deleteConfirmDesc}</div>
                    </div>
                    <button
                      type="button"
                      class="fab-btn fab-btn-danger fab-btn-sm"
                      onClick={() => setConfirmDeleteId(selectedBot.config.id)}
                    >
                      {t.deleteBot}
                    </button>
                  </div>
                </>
              )}

              {activeTab === 'rules' && (
                <>
                <div class="fab-card">
                  <div class="fab-card-header">
                    <h3 class="fab-card-title">{t.systemPrompt}</h3>
                  </div>
                  <textarea
                    class="fab-textarea"
                    style="min-height: 260px;"
                    value={draftSystemPrompt}
                    placeholder={t.systemPromptPlaceholder}
                    onInput={(e) => setDraftSystemPrompt(e.currentTarget.value)}
                  />
                  <span class="fab-hint">{t.systemPromptHint}</span>
                </div>

                <div class="fab-card">
                  <div class="fab-card-header">
                    <h3 class="fab-card-title">{t.contextSection}</h3>
                  </div>
                  <div class="fab-field">
                    <label class="fab-label">{t.contextDir}</label>
                    <input
                      class="fab-input"
                      value={draftContextDir}
                      placeholder={t.contextDirPlaceholder}
                      onInput={(e) => setDraftContextDir(e.currentTarget.value)}
                    />
                    <span class="fab-hint">{t.contextDirHint}</span>
                  </div>
                </div>
                </>
              )}

              {activeTab === 'agent' && (
                <>
                  <div class="fab-alert fab-alert-warn">{t.safetyRiskBanner}</div>

                  <div class="fab-card">
                    <div class="fab-card-header">
                      <h3 class="fab-card-title">{t.agentSection}</h3>
                      <button
                        type="button"
                        class="fab-btn fab-btn-sm"
                        disabled={refreshingAgents}
                        onClick={handleRefreshAgents}
                      >
                        {refreshingAgents ? t.testing : t.refreshAgents}
                      </button>
                    </div>

                    <div class="fab-field">
                      <label class="fab-label">{t.environmentLabel}</label>
                      <select
                        class="fab-select"
                        value={draftEnvironment}
                        onChange={(e) => {
                          const nextEnv = e.currentTarget.value || 'local'
                          setDraftEnvironment(nextEnv)
                          const nextList = snapshot.workspaces.filter(
                            (w) => (w.environment || 'local') === nextEnv
                          )
                          const first = nextList.find((w) => w.isActive) ?? nextList[0]
                          setDraftWorkspaceId(first?.id ?? '')
                          setDraftCwd(first?.path ?? '')
                          setDraftAgentId('')
                        }}
                      >
                        {(snapshot.environments?.length
                          ? snapshot.environments
                          : [{ id: 'local', name: 'local', kind: 'local' as const, connected: true }]
                        ).map((env) => (
                          <option key={env.id} value={env.id}>
                            {env.id === 'local'
                              ? t.environmentLocal
                              : `${env.name} (${env.kind === 'ssh' ? t.environmentSsh : t.environmentRemote} · ${env.connected ? t.environmentConnected : t.environmentOffline})`}
                          </option>
                        ))}
                      </select>
                      <span class="fab-hint">{t.environmentHint}</span>
                    </div>

                    <div class="fab-field">
                      <label class="fab-label" for="fab-bot-workspace">{t.workspaceLabel}</label>
                      {envWorkspaces.length === 0 ? (
                        <div class="fab-hint">{t.noWorkspacesDetected}</div>
                      ) : (
                        <WorkspaceSelect
                          id="fab-bot-workspace"
                          workspaces={envWorkspaces}
                          value={draftWorkspaceId}
                          t={t}
                          onChange={(id) => {
                            setDraftWorkspaceId(id)
                            // A bound workspace inherits its own harness by default.
                            if (id) setDraftAgentId('')
                            const ws = envWorkspaces.find((w) => w.id === id)
                            setDraftCwd(ws?.path ?? '')
                          }}
                        />
                      )}
                      {draftWorkspaceId && selectedWorkspace ? (
                        <div class="fab-hint" style="margin-top: 6px;">
                          <div>
                            {t.workspacePath}: <code>{selectedWorkspace.path}</code>
                          </div>
                          <div>
                            {t.workspaceDefaultAgent}:{' '}
                            {selectedWorkspace.defaultAgentId
                              ? agentDisplayName(selectedWorkspace.defaultAgentId)
                              : t.workspaceAgentUnknown}
                          </div>
                          <div>{t.workspaceInheritHint}</div>
                        </div>
                      ) : (
                        <div class="fab-hint" style="margin-top: 6px;">
                          <div>{t.followActiveWorkspaceHint}</div>
                          {selectedWorkspace && (
                            <div>
                              {t.workspacePath}: <code>{selectedWorkspace.path}</code>
                              {' · '}
                              {t.workspaceDefaultAgent}:{' '}
                              {selectedWorkspace.defaultAgentId
                                ? agentDisplayName(selectedWorkspace.defaultAgentId)
                                : t.workspaceAgentUnknown}
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    <div class="fab-field">
                      <label class="fab-label">{t.selectedAgent}</label>
                      {snapshot.agents.length === 0 ? (
                        <div class="fab-hint">{t.noAgentsDetected}</div>
                      ) : (
                        <select
                          class="fab-select"
                          value={draftAgentId}
                          onChange={(e) => setDraftAgentId(e.currentTarget.value)}
                        >
                          <option value="">
                            {t.followWorkspaceAgent}
                            {selectedWorkspace?.defaultAgentId
                              ? ` (${agentDisplayName(selectedWorkspace.defaultAgentId)})`
                              : ''}
                          </option>
                          {snapshot.agents.map((ag) => (
                            <option key={ag.id} value={ag.id} disabled={!ag.available}>
                              {ag.displayName} —{' '}
                              {ag.available
                                ? `${t.agentAvailable}${ag.version ? ` (${ag.version})` : ''}`
                                : `${t.agentUnavailable}${ag.reason ? `: ${ag.reason}` : ''}`}
                            </option>
                          ))}
                        </select>
                      )}
                      <span class="fab-hint">{t.followWorkspaceAgentHint}</span>
                    </div>

                    <div class="fab-field">
                      <label class="fab-label">{t.modelLabel}</label>
                      <input
                        class="fab-input"
                        value={draftModel}
                        placeholder={t.modelPlaceholder}
                        onInput={(e) => setDraftModel(e.currentTarget.value)}
                      />
                      <span class="fab-hint">{t.modelHint}</span>
                    </div>

                    {selectedAgentInfo && (
                      <div class="fab-alert">
                        <strong>{t.agentLimitationLabel}: </strong>
                        <span>
                          {selectedAgentInfo.capabilities.supportsReadOnly
                            ? `${t.agentReadOnlySupported} (${selectedAgentInfo.capabilities.readOnlyMechanism ?? ''})`
                            : t.agentReadOnlyUnsupported}
                        </span>
                        {selectedAgentInfo.capabilities.limitationNote && (
                          <div class="fab-hint" style="margin-top: 4px;">
                            {selectedAgentInfo.capabilities.limitationNote}
                          </div>
                        )}
                      </div>
                    )}

                    <fieldset class="fab-field fab-safety-field">
                      <legend class="fab-label">{t.safetySection}</legend>
                      <div class="fab-choice-grid fab-choice-grid-3">
                        {(
                          [
                            ['confirm', t.safetyConfirm, t.safetyConfirmDesc],
                            ['read-only', t.safetyReadOnly, t.safetyReadOnlyDesc],
                            ['full', t.safetyFull, t.safetyFullDesc]
                          ] as [SafetyMode, string, string][]
                        ).map(([mode, label, desc]) => (
                          <label key={mode} class="fab-safety-option">
                            <input
                              class="fab-sr-only"
                              type="radio"
                              name="fab-safety-mode"
                              value={mode}
                              checked={draftSafetyMode === mode}
                              aria-labelledby={`fab-safety-title-${mode}`}
                              aria-describedby={`fab-safety-desc-${mode}`}
                              onChange={() => setDraftSafetyMode(mode)}
                            />
                            <span class={`fab-choice-card ${mode === 'full' ? 'is-risky' : ''}`}>
                              <span class="fab-choice-heading">
                                <span class="fab-choice-title" id={`fab-safety-title-${mode}`}>{label}</span>
                                <span class="fab-choice-check" aria-hidden="true"><CheckStrokeIcon /></span>
                              </span>
                              <span class="fab-choice-desc" id={`fab-safety-desc-${mode}`}>{desc}</span>
                            </span>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  </div>

                  <div class="fab-card">
                    <div class="fab-card-header">
                      <h3 class="fab-card-title">{t.triggerSection}</h3>
                    </div>

                    <div class="fab-setting-list">
                      <CheckboxRow
                        checked={draftReplyAllP2P}
                        onChange={setDraftReplyAllP2P}
                        label={t.replyAllP2P}
                        hint={t.replyAllP2PHint}
                      />
                      <CheckboxRow
                        checked={draftGroupMention}
                        onChange={setDraftGroupMention}
                        label={t.groupRequireMention}
                        hint={t.groupRequireMentionHint}
                      />
                      <CheckboxRow
                        checked={draftWhitelistOnly}
                        onChange={setDraftWhitelistOnly}
                        label={t.whitelistOnly}
                        hint={t.whitelistOnlyHint}
                      />
                    </div>

                    <ListsSection
                      allowUsers={draftAllowUsers}
                      allowChats={draftAllowChats}
                      denyUsers={draftDenyUsers}
                      denyChats={draftDenyChats}
                      adminUsers={draftAdminUsers}
                      onAllowUsersInput={setDraftAllowUsers}
                      onAllowChatsInput={handleAllowChatsInput}
                      onDenyUsersInput={setDraftDenyUsers}
                      onDenyChatsInput={setDraftDenyChats}
                      onAdminUsersInput={setDraftAdminUsers}
                      onPickAllowChats={() => openChatPicker('allowChats')}
                      onPickDenyChats={() => openChatPicker('denyChats')}
                      trustedScope={draftTrustedScope}
                      legacyTrustedChatId={trustedSave.chatId}
                      onTrustedScopeChange={handleTrustedScopeChange}
                      senderSuggestion={senderSuggestion}
                      senderAlreadyAllowed={
                        !!senderSuggestion &&
                        isAllowedSenderInList(draftAllowUsers, senderSuggestion.openId)
                      }
                      onUseSenderSuggestion={handleUseSenderSuggestion}
                      t={t}
                    />
                  </div>

                  <div class="fab-card">
                    <div class="fab-card-header">
                      <h3 class="fab-card-title">{t.replySection}</h3>
                    </div>
                    <div class="fab-field">
                      <label class="fab-label">{t.replyFormat}</label>
                      <select
                        class="fab-select"
                        value={draftReplyFormat}
                        onChange={(e) => setDraftReplyFormat(e.currentTarget.value as ReplyFormat)}
                      >
                        <option value="card">{t.replyFormatCard}</option>
                        <option value="markdown">{t.replyFormatMarkdown}</option>
                        <option value="text">{t.replyFormatText}</option>
                      </select>
                      <span class="fab-hint">{t.replyFormatHint}</span>
                    </div>
                    <div class="fab-setting-list">
                      <CheckboxRow
                        checked={draftReactionEnabled}
                        onChange={setDraftReactionEnabled}
                        label={t.reactionEnabled}
                        hint={t.reactionEnabledHint}
                      />
                    </div>
                    <div class="fab-field-row">
                      {draftReplyFormat === 'card' && (
                        <div class="fab-field">
                          <label class="fab-label">{t.replyStyle}</label>
                          <select
                            class="fab-select"
                            value={draftReplyStyle}
                            onChange={(e) => setDraftReplyStyle(e.currentTarget.value as ReplyStyle)}
                          >
                            <option value="stream">{t.replyStream}</option>
                            <option value="once">{t.replyOnce}</option>
                          </select>
                          <span class="fab-hint">{t.replyStyleHint}</span>
                        </div>
                      )}
                      <div class="fab-field">
                        <label class="fab-label">{t.timeoutSec}</label>
                        <input
                          class="fab-input"
                          type="number"
                          min={MIN_TASK_TIMEOUT_SEC}
                          max={MAX_TASK_TIMEOUT_SEC}
                          value={draftTimeoutSec}
                          onInput={(e) => setDraftTimeoutSec(Number(e.currentTarget.value))}
                        />
                        <span class="fab-hint">{t.timeoutSecHint}</span>
                      </div>
                    </div>
                    <div class="fab-field-row">
                      <div class="fab-field">
                        <label class="fab-label">{t.maxConcurrency}</label>
                        <input
                          class="fab-input"
                          type="number"
                          min={1}
                          max={10}
                          value={draftMaxConcurrency}
                          onInput={(e) => setDraftMaxConcurrency(Number(e.currentTarget.value))}
                        />
                      </div>
                      <div class="fab-field">
                        <label class="fab-label">{t.maxHistoryTurns}</label>
                        <input
                          class="fab-input"
                          type="number"
                          min={1}
                          max={50}
                          value={draftMaxHistoryTurns}
                          onInput={(e) => setDraftMaxHistoryTurns(Number(e.currentTarget.value))}
                        />
                      </div>
                    </div>
                  </div>

                  <details class="fab-details">
                    <summary class="fab-details-summary">
                      <span class="fab-details-chevron" aria-hidden="true" />
                      <span class="fab-card-title">{t.advancedSection}</span>
                    </summary>
                    <div class="fab-details-body">
                      <div class="fab-setting-list">
                        <CheckboxRow
                          checked={draftProactiveAlerts}
                          onChange={setDraftProactiveAlerts}
                          label={t.proactiveAlerts}
                          hint={t.proactiveAlertsHint}
                        />
                        <div class="fab-chat-context-row">
                          <CheckboxRow
                            checked={draftAutoFetchThreadContext}
                            onChange={setDraftAutoFetchThreadContext}
                            label={t.autoFetchThreadContext}
                            hint={t.autoFetchThreadContextHint}
                          />
                          <input
                            class="fab-input fab-chat-context-limit"
                            type="number"
                            min={1}
                            max={MAX_CHAT_CONTEXT_MESSAGE_LIMIT}
                            step={1}
                            aria-label={t.chatContextMessageLimit}
                            title={t.chatContextMessageLimit}
                            placeholder={String(DEFAULT_CHAT_CONTEXT_MESSAGE_LIMIT)}
                            value={draftChatContextMessageLimit}
                            onInput={(e) => setDraftChatContextMessageLimit(e.currentTarget.value)}
                          />
                        </div>
                        <CheckboxRow
                          checked={draftAutoArtifactOnLongReply}
                          onChange={setDraftAutoArtifactOnLongReply}
                          label={t.autoArtifactOnLongReply}
                          hint={t.autoArtifactOnLongReplyHint}
                        />
                      </div>
                    </div>
                  </details>
                </>
              )}

              {activeTab === 'plugins' && (
                <PluginsTab
                  plugins={snapshot.plugins ?? []}
                  settings={draftPlugins}
                  onChange={setDraftPlugins}
                  onPluginsChanged={(plugins) =>
                    setSnapshot((prev) => (prev ? { ...prev, plugins } : prev))
                  }
                  onOpenDocs={() => setShowPluginDocs(true)}
                  onOpenImport={() => setShowPluginImport(true)}
                  notify={showToast}
                  locale={locale}
                  t={t}
                />
              )}

              {activeTab === 'sessions' && (
                <div class="fab-card">
                  <div class="fab-card-header" style="gap: 10px;">
                    <h3 class="fab-card-title">{t.tabSessions}</h3>
                    <button
                      type="button"
                      class="fab-btn fab-btn-danger fab-btn-sm"
                      disabled={botSessions.length === 0}
                      onClick={() => setConfirmClearSessions({ botId: selectedBot.config.id })}
                    >
                      {t.clearAllSessions}
                    </button>
                  </div>

                  {botSessions.length > 0 && (
                    <ScrollRow>
                      {(
                        [
                          ['all', `${t.sessionsAll} (${sessionCounts.all})`],
                          ['p2p', `${t.chatTypeP2P} (${sessionCounts.p2p})`],
                          ['group', `${t.chatTypeGroup} (${sessionCounts.group})`],
                          ['topic', `${t.chatTypeTopic} (${sessionCounts.topic})`]
                        ] as const
                      ).map(([kind, label]) => (
                        <button
                          key={kind}
                          type="button"
                          class={`fab-btn fab-btn-sm ${sessionFilter === kind ? 'fab-btn-primary' : ''}`}
                          onClick={() => setSessionFilter(kind)}
                        >
                          {label}
                        </button>
                      ))}
                    </ScrollRow>
                  )}

                  {botSessions.length === 0 ? (
                    <div class="fab-hint">{t.sessionsEmpty}</div>
                  ) : filteredSessions.length === 0 ? (
                    <div class="fab-hint">{t.sessionsEmptyFiltered}</div>
                  ) : (
                    <div class="fab-session-list">
                      {filteredSessions.map((sess) => (
                        <div
                          key={`${sess.botId}:${sess.sessionKey}`}
                          class="fab-session-card"
                        >
                          <div class="fab-row-between">
                            <div class="fab-scroll-row" style="min-width: 0;">
                              <span class="fab-badge">
                                {chatTypeLabel(sess.chatType, t)}
                              </span>
                              <strong class="fab-session-id" title={sess.sessionKey}>
                                {sessionPrimaryTitle(sess)}
                              </strong>
                              <span class="fab-badge">
                                {Math.floor(sess.turns.length / 2)} {t.turnsCount}
                              </span>
                              {sess.paused && (
                                <span class="fab-badge fab-badge-danger">{t.sessionPaused}</span>
                              )}
                              {sess.orcaSessionId && (
                                <span class="fab-badge">
                                  Orca: {sess.orcaSessionId.slice(0, 8)}
                                </span>
                              )}
                              {sess.agentIdOverride && (
                                <span class="fab-badge">
                                  {t.sessionAgentOverride}: {sess.agentIdOverride}
                                </span>
                              )}
                              {sess.modelOverride && (
                                <span class="fab-badge">
                                  Model: {sess.modelOverride}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              class="fab-btn fab-btn-sm"
                              onClick={() =>
                                setConfirmClearSessions({
                                  botId: selectedBot.config.id,
                                  sessionKey: sess.sessionKey
                                })
                              }
                            >
                              {t.clearSession}
                            </button>
                          </div>
                          <SessionTarget
                            botId={sess.botId}
                            sessionKey={sess.sessionKey}
                            t={t}
                            notify={showToast}
                          />
                          <div class="fab-session-meta">
                            {sess.chatType === 'topic' && sess.chatId && (
                              <span>
                                {t.sessionFromGroup}: {sess.chatId} ·{' '}
                              </span>
                            )}
                            <span>
                              {t.lastActive}: {new Date(sess.updatedAt).toLocaleString()}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeTab === 'logs' && (
                <div class="fab-card">
                  <div class="fab-card-header" style="gap: 10px;">
                    <ScrollRow>
                      {(['all', 'info', 'warn', 'error'] as const).map((lvl) => (
                        <button
                          key={lvl}
                          type="button"
                          class={`fab-btn fab-btn-sm ${logFilter === lvl ? 'fab-btn-primary' : ''}`}
                          onClick={() => setLogFilter(lvl)}
                        >
                          {lvl === 'all' ? t.logsAll : lvl.toUpperCase()}
                        </button>
                      ))}
                    </ScrollRow>
                    <div class="fab-row-end" style="flex-shrink: 0;">
                      <button type="button" class="fab-btn fab-btn-sm" onClick={copyLogs}>
                        {t.logsCopy}
                      </button>
                      <button
                        type="button"
                        class="fab-btn fab-btn-sm"
                        onClick={async () => {
                          await requestWorker('logs.clear', {
                            botId: selectedBot.config.id
                          })
                          setSnapshot((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  logs: prev.logs.filter((l) => l.botId !== selectedBot.config.id)
                                }
                              : prev
                          )
                        }}
                      >
                        {t.logsClear}
                      </button>
                    </div>
                  </div>

                  <div class="fab-log-box" ref={logBoxRef}>
                    {filteredLogs.length === 0 ? (
                      <div class="fab-hint">{t.logsEmpty}</div>
                    ) : (
                      filteredLogs.map((entry) => (
                        <div
                          key={entry.id}
                          class={`fab-log-line fab-log-level-${entry.level}`}
                        >
                          <span class="fab-log-time">
                            {new Date(entry.timestamp).toLocaleTimeString()}
                          </span>
                          <span>
                            [{entry.level.toUpperCase()}][{entry.scope}] {entry.message}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            {isDirty && (
              <div class="fab-savebar">
                <span class="fab-savebar-text" role="status">
                  {saving ? t.saving : t.unsavedChanges}
                </span>
                <div class="fab-savebar-actions">
                  <button
                    type="button"
                    class="fab-btn fab-btn-ghost fab-btn-sm"
                    disabled={saving}
                    onClick={handleDiscard}
                  >
                    {t.discard}
                  </button>
                  <button
                    type="button"
                    class="fab-btn fab-btn-primary fab-btn-sm"
                    disabled={saving}
                    aria-keyshortcuts={saveKey === '⌘S' ? 'Meta+S' : 'Control+S'}
                    onClick={handleSaveBot}
                  >
                    <CheckStrokeIcon size={14} />
                    {t.save}
                    <kbd class="fab-kbd" aria-hidden="true">{saveKey}</kbd>
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {chatPicker && selectedBot && selectedBot.config.id === chatPicker.botId && (
        <ChatPicker
          botId={chatPicker.botId}
          botName={selectedBot.config.name}
          target={chatPicker.target}
          selectedChatId={
            chatPicker.target === 'allowChats'
              ? parseChatIdList(draftAllowChats)[0]
              : undefined
          }
          t={t}
          onClose={() => setChatPicker(null)}
          onSelect={handleChatPicked}
          onVerifiedSenders={setVerifiedSenders}
        />
      )}

      {showWizard && (
        <AddBotWizard
          t={t}
          locale={locale}
          agents={snapshot?.agents ?? []}
          environments={snapshot?.environments ?? []}
          workspaces={snapshot?.workspaces ?? []}
          defaultWorkspaceId={snapshot?.defaultWorkspaceId ?? ''}
          defaultCwd={snapshot?.defaultCwd ?? ''}
          onClose={() => setShowWizard(false)}
          onTest={(input) => requestWorker('bots.testConnection', input)}
          onCreate={handleCreateBot}
        />
      )}

      {showPluginDocs && (
        <PluginDocsModal
          onClose={() => setShowPluginDocs(false)}
          notify={showToast}
          locale={locale}
          t={t}
        />
      )}

      {showPluginImport && (
        <PluginImportModal
          onClose={() => setShowPluginImport(false)}
          onImported={(plugins) => setSnapshot((prev) => (prev ? { ...prev, plugins } : prev))}
          notify={showToast}
          locale={locale}
          t={t}
        />
      )}

      {pendingBotId && (
        <dialog
          ref={discardDialogRef}
          class="fab-modal fab-discard-dialog"
          aria-labelledby="fab-discard-title"
          aria-describedby="fab-discard-desc"
          onCancel={(e) => {
            e.preventDefault()
            closeDiscardDialog()
          }}
        >
          <strong id="fab-discard-title">{t.switchBotTitle}</strong>
          <div class="fab-hint" id="fab-discard-desc">{t.switchBotDesc}</div>
          <div class="fab-row-end">
            <button type="button" class="fab-btn" onClick={closeDiscardDialog}>
              {t.cancel}
            </button>
            <button
              type="button"
              class="fab-btn fab-btn-danger"
              onClick={() => {
                if (snapshot?.bots.some((bot) => bot.config.id === pendingBotId)) {
                  setSelectedBotId(pendingBotId)
                }
                closeDiscardDialog()
              }}
            >
              {t.discardAndSwitch}
            </button>
          </div>
        </dialog>
      )}

      {confirmDeleteId && (
        <div class="fab-modal-backdrop" role="dialog" aria-modal="true">
          <div class="fab-modal" style="max-width: 380px;">
            <strong>{t.deleteConfirmTitle}</strong>
            <div class="fab-hint">{t.deleteConfirmDesc}</div>
            <div class="fab-row-end">
              <button type="button" class="fab-btn" onClick={() => setConfirmDeleteId(null)}>
                {t.cancel}
              </button>
              <button type="button" class="fab-btn fab-btn-danger" onClick={handleConfirmDelete}>
                {t.confirmDelete}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmClearSessions && (
        <div class="fab-modal-backdrop" role="dialog" aria-modal="true">
          <div class="fab-modal" style="max-width: 380px;">
            <strong>{t.clearSessionsConfirmTitle}</strong>
            <div class="fab-hint">{t.clearSessionsConfirmDesc}</div>
            <div class="fab-row-end">
              <button
                type="button"
                class="fab-btn"
                onClick={() => setConfirmClearSessions(null)}
              >
                {t.cancel}
              </button>
              <button
                type="button"
                class="fab-btn fab-btn-danger"
                onClick={handleConfirmClearSessions}
              >
                {t.confirmClear}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div class="fab-toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  )
}
