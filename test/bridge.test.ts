import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  extractTextFromContent,
  parseFeishuMessageEvent
} from '../src/worker/feishu/messageParser.ts'
import { MessageDeduper } from '../src/worker/feishu/dedupe.ts'
import { MessagePipeline } from '../src/worker/pipeline.ts'
import {
  evaluateTriggerRules,
  isBotAdmin,
  parseBuiltinCommand
} from '../src/worker/rules/ruleEngine.ts'
import { makeSessionKey, SessionStore } from '../src/worker/session/sessionStore.ts'
import { buildAugmentedEnv, spawnCli } from '../src/worker/agents/cliRunner.ts'
import { resolveLinuxOrcaCliPath, resolveOrcaBinary } from '../src/worker/agents/orcaSessionRunner.ts'
import { extractAiFollowUps } from '../src/worker/feishu/followUp.ts'
import { buildConfirmCard, buildReplyCard } from '../src/worker/feishu/cardBuilder.ts'
import { validateBotCreateInput, ValidationError } from '../src/shared/validation.ts'
import { DEFAULT_TRIGGER_RULES, type BotConfig } from '../src/shared/types.ts'

function makeBot(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: 'bot-1',
    name: 'DevBot',
    description: '',
    botOpenId: 'ou_bot_123',
    domain: 'feishu',
    appId: 'cli_test123',
    enabled: true,
    systemPrompt: '',
    agentId: 'claude',
    model: '',
    environment: 'local',
    workspaceId: '',
    cwd: '/tmp',
    contextDir: '',
    triggers: { ...DEFAULT_TRIGGER_RULES, ...(overrides.triggers ?? {}) },
    replyFormat: 'card',
    reactionEnabled: true,
    proactiveAlerts: true,
    autoFetchThreadContext: true,
    autoArtifactOnLongReply: true,
    replyStyle: 'stream',
    safetyMode: 'confirm',
    timeoutSec: 60,
    maxConcurrency: 2,
    maxHistoryTurns: 3,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

describe('Feishu mention routing', () => {
  async function receiveMention({
    chatType = 'topic',
    threadId,
    messageId = 'om_mention',
    text = '@_user_1',
    mentionsBot = true,
    knownSessionKey,
    includeHistory = true,
    autoFetchThreadContext = true
  }: {
    chatType?: 'group' | 'topic' | 'p2p'
    threadId?: string
    messageId?: string
    text?: string
    mentionsBot?: boolean
    knownSessionKey?: string
    includeHistory?: boolean
    autoFetchThreadContext?: boolean
  } = {}) {
    const bot = makeBot({
      autoFetchThreadContext,
      triggers: { ...DEFAULT_TRIGGER_RULES, allowUsers: ['ou_member'] }
    })
    const parsed = parseFeishuMessageEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_member' } },
      message: {
        message_id: messageId,
        chat_id: 'oc_team',
        chat_type: chatType,
        root_id: 'om_root',
        thread_id: threadId,
        content: JSON.stringify({ text }),
        mentions: mentionsBot ? [{ key: '@_user_1', id: { open_id: bot.botOpenId }, name: bot.name }] : []
      }
    }, bot.botOpenId)
    assert.ok(parsed)

    const requests: string[] = []
    const replies: Array<{ path: { message_id: string }; data: { content: string; reply_in_thread?: boolean } }> = []
    const dispatched: Array<{
      prompt: string
      recentChatContext?: string
      chatType: string
      threadId?: string
      sessionKey: string
      replyToMessageId: string
    }> = []
    const pipeline = new MessagePipeline({
      orca: { panels: { post: () => undefined } },
      botStore: { recordMessageReceived: async () => undefined },
      sessions: { get: (_botId: string, key: string) => key === knownSessionKey ? { key } : undefined },
      logs: { info: () => undefined }
    } as unknown as ConstructorParameters<typeof MessagePipeline>[0])
    Object.assign(pipeline, {
      dispatchPrompt: async (params: typeof dispatched[number]) => { dispatched.push(params) }
    })

    const message = (messageId: string, text: string, topicId = 'omt_topic') => ({
      message_id: messageId,
      chat_id: 'oc_team',
      thread_id: topicId,
      msg_type: 'text',
      body: { content: JSON.stringify({ text }) }
    })
    const api = {
      get: async ({ path }: { path: { message_id: string } }) => {
        requests.push(`get:${path.message_id}`)
        return includeHistory
          ? { data: { items: [message('om_root', '首帖：导入 CSV 支持分号')] } }
          : { code: 230002 }
      },
      list: async ({ params }: { params: { container_id_type: string; container_id: string } }) => {
        requests.push(`list:${params.container_id_type}:${params.container_id}`)
        return includeHistory
          ? { data: { items: [
              message('om_mention', '@_user_1'),
              message('om_older_mention', '@_user_2'),
              message('om_detail', '补充：引号内的分号要保留'),
              message('om_other', '另一个话题', 'omt_other')
            ] } }
          : { code: 230002 }
      },
      reply: async (reply: typeof replies[number]) => {
        replies.push(reply)
        return { data: { message_id: 'om_reply' } }
      }
    }
    const client = { im: { v1: { message: api } } } as unknown as Parameters<MessagePipeline['handleIncomingMessage']>[1]
    await pipeline.handleIncomingMessage(bot, client, parsed)
    return { requests, replies, dispatched }
  }

  it('loads the root and replies when the user only @mentions the bot in a topic', async () => {
    const { requests, replies, dispatched } = await receiveMention()
    assert.deepEqual(requests, ['get:om_root', 'list:thread:omt_topic'])
    assert.deepEqual(replies, [])
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0]?.chatType, 'topic')
    assert.match(dispatched[0]?.prompt ?? '', /归纳讨论/)
    assert.match(dispatched[0]?.recentChatContext ?? '', /导入 CSV 支持分号[\s\S]*引号内的分号/)
    assert.doesNotMatch(dispatched[0]?.recentChatContext ?? '', /@_user_|另一个话题/)
  })

  it('uses the thread ID provided by Feishu in group events', async () => {
    const { requests, dispatched } = await receiveMention({ chatType: 'group', threadId: 'omt_topic' })
    assert.deepEqual(requests, ['list:thread:omt_topic', 'get:om_root'])
    assert.equal(dispatched[0]?.sessionKey, 'topic:oc_team:omt_topic')
  })

  it('replies in the topic when its history cannot be read', async () => {
    const { requests, replies, dispatched } = await receiveMention({ includeHistory: false })
    assert.deepEqual(requests, ['get:om_root', 'get:om_mention'])
    assert.deepEqual(dispatched, [])
    assert.equal(replies[0]?.path.message_id, 'om_mention')
    assert.equal(replies[0]?.data.reply_in_thread, true)
    assert.match(replies[0]?.data.content ?? '', /没有可读取的话题上下文/)
  })

  it('respects the history setting for an existing topic', async () => {
    const disabled = await receiveMention({ autoFetchThreadContext: false })
    assert.deepEqual(disabled.requests, [])
    assert.deepEqual(disabled.dispatched, [])
  })

  it('opens a thread on a bare group mention and invites the user to continue there', async () => {
    const { requests, replies, dispatched } = await receiveMention({ chatType: 'group' })
    assert.deepEqual(requests, [])
    assert.deepEqual(dispatched, [])
    assert.equal(replies.length, 1)
    assert.ok(replies[0])
    assert.equal(replies[0].path.message_id, 'om_mention')
    assert.equal(replies[0].data.reply_in_thread, true)
    assert.match(replies[0].data.content, /在这个话题里/)
  })

  it('starts a separate topic session for each top-level group mention with a task', async () => {
    for (const messageId of ['om_first', 'om_second']) {
      const { requests, dispatched } = await receiveMention({ chatType: 'group', messageId, text: '@_user_1 检查导入' })
      assert.deepEqual(requests, ['list:chat:oc_team'])
      assert.equal(dispatched.length, 1)
      assert.ok(dispatched[0])
      assert.equal(dispatched[0].chatType, 'topic')
      assert.equal(dispatched[0].replyToMessageId, messageId)
      assert.equal(dispatched[0].threadId, messageId)
      assert.equal(dispatched[0].sessionKey, `topic:oc_team:${messageId}`)
    }
  })

  it('resumes the root session while fetching follow-up history by the Feishu thread ID', async () => {
    const { requests, dispatched } = await receiveMention({
      chatType: 'group', threadId: 'omt_topic', knownSessionKey: 'topic:oc_team:om_root'
    })
    assert.deepEqual(requests, ['list:thread:omt_topic', 'get:om_root'])
    assert.equal(dispatched[0]?.sessionKey, 'topic:oc_team:om_root')
    assert.equal(dispatched[0]?.replyToMessageId, 'om_mention')
  })

  it('keeps private messages private and ignores group messages without a required mention', async () => {
    const direct = await receiveMention({ chatType: 'p2p', text: '@_user_1 在吗' })
    assert.equal(direct.dispatched[0]?.chatType, 'p2p')
    const group = await receiveMention({ chatType: 'group', text: '在吗', mentionsBot: false })
    assert.deepEqual(group, { requests: [], replies: [], dispatched: [] })
  })

  it('sends confirmation and progress into the new thread and updates that card with the result', { timeout: 10000 }, async (t) => {
    // Isolate workspace discovery from the local Orca installation.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fab-thread-test-'))
    const win = process.platform === 'win32'
    const cli = path.join(dir, win ? 'orca.cmd' : 'orca')
    await writeFile(cli, win ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const previousCli = process.env.ORCA_CLI_COMMAND
    process.env.ORCA_CLI_COMMAND = cli
    t.after(async () => {
      if (previousCli === undefined) delete process.env.ORCA_CLI_COMMAND
      else process.env.ORCA_CLI_COMMAND = previousCli
      await rm(dir, { recursive: true, force: true })
    })

    const bot = makeBot({
      autoFetchThreadContext: false,
      reactionEnabled: false,
      triggers: { ...DEFAULT_TRIGGER_RULES, allowUsers: ['ou_member'] }
    })
    const sessions = new SessionStore()
    const adapter = { displayName: 'Test agent', run: async () => ({ ok: true, text: '测试任务已完成' }) }
    const pipeline = new MessagePipeline({
      orca: { host: { has: () => false }, panels: { post: () => {} } },
      agents: { getAdapter: () => adapter, displayNameOf: () => adapter.displayName },
      botStore: { recordMessageReceived: () => ({}), recordTaskCompleted: () => ({}) },
      logs: { info: () => {}, error: assert.fail },
      sessions
    } as unknown as ConstructorParameters<typeof MessagePipeline>[0])
    const completed = new Promise<void>((resolve) => {
      pipeline.attachBotManager({
        getRuntime: () => ({ activeTasks: 0 }),
        adjustActiveTasks: (_id: string, delta: number) => { if (delta === -1) resolve() }
      } as unknown as Parameters<MessagePipeline['attachBotManager']>[0])
    })
    type SentMessage = { path: { message_id: string }; data: { content: string; reply_in_thread?: boolean } }
    const replies: SentMessage[] = []
    const updates: SentMessage[] = []
    const client = { im: { v1: { message: {
      reply: async (message: SentMessage) => {
        replies.push(message)
        return { data: { message_id: `om_reply_${replies.length}` } }
      },
      patch: async (message: SentMessage) => { updates.push(message) }
    } } } } as unknown as Parameters<MessagePipeline['handleIncomingMessage']>[1]
    const msg = parseFeishuMessageEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_member' } },
      message: {
        message_id: 'om_root', chat_id: 'oc_team', chat_type: 'group',
        content: JSON.stringify({ text: '@_user_1 请检查' }),
        mentions: [{ key: '@_user_1', id: { open_id: bot.botOpenId } }]
      }
    }, bot.botOpenId)
    assert.ok(msg)
    await pipeline.handleIncomingMessage(bot, client, msg)
    assert.ok(replies[0])
    const confirm = JSON.parse(replies[0].data.content).elements.find((element: { tag: string }) => element.tag === 'action')
    await pipeline.handleCardAction(bot, client, { ...confirm.actions[0].value, operatorOpenId: 'ou_member' })
    await completed
    assert.deepEqual(replies.map((r) => [r.path.message_id, r.data.reply_in_thread]), [
      ['om_root', true], ['om_root', true]
    ])
    assert.equal(updates.at(-1)?.path.message_id, 'om_reply_2')
    assert.match(updates.at(-1)?.data.content ?? '', /测试任务已完成/)
    assert.equal(pipeline.listRecentTasks()[0]?.status, 'success')
  })
})

