import type { BotConfig, SessionRecord } from '../../../shared/types'
import { resolveOrcaBinary, runOrcaJson } from '../../agents/orcaSessionRunner'
import type { BridgePlugin } from '../types'

export const orcaQuestions: BridgePlugin = {
  meta: {
    id: 'orca-topic-questions',
    name: 'Orca 任务待确认提醒',
    nameEn: 'Orca item questions',
    version: '1.0.0',
    author: 'Feishu Agent Bridge',
    description: '将本机 Orca 任务的待确认问题和选项发回绑定的飞书话题。请在 Orca 中确认。',
    descriptionEn: 'Send pending questions and options to the linked Feishu topic. Answer in Orca.',
    category: 'event',
    builtin: true,
    defaultEnabled: false,
    hooks: [],
    configSchema: [
      { key: 'bot', label: '本机 Orca 机器人名称', labelEn: 'Local Orca bot name', type: 'string' },
      { key: 'chat', label: '仅限此 Orca 会话 ID（留空适用于已绑定话题）',
        labelEn: 'Only this Orca chat ID (blank for all linked topics)', type: 'string' }
    ]
  }
}

export function questionSource(bot: BotConfig) {
  const setting = bot.plugins?.[orcaQuestions.meta.id]
  const name = setting?.config?.bot
  const chat = setting?.config?.chat
  if (!bot.enabled || !bot.proactiveAlerts || bot.shareGroupSession || bot.environment !== 'local' ||
      !setting?.enabled || typeof name !== 'string' || !name.trim() || name.trim().startsWith('-')) return
  if (chat != null && (typeof chat !== 'string' || (chat.trim() && !/^[\da-f-]{36}$/i.test(chat.trim())))) return
  return { name: name.trim(), chat: typeof chat === 'string' ? chat.trim() : '' }
}

// An omt_ thread ID is not an om_ message ID. Never fall back to posting in the group.
export function topicAnchor(rec: Pick<SessionRecord, 'threadId' | 'lastFeishuTriggerId'>) {
  return [rec.threadId, rec.lastFeishuTriggerId].find(id => id?.startsWith('om_'))
}

interface Item {
  number: number
  uid: string
  status: string
  chat: { id: string }
  owner: { name: string }
}
interface ItemEvent {
  id: string
  at: number
  actor: { kind: string; chatId?: string }
  data: { ask?: { questions: { prompt: string; options?: { label: string }[] }[] } }
}

export async function pendingQuestions(source: { name: string; chat: string }, sessions: SessionRecord[], signal: AbortSignal) {
  const binary = await resolveOrcaBinary()
  if (!binary) return []
  const args = ['bot', 'item', 'list', '--bot', source.name, '--status', 'needs_you', '--limit', '100']
  if (source.chat) args.push('--chat', source.chat)
  const found = await runOrcaJson<{items: Item[]}>(binary, [...args, '--environment', 'local'], signal)
  if (!found.ok) throw new Error('Orca item list unavailable')
  const byChat = new Map(sessions.map(rec => [rec.orcaSessionId, rec]))
  const pending = []
  for (const item of found.result?.items ?? []) {
    const id = item.chat?.id
    const topic = byChat.get(id)
    if (!id || !topic?.lastFeishuTriggerTimeMs || item.owner?.name !== source.name || item.status !== 'needs_you') continue
    const detail = await runOrcaJson<{item: Item; events: ItemEvent[]}>(binary,
      ['bot', 'item', 'show', String(item.number), '--environment', 'local'], signal)
    const current = detail.result?.item
    if (!detail.ok || current?.status !== 'needs_you' || current.uid !== item.uid || current.chat?.id !== id) continue
    const event = detail.result?.events.slice().reverse().find(e => e.data.ask)
    if (!event?.data.ask || event.actor.kind !== 'bot' || event.actor.chatId !== id) continue
    if (!(event.at >= topic.lastFeishuTriggerTimeMs)) continue
    // Only the structured question and choices are shareable. No logs, context, comments or answers.
    const lines = event.data.ask.questions.map(q =>
      [q.prompt, ...(q.options ?? []).map(o => '· ' + o.label)].join('\n'))
    if (!lines.length) continue
    const body = lines.join('\n\n').replaceAll('<', '＜').slice(0, 1500)
    pending.push({ topic, id, key: item.uid + '/' + event.id,
      text: `Orca 任务 #${item.number} 待确认\n${body}\n\n请在 Orca 任务 #${item.number} 中答复。` })
  }
  return pending
}
