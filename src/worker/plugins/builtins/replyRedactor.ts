import type { BridgePlugin } from '../types'

const BUILTIN_PATTERNS: Array<{ name: string; regex: RegExp; mask: string }> = [
  { name: 'sk-key', regex: /\b(sk-[a-zA-Z0-9_-]{16,})\b/g, mask: '[REDACTED_API_KEY]' },
  { name: 'github-pat', regex: /\b(gh[pousr]_[a-zA-Z0-9]{20,})\b/g, mask: '[REDACTED_GH_TOKEN]' },
  { name: 'bearer', regex: /(Bearer\s+)[a-zA-Z0-9._-]{20,}/gi, mask: '$1[REDACTED_TOKEN]' },
  {
    name: 'private-key',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    mask: '[REDACTED_PRIVATE_KEY]'
  }
]

export const replyRedactorPlugin: BridgePlugin = {
  meta: {
    id: 'reply-redactor',
    name: '回复敏感信息脱敏',
    nameEn: 'Reply Secret Redactor',
    version: '1.0.0',
    author: 'Feishu Agent Bridge',
    description:
      '在 Agent 回复发往飞书前（afterReply），自动打码 API Key、GitHub Token、私钥片段以及自定义敏感词，适合群聊防泄漏。',
    descriptionEn:
      'Automatically masks API keys, GitHub tokens, private keys, and custom keywords in Agent replies (afterReply) before sending to Feishu.',
    category: 'postprocess',
    builtin: true,
    defaultEnabled: false,
    hooks: ['afterReply'],
    configSchema: [
      {
        key: 'maskBuiltinSecrets',
        label: '自动打码常见密钥（sk- / ghp_ / Bearer / Private Key）',
        labelEn: 'Mask common secrets (sk- / ghp_ / Bearer / Private Key)',
        type: 'boolean',
        defaultValue: true
      },
      {
        key: 'customKeywords',
        label: '自定义脱敏词（逗号或换行分隔）',
        labelEn: 'Custom redacted keywords (comma or newline separated)',
        placeholder: 'INTERNAL_SECRET, 10.0.0.1',
        type: 'tags',
        defaultValue: []
      }
    ]
  },

  afterReply(ctx) {
    let text = ctx.replyText
    let changed = false

    if (ctx.config.maskBuiltinSecrets !== false) {
      for (const p of BUILTIN_PATTERNS) {
        const next = text.replace(p.regex, p.mask)
        if (next !== text) {
          text = next
          changed = true
        }
      }
    }

    const custom = Array.isArray(ctx.config.customKeywords)
      ? ctx.config.customKeywords.map(String).filter(Boolean)
      : []
    for (const kw of custom) {
      if (text.includes(kw)) {
        text = text.split(kw).join('[REDACTED]')
        changed = true
      }
    }

    if (changed) {
      ctx.log('info', 'Redacted sensitive content before sending to Feishu')
      return { replyText: text }
    }
    return undefined
  }
}