describe('Feishu messageParser', () => {
  it('parses plain text and strips @mention placeholders', () => {
    const parsed = parseFeishuMessageEvent(
      {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
        message: {
          message_id: 'om_1',
          chat_id: 'oc_group_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 请帮我排查 build 失败' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_123' }, name: 'DevBot' }]
        }
      },
      'ou_bot_123',
      'DevBot'
    )
    assert.ok(parsed)
    assert.equal(parsed.mentionedBot, true)
    assert.equal(parsed.cleanText, '请帮我排查 build 失败')
    assert.equal(parsed.chatType, 'group')
  })

  it('parses Feishu post (rich text) envelopes', () => {
    const postJson = JSON.stringify({
      zh_cn: {
        title: '报错信息',
        content: [
          [
            { tag: 'text', text: '查看 ' },
            { tag: 'a', text: 'PR #42', href: 'https://example.com/pr/42' }
          ],
          [{ tag: 'code_block', text: 'npm test' }]
        ]
      }
    })
    const text = extractTextFromContent('post', postJson)
    assert.match(text, /报错信息/)
    assert.match(text, /PR #42 \(https:\/\/example\.com\/pr\/42\)/)
    assert.match(text, /npm test/)
  })

  it('ignores non-user (bot/app) sender events', () => {
    const parsed = parseFeishuMessageEvent({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_bot_123' } },
      message: {
        message_id: 'om_2',
        chat_id: 'oc_1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'echo' })
      }
    })
    assert.equal(parsed, null)
  })
})

describe('MessageDeduper', () => {
  it('rejects duplicate message IDs within TTL and allows after expiry', () => {
    const deduper = new MessageDeduper(1000, 3)
    assert.equal(deduper.markIfNew('m1', 100), true)
    assert.equal(deduper.markIfNew('m1', 500), false)
    assert.equal(deduper.markIfNew('m1', 1200), true)
  })

  it('evicts oldest entries beyond maxEntries', () => {
    const deduper = new MessageDeduper(60_000, 2)
    assert.equal(deduper.markIfNew('a', 1), true)
    assert.equal(deduper.markIfNew('b', 2), true)
    assert.equal(deduper.markIfNew('c', 3), true)
    assert.equal(deduper.size, 2)
    assert.equal(deduper.markIfNew('a', 4), true)
  })
})

describe('RuleEngine', () => {
  const baseMsg = {
    messageId: 'om_1',
    chatId: 'oc_group_1',
    chatType: 'group' as const,
    senderOpenId: 'ou_alice',
    messageType: 'text',
    rawText: 'hi',
    cleanText: 'hi',
    attachments: [],
    isMergeForward: false,
    mentions: [],
    mentionedBot: true,
    createTime: 1
  }

  it('enforces whitelistOnly by default and respects deny lists first', () => {
    const bot = makeBot({
      triggers: {
        ...DEFAULT_TRIGGER_RULES,
        whitelistOnly: true,
        allowUsers: ['ou_alice'],
        denyUsers: ['ou_alice']
      }
    })
    const res = evaluateTriggerRules(bot, baseMsg)
    assert.equal(res.allowed, false)
    assert.equal(res.reason, 'sender_denied')
  })

  it('allows whitelisted users in group when mentioned, blocks when not mentioned', () => {
    const bot = makeBot({
      triggers: {
        ...DEFAULT_TRIGGER_RULES,
        whitelistOnly: true,
        allowUsers: ['ou_alice'],
        groupRequireMention: true
      }
    })
    assert.equal(evaluateTriggerRules(bot, baseMsg).allowed, true)
    assert.equal(evaluateTriggerRules(bot, { ...baseMsg, mentionedBot: false }).allowed, false)
  })

  it('parses only /new, /stop, /start built-in commands and checks admin permission', () => {
    assert.deepEqual(parseBuiltinCommand('/new'), { kind: 'new' })
    assert.deepEqual(parseBuiltinCommand('/stop'), { kind: 'stop' })
    assert.deepEqual(parseBuiltinCommand('/start'), { kind: 'start' })
    assert.equal(parseBuiltinCommand('/session new'), null)
    assert.equal(parseBuiltinCommand('/reset'), null)
    assert.equal(parseBuiltinCommand('hello world'), null)

    const bot = makeBot({
      triggers: { ...DEFAULT_TRIGGER_RULES, adminUsers: ['ou_admin'] }
    })
    assert.equal(isBotAdmin(bot, 'ou_admin'), true)
    assert.equal(isBotAdmin(bot, 'ou_guest'), false)
  })
})

describe('AI follow-up suggestions', () => {
  it('extracts concise AI-generated suggestions and strips the tag', () => {
    const parsed = extractAiFollowUps(
      '已定位到构建失败原因。\n\n<followups>查看具体报错 | 修复 Gradle 依赖 | 重新跑一次构建</followups>'
    )
    assert.equal(parsed.cleanText, '已定位到构建失败原因。')
    assert.deepEqual(parsed.suggestions, ['查看具体报错', '修复 Gradle 依赖', '重新跑一次构建'])
  })

  it('returns no suggestions when the AI omits the tag (no generic fallback)', () => {
    const parsed = extractAiFollowUps('这是一个普通回答，不包含快捷入口。')
    assert.deepEqual(parsed.suggestions, [])
    assert.equal(parsed.cleanText, '这是一个普通回答，不包含快捷入口。')
  })

  it('drops generic filler and over-long items', () => {
    const parsed = extractAiFollowUps(
      '<followups>继续 | 详细说说 | 查看当前分支的提交记录并生成发布说明</followups>'
    )
    assert.deepEqual(parsed.suggestions, [])
  })
})

describe('Feishu card structure', () => {
  it('keeps process notes out of the main body and inside the collapsible panel', () => {
    const card = JSON.parse(
      buildReplyCard({
        title: 'Bot',
        body: 'final answer',
        status: 'done',
        steps: [{ name: 'bash', state: 'completed' }],
        processNotes: ['Viewed image\n[image]']
      })
    ) as {
      body: { elements: Array<Record<string, unknown>> }
    }
    const main = card.body.elements.find((el) => el.element_id === 'main_md') as
      | { content?: string }
      | undefined
    assert.equal(main?.content, 'final answer')

    const panel = card.body.elements.find((el) => el.tag === 'collapsible_panel') as
      | { header?: { title?: { content?: string } }; elements?: Array<Record<string, unknown>> }
      | undefined
    assert.ok(panel)
    assert.match(panel.header?.title?.content ?? '', /1 条过程/)
    const notes = panel.elements?.find((el) => el.element_id === 'process_notes_md') as
      | { content?: string }
      | undefined
    assert.match(notes?.content ?? '', /Viewed image/)
  })

  it('builds a compact confirm card with clear actions', () => {
    const card = JSON.parse(
      buildConfirmCard({
        agentName: 'Pi',
        model: 'gpt-5.4',
        workspaceName: 'iLocal',
        cwd: '/Users/evan/.orca/bots/ilocal',
        promptPreview: '看看Yoki版本',
        token: 't',
        botId: 'b'
      })
    ) as {
      elements: Array<Record<string, unknown>>
    }
    assert.equal(card.elements.some((el) => el.tag === 'hr'), true)
    const action = card.elements.find((el) => el.tag === 'action') as
      | { actions?: Array<{ text?: { content?: string } }> }
      | undefined
    assert.deepEqual(
      action?.actions?.map((button) => button.text?.content),
      ['确认执行', '取消']
    )
  })
})

describe('SessionStore', () => {
  it('stores turns, trims to maxHistoryTurns, builds context, and clears cleanly', async () => {
    const store = new SessionStore()
    const key = makeSessionKey('p2p', 'oc_1', 'ou_alice')
    assert.equal(key, 'p2p:ou_alice')

    for (let i = 1; i <= 4; i++) {
      await store.appendTurn({
        botId: 'bot-1',
        sessionKey: key,
        chatId: 'oc_1',
        chatType: 'p2p',
        senderOpenId: 'ou_alice',
        userText: `Q${i}`,
        assistantText: `A${i}`,
        maxHistoryTurns: 2
      })
    }

    const rec = store.get('bot-1', key)
    assert.ok(rec)
    assert.equal(rec.turns.length, 4) // 2 turns * 2 messages
    assert.equal(rec.turns[0]?.content, 'Q3')
    assert.equal(rec.turns[3]?.content, 'A4')

    const prompt = store.buildPromptWithContext('bot-1', key, 'Q5')
    assert.match(prompt, /User: Q3/)
    assert.match(prompt, /Assistant: A4/)
    assert.match(prompt, /Current user message:\nQ5/)

    await store.clear('bot-1', key)
    assert.equal(store.get('bot-1', key), undefined)
  })
})

describe('CLI runner timeout & AbortSignal cancellation', () => {
  it('cancels a long-running child process when AbortSignal fires', async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120)
    const started = Date.now()
    try {
      const res = await spawnCli({
        binaryPath: process.execPath,
        args: ['-e', 'setTimeout(() => console.log("late"), 10000)'],
        signal: controller.signal
      })
      assert.equal(res.aborted, true)
      assert.ok(Date.now() - started < 4000)
    } finally {
      clearTimeout(timer)
    }
  })

  it('strips NODE_CHANNEL_* from child env without mutating process.env', async () => {
    const prevFd = process.env.NODE_CHANNEL_FD
    const prevMode = process.env.NODE_CHANNEL_SERIALIZATION_MODE
    const prevKeep = process.env.FAB_TEST_KEEP_ENV

    process.env.NODE_CHANNEL_FD = '99'
    process.env.NODE_CHANNEL_SERIALIZATION_MODE = 'json'
    process.env.FAB_TEST_KEEP_ENV = 'preserved-value'

    try {
      const env = await buildAugmentedEnv()
      assert.equal('NODE_CHANNEL_FD' in env, false)
      assert.equal('NODE_CHANNEL_SERIALIZATION_MODE' in env, false)
      assert.equal(env.FAB_TEST_KEEP_ENV, 'preserved-value')

      // Parent process.env must stay untouched.
      assert.equal(process.env.NODE_CHANNEL_FD, '99')
      assert.equal(process.env.NODE_CHANNEL_SERIALIZATION_MODE, 'json')

      // Spawning a child Node process would abort if NODE_CHANNEL_FD leaked through.
      const res = await spawnCli({
        binaryPath: process.execPath,
        args: [
          '-e',
          'process.stdout.write(JSON.stringify({ fd: process.env.NODE_CHANNEL_FD ?? null, mode: process.env.NODE_CHANNEL_SERIALIZATION_MODE ?? null, keep: process.env.FAB_TEST_KEEP_ENV ?? null }))'
        ],
        signal: AbortSignal.timeout(4000)
      })
      assert.equal(res.exitCode, 0)
      assert.deepEqual(JSON.parse(res.stdout), {
        fd: null,
        mode: null,
        keep: 'preserved-value'
      })
    } finally {
      if (prevFd === undefined) delete process.env.NODE_CHANNEL_FD
      else process.env.NODE_CHANNEL_FD = prevFd
      if (prevMode === undefined) delete process.env.NODE_CHANNEL_SERIALIZATION_MODE
      else process.env.NODE_CHANNEL_SERIALIZATION_MODE = prevMode
      if (prevKeep === undefined) delete process.env.FAB_TEST_KEEP_ENV
      else process.env.FAB_TEST_KEEP_ENV = prevKeep
    }
  })
})

