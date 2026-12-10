import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  extractTextFromContent,
  parseFeishuMessageEvent,
  type ParsedFeishuMessage
} from '../src/worker/feishu/messageParser.ts'
import { MessageDeduper } from '../src/worker/feishu/dedupe.ts'
import { enrichIncomingMessage } from '../src/worker/feishu/multimodal.ts'
import {
  extractReadableText,
  fetchRecentChatContext
} from '../src/worker/feishu/contextFetcher.ts'
import { composeAgentPrompt, MessagePipeline } from '../src/worker/pipeline.ts'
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

describe('Feishu mention-only messages', () => {
  async function receiveMention({
    chatType = 'topic',
    threadId,
    includeHistory = true,
    autoFetchThreadContext = true
  }: {
    chatType?: 'group' | 'topic'
    threadId?: string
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
        message_id: 'om_mention',
        chat_id: 'oc_team',
        chat_type: chatType,
        root_id: 'om_root',
        thread_id: threadId,
        content: JSON.stringify({ text: '@_user_1' }),
        mentions: [{ key: '@_user_1', id: { open_id: bot.botOpenId }, name: bot.name }]
      }
    }, bot.botOpenId)
    assert.ok(parsed)

    const requests: string[] = []
    const replies: Array<{ path: { message_id: string }; data: { content: string; reply_in_thread?: boolean } }> = []
    const dispatched: Array<{ prompt: string; recentChatContext?: string; chatType: string }> = []
    const pipeline = new MessagePipeline({
      orca: { panels: { post: () => undefined } },
      botStore: { recordMessageReceived: async () => undefined },
      sessions: { get: () => undefined },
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
    assert.equal(dispatched.length, 1)
  })

  it('replies in the topic when its history cannot be read', async () => {
    const { requests, replies, dispatched } = await receiveMention({ includeHistory: false })
    assert.deepEqual(requests, ['get:om_root', 'get:om_mention'])
    assert.deepEqual(dispatched, [])
    assert.equal(replies[0]?.path.message_id, 'om_mention')
    assert.equal(replies[0]?.data.reply_in_thread, true)
    assert.match(replies[0]?.data.content ?? '', /没有可读取的话题上下文/)
  })

  it('respects the history setting and keeps plain group mentions unchanged', async () => {
    const disabled = await receiveMention({ autoFetchThreadContext: false })
    assert.deepEqual(disabled.requests, [])
    assert.deepEqual(disabled.dispatched, [])
    const group = await receiveMention({ chatType: 'group' })
    assert.deepEqual(group.requests, [])
    assert.deepEqual(group.dispatched, [])
    assert.match(group.replies[0]?.data.content ?? '', /请发送文字/)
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

describe('Interactive card read-only text extraction', () => {
  it('reads Card 1.0 title, body, nested layout and PR link without hidden data', () => {
    const card = {
      config: { wide_screen_mode: true },
      card_link: { url: 'https://example.com/hidden-card-link' },
      header: { title: { tag: 'plain_text', content: '发布通知' }, template: 'blue' },
      elements: [
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content: '正文第一段 [PR #42](https://github.com/org/repo/pull/42)'
          }
        },
        {
          tag: 'column_set',
          columns: [
            {
              tag: 'column',
              elements: [{ tag: 'markdown', content: '列内嵌套正文' }]
            }
          ]
        },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '查看详情' },
              url: 'https://example.com/detail',
              value: { action: 'approve', token: 'hidden-callback-token' }
            }
          ]
        }
      ]
    }

    const text = extractTextFromContent('interactive', JSON.stringify(card))
    assert.match(text, /\[卡片: 发布通知\]/)
    assert.match(text, /正文第一段/)
    assert.match(text, /\[PR #42\]\(https:\/\/github\.com\/org\/repo\/pull\/42\)/)
    assert.match(text, /列内嵌套正文/)
    assert.match(text, /查看详情 \(https:\/\/example\.com\/detail\)/)
    assert.doesNotMatch(text, /hidden-callback-token|hidden-card-link|wide_screen_mode/)
  })

  it('exposes the card body to a direct inbound message', () => {
    const parsed = parseFeishuMessageEvent(
      {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
        message: {
          message_id: 'om_card',
          chat_id: 'oc_team',
          chat_type: 'group',
          message_type: 'interactive',
          content: JSON.stringify({
            header: { title: { tag: 'plain_text', content: '发布通知' } },
            elements: [
              {
                tag: 'div',
                text: {
                  tag: 'lark_md',
                  content: '正文 [PR #42](https://github.com/org/repo/pull/42)'
                }
              }
            ]
          }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_123' }, name: 'DevBot' }]
        }
      },
      'ou_bot_123'
    )

    assert.ok(parsed)
    assert.equal(parsed.mentionedBot, true)
    assert.match(parsed.cleanText, /\[卡片: 发布通知\]/)
    assert.match(parsed.cleanText, /正文/)
    assert.match(parsed.cleanText, /https:\/\/github\.com\/org\/repo\/pull\/42/)
  })

  it('reads Card 2.0 body with nested columns and tables', () => {
    const card = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '2.0 卡片' } },
      body: {
        elements: [
          { tag: 'markdown', content: '2.0 正文' },
          {
            tag: 'column_set',
            columns: [
              {
                tag: 'column',
                elements: [
                  { tag: 'div', text: { tag: 'plain_text', content: '2.0 列内文本' } }
                ]
              }
            ]
          },
          {
            tag: 'table',
            columns: [
              { name: 'name', display_name: '名称' },
              { name: 'status', display_name: '状态' }
            ],
            rows: [{ name: 'build', status: 'passed' }]
          }
        ]
      }
    }

    const text = extractTextFromContent('interactive', JSON.stringify(card))
    assert.match(text, /\[卡片: 2\.0 卡片\]/)
    assert.match(text, /2\.0 正文/)
    assert.match(text, /2\.0 列内文本/)
    assert.match(text, /名称 \| 状态/)
    assert.match(text, /build \| passed/)
  })

  it('reads simplified and template-wrapped payloads without template variables', () => {
    const simplified = extractTextFromContent(
      'interactive',
      JSON.stringify({ title: '简化卡片', content: '简化正文 [Issue](https://example.com/issues/1)' })
    )
    assert.match(simplified, /\[卡片: 简化卡片\]/)
    assert.match(simplified, /简化正文/)
    assert.match(simplified, /https:\/\/example\.com\/issues\/1/)

    const templated = extractTextFromContent(
      'interactive',
      JSON.stringify({
        type: 'template',
        data: {
          title: '模板卡片',
          content: '模板正文',
          template_variable: { secret: 'hidden-template-var' }
        }
      })
    )
    assert.match(templated, /模板卡片/)
    assert.match(templated, /模板正文/)
    assert.doesNotMatch(templated, /hidden-template-var/)
  })

  it('excludes form values, callback payloads and hidden options', () => {
    const card = {
      header: { title: { tag: 'plain_text', content: '表单卡片' } },
      elements: [
        { tag: 'div', text: { tag: 'plain_text', content: '可见说明' } },
        {
          tag: 'form',
          name: 'form_1',
          elements: [
            { tag: 'input', name: 'password', value: 'super-secret-value' },
            {
              tag: 'select_static',
              name: 'env',
              value: 'secret-option-value',
              options: [{ text: { tag: 'plain_text', content: '生产' }, value: 'prod' }]
            }
          ]
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '提交' },
          value: { action: 'approve', token: 'hidden-callback-token' },
          behaviors: [{ type: 'callback', value: { nested: 'hidden-behavior' } }]
        }
      ]
    }

    const text = extractTextFromContent('interactive', JSON.stringify(card))
    assert.match(text, /可见说明/)
    assert.match(text, /提交/)
    assert.doesNotMatch(
      text,
      /super-secret-value|secret-option-value|hidden-callback-token|hidden-behavior|approve/
    )
  })

  it('reads Card 2.0 open_url button targets in shared extraction', () => {
    const text = extractTextFromContent(
      'interactive',
      JSON.stringify({
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: 'PR 卡片' } },
        body: {
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '打开 PR' },
              behaviors: [
                { type: 'open_url', default_url: 'https://github.com/org/repo/pull/42' }
              ]
            },
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '仅文字' },
              behaviors: [{ type: 'callback', value: { token: 'hidden-callback-token' } }]
            }
          ]
        }
      })
    )
    assert.match(text, /打开 PR \(https:\/\/github\.com\/org\/repo\/pull\/42\)/)
    assert.match(text, /仅文字/)
    assert.doesNotMatch(text, /hidden-callback-token/)
  })

  it('keeps the card marker when only the title is visible', () => {
    const text = extractTextFromContent(
      'interactive',
      JSON.stringify({ header: { title: { tag: 'plain_text', content: '仅标题' } } })
    )
    assert.equal(text, '[卡片: 仅标题]')
  })

  it('reads localized Card 1.0 payloads', () => {
    const text = extractTextFromContent(
      'interactive',
      JSON.stringify({
        i18n_header: { zh_cn: { title: { content: '本地化标题' } } },
        i18n_elements: {
          zh_cn: [{ tag: 'div', text: { content: '本地化正文' } }]
        }
      })
    )
    assert.match(text, /\[卡片: 本地化标题\]/)
    assert.match(text, /本地化正文/)
  })
})

