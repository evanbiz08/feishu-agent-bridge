import type { BridgePlugin } from '../types'

export const slashUsagePlugin: BridgePlugin = {
  meta: {
    id: 'slash-usage',
    name: '状态与用量统计',
    nameEn: 'Bot Usage & Stats',
    version: '1.0.0',
    author: 'Feishu Agent Bridge',
    description: '发送 /usage 或 /stats 秒查当前机器人的连接状态、今日消息数、任务成功率与平均耗时，不消耗 Agent 资源。',
    descriptionEn:
      'Instantly reply to /usage or /stats with bot connection state, today message count, success rate, and average duration without invoking the Agent.',
    category: 'command',
    builtin: true,
    defaultEnabled: true,
    commands: ['usage', 'stats'],
    hooks: ['onCommand'],
    configSchema: []
  },

  onCommand(ctx) {
    if (ctx.command !== 'usage' && ctx.command !== 'stats') {
      return { action: 'pass' }
    }

    const { stats, runtime, bot } = ctx
    const rate =
      stats.totalTasks === 0
        ? '—'
        : `${Math.round((stats.successTasks / stats.totalTasks) * 100)}% (${stats.successTasks}/${stats.totalTasks})`
    const avgSec = stats.totalTasks === 0 ? '—' : `${(stats.avgDurationMs / 1000).toFixed(1)}s`
    const lines = [
      `📊 ${bot.name} 运行统计`,
      `- 连接状态：${runtime.state}`,
      `- 今日消息：${stats.todayMessages}`,
      `- 任务成功率：${rate}`,
      `- 平均耗时：${avgSec}`,
      `- 进行中任务：${runtime.activeTasks}`
    ]
    return {
      action: 'handled',
      reply: lines.join('\n')
    }
  }
}
