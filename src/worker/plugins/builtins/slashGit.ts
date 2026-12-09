import type { BridgePlugin, PluginExecResult } from '../types'

async function runGit(
  exec: (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<PluginExecResult>,
  cwd: string,
  args: string[]
): Promise<string> {
  const res = await exec('git', args, { cwd, timeoutMs: 8000 })
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || `git exited with code ${res.exitCode}`)
  }
  return res.stdout.trim()
}

export const slashGitPlugin: BridgePlugin = {
  meta: {
    id: 'slash-git',
    name: 'Git 快捷命令',
    nameEn: 'Git Slash Commands',
    version: '1.0.0',
    author: 'Feishu Agent Bridge',
    description:
      '支持 /git [status|branch|log|diff] 秒查绑定工作区 Git 状态；当 /git 后附带自然语言问题时，可自动附带 Git 上下文并放行给 Agent 处理。',
    descriptionEn:
      'Run read-only /git [status|branch|log|diff] directly in the bound workspace; optionally enrich natural-language /git queries with Git context and pass through to the Agent.',
    category: 'command',
    builtin: true,
    defaultEnabled: true,
    commands: ['git'],
    hooks: ['onCommand'],
    configSchema: [
      {
        key: 'logCount',
        label: '最近提交条数 (/git log)',
        labelEn: 'Recent commits (/git log)',
        type: 'number',
        defaultValue: 8
      },
      {
        key: 'passNaturalLanguageToAgent',
        label: '自然语言放行给 Agent（附带 Git 上下文）',
        labelEn: 'Pass natural-language queries to Agent with Git context',
        description:
          '例如发送「/git 总结最近改动」时，不拦截，自动注入 git status 与最近提交后交给 Agent。',
        descriptionEn:
          'When enabled, messages like "/git summarize recent changes" continue to the Agent with git status & log attached.',
        type: 'boolean',
        defaultValue: true
      }
    ]
  },

  async onCommand(ctx) {
    if (ctx.command !== 'git') return { action: 'pass' }

    const cwd = ctx.bot.cwd?.trim()
    if (!cwd) {
      return {
        action: 'handled',
        reply: '⚠️ 当前机器人未绑定本地工作区目录，无法执行 /git。请先在「Agent 与触发」中绑定工作区。'
      }
    }

    const sub = ctx.args.split(/\s+/)[0]?.toLowerCase() || 'status'
    const logCount = Math.min(30, Math.max(1, Number(ctx.config.logCount) || 8))

    if (sub === 'status' || sub === 'st') {
      try {
        const out = await runGit(ctx.exec, cwd, ['status', '-sb'])
        return {
          action: 'handled',
          reply: `📦 Git Status (${cwd})\n\`\`\`\n${out || '(clean)'}\n\`\`\``
        }
      } catch (err) {
        return { action: 'handled', reply: `❌ git status 失败：${err instanceof Error ? err.message : String(err)}` }
      }
    }

    if (sub === 'branch' || sub === 'br') {
      try {
        const out = await runGit(ctx.exec, cwd, ['branch', '-a', '--no-color'])
        return {
          action: 'handled',
          reply: `🌿 Git Branches\n\`\`\`\n${out || '(none)'}\n\`\`\``
        }
      } catch (err) {
        return { action: 'handled', reply: `❌ git branch 失败：${err instanceof Error ? err.message : String(err)}` }
      }
    }

    if (sub === 'log') {
      try {
        const out = await runGit(ctx.exec, cwd, ['log', `-n`, String(logCount), '--oneline', '--decorate=short'])
        return {
          action: 'handled',
          reply: `📜 最近 ${logCount} 条提交\n\`\`\`\n${out || '(no commits)'}\n\`\`\``
        }
      } catch (err) {
        return { action: 'handled', reply: `❌ git log 失败：${err instanceof Error ? err.message : String(err)}` }
      }
    }

    if (sub === 'diff') {
      try {
        const out = await runGit(ctx.exec, cwd, ['diff', '--stat'])
        return {
          action: 'handled',
          reply: `📝 Git Diff Stat\n\`\`\`\n${out || '(no unstaged changes)'}\n\`\`\``
        }
      } catch (err) {
        return { action: 'handled', reply: `❌ git diff 失败：${err instanceof Error ? err.message : String(err)}` }
      }
    }

    // Content-based decision: natural language after `/git ...` -> enrich & continue to Agent
    if (ctx.config.passNaturalLanguageToAgent !== false && ctx.args.length > 0) {
      let extraContext = ''
      try {
        const [st, lg] = await Promise.all([
          runGit(ctx.exec, cwd, ['status', '-sb']).catch(() => ''),
          runGit(ctx.exec, cwd, ['log', '-n', '5', '--oneline']).catch(() => '')
        ])
        extraContext = `[Git Context for ${cwd}]\nStatus:\n${st || '(clean)'}\n\nRecent commits:\n${lg || '(none)'}`
      } catch {
        // Best-effort enrichment
      }
      return {
        action: 'continue',
        modifiedText: ctx.args,
        ...(extraContext ? { extraContext } : {})
      }
    }

    return {
      action: 'handled',
      reply: '用法：`/git status` | `/git branch` | `/git log` | `/git diff`'
    }
  }
}