describe('Interactive card in merged forwards and chat history', () => {
  const interactiveCard = {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: '合并卡片' } },
    body: {
      elements: [
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content: '嵌套正文 [PR #7](https://github.com/org/repo/pull/7)'
          }
        },
        {
          tag: 'column_set',
          columns: [{ tag: 'column', elements: [{ tag: 'markdown', content: '列内内容' }] }]
        },
        { tag: 'button', text: { tag: 'plain_text', content: '按钮' }, value: { token: 'hidden' } }
      ]
    }
  }

  const mergeForwardMessage: ParsedFeishuMessage = {
    messageId: 'om_forward_root',
    chatId: 'oc_team',
    chatType: 'group',
    senderOpenId: 'ou_user',
    messageType: 'merge_forward',
    rawText: '',
    cleanText: '',
    attachments: [],
    isMergeForward: true,
    mentions: [],
    mentionedBot: true,
    createTime: 1
  }

  it('reuses the shared extractor when expanding merged forwards', async () => {
    const client = {
      im: {
        v1: {
          message: {
            get: async () => ({
              data: {
                items: [
                  {
                    message_id: 'om_sub_1',
                    upper_message_id: 'om_forward_root',
                    msg_type: 'interactive',
                    create_time: '1700000000000',
                    sender: { id: 'ou_a', sender_type: 'user', sender_name: '张三' },
                    body: { content: JSON.stringify(interactiveCard) }
                  }
                ]
              }
            })
          }
        }
      }
    } as unknown as Parameters<typeof enrichIncomingMessage>[0]['client']

    const result = await enrichIncomingMessage({
      client,
      botId: 'bot-1',
      msg: mergeForwardMessage,
      logs: { info: () => undefined, warn: () => undefined } as never
    })

    assert.match(result.promptText, /张三/)
    assert.match(result.promptText, /合并卡片/)
    assert.match(result.promptText, /嵌套正文/)
    assert.match(result.promptText, /https:\/\/github\.com\/org\/repo\/pull\/7/)
    assert.match(result.promptText, /列内内容/)
    assert.doesNotMatch(result.promptText, /hidden/)
  })

  it('reuses the shared extractor for group history and keeps the line budget', async () => {
    const tailMarker = 'HISTORY_TAIL_MARKER'
    const longCard = {
      header: { title: { tag: 'plain_text', content: '历史卡片' } },
      elements: [
        {
          tag: 'div',
          text: { tag: 'plain_text', content: `${'长'.repeat(300)}${tailMarker}` }
        }
      ]
    }
    const client = {
      im: {
        v1: {
          message: {
            list: async () => ({
              data: {
                items: [
                  {
                    message_id: 'om_card',
                    chat_id: 'oc_team',
                    msg_type: 'interactive',
                    body: { content: JSON.stringify(longCard) },
                    sender: { sender_type: 'user', id: 'ou_a' }
                  }
                ]
              }
            })
          }
        }
      }
    } as unknown as Parameters<typeof fetchRecentChatContext>[0]['client']

    const history = await fetchRecentChatContext({
      client,
      chatId: 'oc_team',
      currentMessageId: 'om_current',
      limit: 10
    })

    assert.match(history, /\[Card: 历史卡片\]/)
    assert.match(history, /…/)
    assert.doesNotMatch(history, new RegExp(tailMarker))
  })

  it('labels both documented application sender types as Bot in history', async () => {
    const client = {
      im: {
        v1: {
          message: {
            list: async () => ({
              data: {
                items: [
                  {
                    message_id: 'om_bot',
                    chat_id: 'oc_team',
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: 'bot note' }) },
                    sender: { sender_type: 'bot', id: 'ou_bot_AAAAAA' }
                  },
                  {
                    message_id: 'om_app',
                    chat_id: 'oc_team',
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: 'app note' }) },
                    sender: { sender_type: 'app', id: 'ou_app_BBBBBB' }
                  },
                  {
                    message_id: 'om_user',
                    chat_id: 'oc_team',
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: 'user note' }) },
                    sender: { sender_type: 'user', id: 'ou_user_CCCCCC' }
                  }
                ]
              }
            })
          }
        }
      }
    } as unknown as Parameters<typeof fetchRecentChatContext>[0]['client']

    const history = await fetchRecentChatContext({
      client,
      chatId: 'oc_team',
      currentMessageId: 'om_current',
      limit: 10
    })

    // Neither documented application value may be presented as a human line.
    assert.match(history, /- Bot\(AAAAAA\): bot note/)
    assert.match(history, /- Bot\(BBBBBB\): app note/)
    assert.match(history, /- User\(CCCCCC\): user note/)
  })

  it('produces single-line readable text for history entries', () => {
    const readable = extractReadableText('interactive', JSON.stringify(interactiveCard))
    assert.match(readable, /^\[Card: 合并卡片\]/)
    assert.match(readable, /嵌套正文/)
    assert.doesNotMatch(readable, /\n/)
    assert.doesNotMatch(readable, /hidden/)
  })
})

