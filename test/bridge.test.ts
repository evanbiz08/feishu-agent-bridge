import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  extractTextFromContent,
  parseFeishuMessageEvent
} from '../src/worker/feishu/messageParser.ts'
import { MessageDeduper } from '../src/worker/feishu/dedupe.ts'
import { prependTopicContext, readTopicContext } from '../src/worker/feishu/topicContext.ts'
import {
  evaluateTriggerRules,
  isBotAdmin,
  parseBuiltinCommand
} from '../src/worker/rules/ruleEngine.ts'
import { makeSessionKey, SessionStore } from '../src/worker/session/sessionStore.ts'
import { spawnCli } from '../src/worker/agents/cliRunner.ts'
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

describe('Feishu topic context', () => {
  const chatId = 'oc_team'
  const signal = new AbortController().signal

  function message(messageId: string, time: number, text: string, senderId = 'ou_member') {
    return {
      message_id: messageId,
      chat_id: chatId,
      create_time: String(time),
      sender: { id: senderId, id_type: 'open_id', sender_type: 'user' },
      msg_type: 'text',
      body: { content: JSON.stringify({ text }) }
    }
  }

  it('looks up the real thread ID and includes ordinary replies across pages', async () => {
    const parsed = parseFeishuMessageEvent(
      {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_member' } },
        message: {
          message_id: 'om_current',
          root_id: 'om_root',
          parent_id: 'om_root',
          chat_id: chatId,
          chat_type: 'topic',
          content: JSON.stringify({ text: '@_user_1 What changed?' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bridge' }, name: 'Bridge' }]
        }
      },
      'ou_bridge'
    )
    assert.ok(parsed?.topicContext)
    assert.equal(parsed.threadId, 'om_root')
    assert.equal(parsed.topicContext.threadId, undefined)
    const root = {
      ...message('om_root', 1, 'Original notification'),
      thread_id: 'omt_actual',
      sender: { id: 'cli_notifier', id_type: 'app_id', sender_type: 'app' }
    }
    const bridgeCard = {
      ...message('om_card', 4, 'Approval card'),
      sender: { id: 'cli_bridge', id_type: 'app_id', sender_type: 'app' }
    }
    const ordinaryReply = message('om_reply', 2, 'A teammate added a detail')
    const history = await readTopicContext({
      anchor: parsed.topicContext,
      chatId,
      botIds: ['cli_bridge', 'ou_bridge'],
      signal,
      api: {
        get: async (input) => {
          assert.equal(input?.path.message_id, 'om_root')
          return { code: 0, data: { items: [root] } }
        },
        list: async (input) => {
          assert.equal(input?.params.container_id, 'omt_actual')
          if (!input?.params.page_token) {
            return {
              code: 0,
              data: {
                has_more: true,
                page_token: 'next',
                items: [message('om_current', 5, 'What changed?'), bridgeCard, ordinaryReply]
              }
            }
          }
          assert.equal(input.params.page_token, 'next')
          return {
            code: 0,
            data: {
              items: [
                ordinaryReply,
                root,
                { ...message('om_other', 3, 'Other room'), chat_id: 'oc_other' },
                { ...message('om_sibling', 3, 'Sibling topic'), thread_id: 'omt_sibling' },
                { ...message('om_deleted', 3, 'Recalled message'), deleted: true }
              ]
            }
          }
        }
      }
    })

    assert.equal(history.warning, '')
    const prompt = prependTopicContext(parsed.cleanText, history)
    assert.match(prompt, /Original notification[\s\S]*A teammate added a detail/)
    assert.doesNotMatch(prompt, /Approval card|Other room|Sibling topic|Recalled message/)
    assert.equal(prompt.match(/A teammate added a detail/g)?.length, 1)
    assert.equal(prompt.match(/What changed\?/g)?.length, 1)
  })

  it('stops waiting for the history API when the task is cancelled', async () => {
    const controller = new AbortController()
    let started!: () => void
    const listing = new Promise<void>((resolve) => { started = resolve })
    const history = readTopicContext({
      anchor: { messageId: 'om_current', rootId: 'om_current', threadId: 'omt_actual' },
      chatId,
      botIds: [],
      signal: controller.signal,
      api: {
        get: async () => { throw new Error('Unexpected lookup') },
        list: async () => {
          started()
          return new Promise(() => {})
        }
      }
    })
    await listing
    controller.abort()
    await assert.rejects(history, { name: 'AbortError' })
  })

  it('keeps readable replies and surfaces permission errors', async () => {
    const history = await readTopicContext({
      anchor: { messageId: 'om_current', rootId: 'om_missing', parentId: 'om_parent', threadId: 'omt_actual' },
      chatId,
      botIds: [],
      signal,
      api: {
        get: async (input) => input?.path.message_id === 'om_parent'
          ? { code: 0, data: { items: [message('om_parent', 2, 'Quoted reply')] } }
          : { code: 230002 },
        list: async () => ({ code: 230002 })
      }
    })
    assert.match(history.context, /Quoted reply/)
    assert.match(history.warning, /读取失败/)
    assert.match(history.warning, /首帖或被回复消息不可用/)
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
