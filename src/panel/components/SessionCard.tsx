import { useEffect, useState } from 'preact/hooks'
import type { BotView, FeishuChatType, SessionRecord } from '../../shared/types'
import type { Dictionary } from '../i18n'
import { requestWorker } from '../rpc'
import { GroupMessageComposer } from './GroupMessageComposer'
import { SessionTarget } from './SessionTarget'

export function chatTypeLabel(chatType: FeishuChatType, t: Dictionary): string {
  switch (chatType) {
    case 'topic':
      return t.chatTypeTopic
    case 'group':
      return t.chatTypeGroup
    default:
      return t.chatTypeP2P
  }
}

function sessionPrimaryTitle(sess: SessionRecord): string {
  if (sess.chatType === 'topic') {
    if (sess.threadId) return sess.threadId
    const parts = sess.sessionKey.split(':')
    return parts[2] || sess.sessionKey
  }
  return sess.senderOpenId || sess.chatId || sess.sessionKey
}

export function SessionCard({ session: sess, bot, t, notify, onClear }: {
  session: SessionRecord
  bot: BotView
  t: Dictionary
  notify: (message: string) => void
  onClear: () => void
}) {
  const isGroup = sess.chatType === 'group'
  const [groupName, setGroupName] = useState<string | null>(null)

  useEffect(() => {
    if (!isGroup) return
    let current = true
    void requestWorker('sessions.groupName', { botId: sess.botId, sessionKey: sess.sessionKey })
      .then(({ name }) => { if (current) setGroupName(name) })
      .catch(() => { if (current) setGroupName(null) })
    return () => { current = false }
  }, [isGroup, sess.botId, sess.sessionKey, bot.config.appId, bot.config.domain, bot.runtime.connectedAt])

  return (
    <div class="fab-session-card">
      <div class="fab-row-between">
        <div class="fab-scroll-row" style="min-width: 0;">
          <span class="fab-badge">
            {chatTypeLabel(sess.chatType, t)}
          </span>
          <strong class={isGroup ? 'fab-group-name' : 'fab-session-id'} title={isGroup ? groupName || sess.chatId : sess.sessionKey}>
            {isGroup ? groupName || t.groupNameUnavailable : sessionPrimaryTitle(sess)}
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
          onClick={onClear}
        >
          {t.clearSession}
        </button>
      </div>
      {isGroup && <div class="fab-group-id">ID: {sess.chatId}</div>}
      <SessionTarget
        botId={sess.botId}
        sessionKey={sess.sessionKey}
        t={t}
        notify={notify}
      />
      {isGroup && (
        <GroupMessageComposer session={sess} enabled={bot.config.enabled} target={groupName || sess.chatId} t={t} />
      )}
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
  )
}