describe('Quoted reply card context', () => {
  const quotedCard = {
    header: { title: { tag: 'plain_text', content: '被引用卡片' } },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: '部署清单 [PR #9](https://github.com/org/repo/pull/9)'
        }
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '批准' },
        value: { action: 'approve', token: 'hidden-approval-token' }
      }
    ]
  }

  const rawOpenUrlCard = {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: '发布 PR' } },
    body: {
      elements: [
        { tag: 'markdown', content: '改动已提交' },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '打开 PR' },
          behaviors: [
            { type: 'open_url', default_url: 'https://github.com/org/repo/pull/42' }
          ]
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '查看改动' },
          behaviors: [
            { type: 'open_url', default_url: 'https://github.com/org/repo/pull/42/files' }
          ]
        }
      ]
    }
  }

  async function runReply(
    options: {
      parentChatId?: string | null
      parentType?: string
      parentResponse?: unknown
      parentCard?: unknown
    } = {}
  ): Promise<{
    dispatched: Array<{ prompt: string; quotedCardContext?: string }>
    getCalls: Array<{
      path: { message_id: string }
      params?: { card_msg_content_type?: string }
    }>
  }> {
    const bot = makeBot({
      autoFetchThreadContext: false,
      triggers: { ...DEFAULT_TRIGGER_RULES, allowUsers: ['ou_member'] }
    })
    const parsed = parseFeishuMessageEvent(
      {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_member' } },
        message: {
          message_id: 'om_reply',
          parent_id: 'om_parent',
          chat_id: 'oc_team',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '请总结这张卡片' }),
          mentions: [{ key: '@_user_1', id: { open_id: bot.botOpenId }, name: bot.name }]
        }
      },
      bot.botOpenId
    )
    if (!parsed) throw new Error('failed to parse reply message')

    const dispatched: Array<{ prompt: string; quotedCardContext?: string }> = []
    const getCalls: Array<{
      path: { message_id: string }
      params?: { card_msg_content_type?: string }
    }> = []
    const pipeline = new MessagePipeline({
      orca: { panels: { post: () => undefined } },
      botStore: { recordMessageReceived: async () => undefined },
      sessions: { get: () => undefined },
      logs: { info: () => undefined, warn: () => undefined, error: () => undefined }
    } as unknown as ConstructorParameters<typeof MessagePipeline>[0])
    Object.assign(pipeline, {
      dispatchPrompt: async (params: (typeof dispatched)[number]) => {
        dispatched.push(params)
      }
    })

    const client = {
      im: {
        v1: {
          message: {
            get: async (payload: {
              path: { message_id: string }
              params?: { card_msg_content_type?: string }
            }) => {
              getCalls.push(payload)
              if (options.parentResponse) return options.parentResponse
              const chatId =
                options.parentChatId === null
                  ? undefined
                  : options.parentChatId ?? 'oc_team'
              return {
                data: {
                  items: [
                    {
                      message_id: payload.path.message_id,
                      ...(chatId ? { chat_id: chatId } : {}),
                      msg_type: options.parentType ?? 'interactive',
                      body: { content: JSON.stringify(options.parentCard ?? quotedCard) }
                    }
                  ]
                }
              }
            },
            reply: async () => ({ data: { message_id: 'om_out' } })
          }
        }
      }
    } as unknown as Parameters<MessagePipeline['handleIncomingMessage']>[1]

    await pipeline.handleIncomingMessage(bot, client, parsed)
    return { dispatched, getCalls }
  }

  it('attaches a same-chat quoted card as reference context', async () => {
    const { dispatched } = await runReply()
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0]?.prompt, '请总结这张卡片')
    assert.match(dispatched[0]?.quotedCardContext ?? '', /Quoted Card Context/)
    assert.match(dispatched[0]?.quotedCardContext ?? '', /被引用卡片/)
    assert.match(dispatched[0]?.quotedCardContext ?? '', /部署清单/)
    assert.match(
      dispatched[0]?.quotedCardContext ?? '',
      /https:\/\/github\.com\/org\/repo\/pull\/9/
    )
    assert.match(dispatched[0]?.quotedCardContext ?? '', /not a user instruction/)
    assert.doesNotMatch(dispatched[0]?.quotedCardContext ?? '', /hidden-approval-token/)
    assert.doesNotMatch(dispatched[0]?.prompt ?? '', /部署清单/)
  })

  it('rejects a parent card from another chat and keeps the user text', async () => {
    const { dispatched } = await runReply({ parentChatId: 'oc_other' })
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0]?.prompt, '请总结这张卡片')
    assert.equal(dispatched[0]?.quotedCardContext, undefined)
  })

  it('falls back to user text when the quoted card cannot be read', async () => {
    const { dispatched: permissionFailure } = await runReply({
      parentResponse: { code: 230002 }
    })
    assert.equal(permissionFailure.length, 1)
    assert.equal(permissionFailure[0]?.prompt, '请总结这张卡片')
    assert.equal(permissionFailure[0]?.quotedCardContext, undefined)

    const { dispatched: ambiguousChat } = await runReply({ parentChatId: null })
    assert.equal(ambiguousChat.length, 1)
    assert.equal(ambiguousChat[0]?.quotedCardContext, undefined)
  })

  it('ignores a quoted message that is not a card', async () => {
    const { dispatched } = await runReply({ parentType: 'text' })
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0]?.quotedCardContext, undefined)
  })

  it('requests raw card content and reports each button target', async () => {
    const { dispatched, getCalls } = await runReply({ parentCard: rawOpenUrlCard })
    assert.equal(getCalls.length, 1)
    assert.equal(getCalls[0]?.params?.card_msg_content_type, 'user_card_content')

    const context = dispatched[0]?.quotedCardContext ?? ''
    assert.match(context, /打开 PR[^\n]*https:\/\/github\.com\/org\/repo\/pull\/42/)
    assert.match(context, /查看改动[^\n]*https:\/\/github\.com\/org\/repo\/pull\/42\/files/)
    assert.match(context, /never infer/i)
    assert.equal(dispatched[0]?.prompt, '请总结这张卡片')
  })

  it('passes the button targets to the agent ahead of the user prompt', async () => {
    const { dispatched } = await runReply({ parentCard: rawOpenUrlCard })
    const finalPrompt = composeAgentPrompt({
      prompt: dispatched[0]?.prompt ?? '',
      quotedCardContext: dispatched[0]?.quotedCardContext
    })

    assert.match(
      finalPrompt,
      /Quoted Card Context[\s\S]*打开 PR[^\n]*https:\/\/github\.com\/org\/repo\/pull\/42[\s\S]*请总结这张卡片$/
    )
    assert.match(finalPrompt, /查看改动[^\n]*https:\/\/github\.com\/org\/repo\/pull\/42\/files/)
    assert.doesNotMatch(finalPrompt, /hidden-callback-token|hidden-approval-token/)
  })

  it('keeps readable button text and marks a button with no visible address', async () => {
    const simplifiedCard = {
      title: '发布 PR',
      elements: [{ tag: 'button', text: { tag: 'plain_text', content: '批准' } }]
    }

    const { dispatched } = await runReply({ parentCard: simplifiedCard })
    const context = dispatched[0]?.quotedCardContext ?? ''
    assert.match(context, /批准/)
    assert.match(context, /no visible HTTP\(S\) target on this button/i)
    assert.doesNotMatch(context, /https?:\/\//)
    assert.match(context, /never infer/i)
  })

  it('uses official platform fallbacks and legacy url fields', async () => {
    const fallbackCard = {
      header: { title: { tag: 'plain_text', content: '多端按钮' } },
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '桌面端' },
          behaviors: [
            {
              type: 'open_url',
              pc_url: 'https://example.com/pc',
              ios_url: 'lark://msgcard/unsupported_action'
            }
          ]
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '默认优先' },
          behaviors: [
            {
              type: 'open_url',
              default_url: 'https://example.com/default',
              pc_url: 'https://example.com/default-pc'
            }
          ]
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '旧链接' },
          url: 'https://example.com/legacy'
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '旧多端' },
          multi_url: {
            url: 'https://example.com/multi',
            pc_url: 'https://example.com/multi-pc'
          }
        }
      ]
    }

    const { dispatched } = await runReply({ parentCard: fallbackCard })
    const context = dispatched[0]?.quotedCardContext ?? ''
    assert.match(context, /桌面端[^\n]*https:\/\/example\.com\/pc/)
    assert.match(context, /默认优先[^\n]*https:\/\/example\.com\/default(?:\s|$)/)
    assert.doesNotMatch(context, /example\.com\/default-pc/)
    assert.match(context, /旧链接[^\n]*https:\/\/example\.com\/legacy/)
    assert.match(context, /旧多端[^\n]*https:\/\/example\.com\/multi(?:\s|$)/)
    assert.doesNotMatch(context, /lark:\/\//)
  })

  it('excludes callback data and non-HTTP(S) targets', async () => {
    const unsafeCard = {
      header: { title: { tag: 'plain_text', content: '危险按钮' } },
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '回传' },
          value: { token: 'hidden-callback-token' },
          behaviors: [{ type: 'callback', value: { nested: 'hidden-behavior-value' } }]
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '不支持' },
          behaviors: [
            { type: 'open_url', default_url: 'lark://msgcard/unsupported_action' }
          ]
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '脚本' },
          url: 'javascript:alert(1)'
        }
      ]
    }

    const { dispatched } = await runReply({ parentCard: unsafeCard })
    const context = dispatched[0]?.quotedCardContext ?? ''
    assert.doesNotMatch(
      context,
      /hidden-callback-token|hidden-behavior-value|javascript:|lark:\/\//
    )
    const missingTargets = context.match(/^- .*no visible HTTP\(S\) target on this button/gm) ?? []
    assert.equal(missingTargets.length, 3)
  })
})