describe('Linux Orca CLI path resolution', () => {
  it('redirects Electron GUI binary and symlinks to sibling resources/bin/orca-ide', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fab-orca-bin-'))
    const prevCmd = process.env.ORCA_CLI_COMMAND
    const prevPath = process.env.PATH
    try {
      const root = await realpath(tmpDir)
      const appDir = path.join(root, 'app')
      const cliDir = path.join(appDir, 'resources', 'bin')
      const binDir = path.join(root, 'bin')
      await mkdir(cliDir, { recursive: true })
      await mkdir(binDir, { recursive: true })

      const electronBin = path.join(appDir, 'orca-ide')
      const cliBin = path.join(cliDir, 'orca-ide')
      const symlinkBin = path.join(binDir, 'orca-ide')

      await writeFile(electronBin, '#!/bin/sh\nexit 1\n', 'utf8')
      await writeFile(cliBin, '#!/bin/sh\nexit 0\n', 'utf8')
      await chmod(electronBin, 0o755)
      await chmod(cliBin, 0o755)
      await symlink(electronBin, symlinkBin)

      assert.equal(await resolveLinuxOrcaCliPath(electronBin), cliBin)
      assert.equal(await resolveLinuxOrcaCliPath(symlinkBin), cliBin)

      if (process.platform === 'linux') {
        process.env.ORCA_CLI_COMMAND = symlinkBin
        assert.equal(await resolveOrcaBinary(), cliBin)

        delete process.env.ORCA_CLI_COMMAND
        process.env.PATH = appDir
        assert.equal(await resolveOrcaBinary(), cliBin)
      }
    } finally {
      if (prevCmd === undefined) delete process.env.ORCA_CLI_COMMAND
      else process.env.ORCA_CLI_COMMAND = prevCmd
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('keeps standalone wrapper scripts unchanged when no sibling CLI exists', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fab-orca-wrapper-'))
    const prevCmd = process.env.ORCA_CLI_COMMAND
    try {
      const root = await realpath(tmpDir)
      const wrapperBin = path.join(root, 'orca-ide')
      await writeFile(wrapperBin, '#!/bin/sh\nexit 0\n', 'utf8')
      await chmod(wrapperBin, 0o755)

      assert.equal(await resolveLinuxOrcaCliPath(wrapperBin), wrapperBin)

      if (process.platform === 'linux') {
        process.env.ORCA_CLI_COMMAND = wrapperBin
        assert.equal(await resolveOrcaBinary(), wrapperBin)
      }
    } finally {
      if (prevCmd === undefined) delete process.env.ORCA_CLI_COMMAND
      else process.env.ORCA_CLI_COMMAND = prevCmd
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('Protocol runtime validation', () => {
  it('rejects invalid domain or missing appSecret', () => {
    assert.throws(
      () =>
        validateBotCreateInput({
          name: 'Bot',
          domain: 'invalid',
          appId: 'cli_123',
          appSecret: 'sec_123'
        }),
      ValidationError
    )
    assert.throws(
      () =>
        validateBotCreateInput({
          name: 'Bot',
          domain: 'feishu',
          appId: 'cli_123',
          appSecret: ''
        }),
      ValidationError
    )
  })

  it('accepts workspaceId/replyFormat and rejects unknown reply formats', () => {
    const input = validateBotCreateInput({
      name: 'Bot',
      domain: 'feishu',
      appId: 'cli_123',
      appSecret: 'sec_123',
      workspaceId: 'repo-id::/tmp/ws',
      replyFormat: 'markdown',
      reactionEnabled: false
    })
    assert.equal(input.workspaceId, 'repo-id::/tmp/ws')
    assert.equal(input.replyFormat, 'markdown')
    assert.equal(input.reactionEnabled, false)
    assert.throws(
      () =>
        validateBotCreateInput({
          name: 'Bot',
          domain: 'feishu',
          appId: 'cli_123',
          appSecret: 'sec_123',
          replyFormat: 'html'
        }),
      ValidationError
    )
  })
})
