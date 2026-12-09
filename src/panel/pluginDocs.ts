export const PLUGIN_STARTER_TEMPLATE = `export default {
  meta: {
    id: 'my-custom-plugin',
    name: '自定义示例插件',
    version: '1.0.0',
    author: 'Community',
    description: '演示斜杠命令拦截、消息增强、卡片发送与持久化存储。',
    category: 'command',
    defaultEnabled: true,
    commands: ['hello'],
    configSchema: [
      {
        key: 'tip',
        label: '说明：插件支持来消息、回复消息、卡片点击与报错全链路钩子。',
        type: 'notice'
      },
      {
        key: 'greeting',
        label: '打招呼前缀',
        type: 'string',
        defaultValue: '你好'
      },
      {
        key: 'intercept',
        label: '直接回复并拦截（不交给 Agent）',
        type: 'boolean',
        defaultValue: true
      }
    ]
  },

  async onCommand(ctx) {
    if (ctx.command !== 'hello') return { action: 'pass' }
    const count = ((await ctx.storage.get('count')) || 0) + 1
    await ctx.storage.set('count', count)

    const prefix = String(ctx.config.greeting || '你好')
    if (ctx.config.intercept) {
      await ctx.sendMarkdownCard('👋 Hello Plugin', \`**\${prefix}，\${ctx.args || '世界'}！**\\n\\n累计触发次数：\${count}\`)
      return { action: 'handled' }
    }
    return {
      action: 'continue',
      reply: '已触发 /hello，正在交给 Agent 处理…',
      modifiedText: ctx.args || '请打个招呼',
      extraContext: \`[插件上下文] 用户偏好前缀：\${prefix}（第 \${count} 次调用）\`
    }
  }
}
`

export const PLUGIN_STARTER_TEMPLATE_EN = `export default {
  meta: {
    id: 'my-custom-plugin',
    name: 'My Custom Plugin',
    version: '1.0.0',
    author: 'Community',
    description: 'Demonstrates slash command interception, Markdown cards, and storage.',
    category: 'command',
    defaultEnabled: true,
    commands: ['hello'],
    i18n: {
      zh: {
        name: '自定义示例插件',
        description: '演示斜杠命令拦截、Markdown 卡片与持久化存储。',
        fields: {
          greeting: { label: '打招呼前缀' },
          intercept: { label: '直接回复并拦截（不交给 Agent）' }
        }
      }
    },
    configSchema: [
      {
        key: 'greeting',
        label: 'Greeting Prefix',
        type: 'string',
        defaultValue: 'Hello'
      },
      {
        key: 'intercept',
        label: 'Reply & intercept (skip Agent)',
        type: 'boolean',
        defaultValue: true
      }
    ]
  },

  async onCommand(ctx) {
    if (ctx.command !== 'hello') return { action: 'pass' }
    const count = ((await ctx.storage.get('count')) || 0) + 1
    await ctx.storage.set('count', count)

    const prefix = String(ctx.config.greeting || 'Hello')
    if (ctx.config.intercept) {
      await ctx.sendMarkdownCard('👋 Hello Plugin', \`**\${prefix}, \${ctx.args || 'World'}!**\\n\\nTotal calls: \${count}\`)
      return { action: 'handled' }
    }
    return {
      action: 'continue',
      reply: 'Triggered /hello, forwarding to Agent…',
      modifiedText: ctx.args || 'Say hello',
      extraContext: \`[Plugin Context] Preferred greeting: \${prefix} (call #\${count})\`
    }
  }
}
`

export const PLUGIN_API_DOC_MD_EN = `# Plugin SDK Documentation

External plugins are single ESM files stored in:
\`~/.feishu-agent-bridge/plugins/<name>.mjs\`

## 1. Inbound Hooks (Feishu -> Agent)
- **onMessage(ctx)**: Runs on every accepted Feishu message (earliest entry)
  - Extra fields: \`rawText\`, \`messageType\`, \`attachmentCount\`
  - Return: \`{ action: 'handled', reply?, card? }\` | \`{ action: 'continue', reply?, card?, modifiedText?, extraContext? }\` | \`{ action: 'pass' }\`
- **onCommand(ctx)**: Runs on \`/cmd\` slash commands
  - Extra fields: \`command\`, \`args\`, \`rawText\`; same return contract as \`onMessage\`
- **beforePrompt(ctx)**: Runs right before dispatching to Orca Agent
  - Extra fields: \`prompt\`
  - Return: \`{ prompt?, extraContext?, abort?, reply?, card? }\`

## 2. Outbound Hooks (Agent -> Feishu)
- **afterReply(ctx)**: Runs after Agent finishes, before sending to Feishu (redaction / rewrite / custom card)
  - Extra fields: \`prompt\`, \`replyText\`, \`ok\`, \`durationMs\`
  - Return: \`{ replyText?, suppress?, extraReply?, extraCard? }\`
- **afterSend(ctx)**: Runs after the reply is delivered to Feishu (archival / metrics)
  - Extra fields: \`prompt\`, \`replyText\`, \`ok\`, \`durationMs\`, \`sentMessageId\`

## 3. Interactive & Lifecycle Hooks
- **onCardAction(ctx)**: Feishu interactive card button callback
  - Fields: \`actionValue\`, \`operatorOpenId\`, \`openMessageId\`, \`storage\`, \`sendMessage\`
  - Return: \`{ handled: true, toast?: 'Message' }\`
- **onError(ctx)**: Runs when an Agent task fails (alerts / diagnostics)

## 4. Context APIs (ctx)
- \`ctx.locale\`: Active locale (\`'zh' | 'en'\`) for localized replies
- \`await ctx.reply(text)\`: Reply with plain text
- \`await ctx.sendMarkdownCard(title, md, footer?)\`: Send a Feishu Markdown card
- \`await ctx.sendCard(cardJson)\`: Send a raw Feishu interactive card JSON
- \`await ctx.sendMessage(chatId, text)\`: Send a message to any chat_id
- \`await ctx.storage.get / set / delete\`: Scoped JSON key-value persistence
- \`await ctx.exec(cmd, args, { cwd?, timeoutMs? })\`: Cross-platform CLI runner
- \`ctx.log('info' | 'warn' | 'error', msg)\`: Write to the Logs tab

## 5. UI Components (configSchema) & i18n
- Types: \`boolean\`, \`string\`, \`password\`, \`number\`, \`select\`, \`textarea\`, \`tags\`, \`kv\`, \`notice\`, \`divider\`
- Multi-language: use \`meta.i18n[locale]\` (\`{ name, description, fields: { [key]: { label, description, placeholder } } }\`) or \`nameEn\` / \`labelEn\`.

## 6. Minimal Example
\`\`\`js
export default {
  meta: { id: 'demo', name: 'Demo', version: '1.0.0', hooks: ['onCommand'], configSchema: [] },
  async onCommand(ctx) {
    if (ctx.command !== 'hi') return { action: 'pass' }
    await ctx.sendMarkdownCard('Hi', 'Args: ' + (ctx.args || 'none'))
    return { action: 'handled' }
  }
}
\`\`\``

export const PLUGIN_API_DOC_MD = `# 插件开发接口文档 (Plugin SDK)

外部插件为单个 ESM 文件，存放于：
\`~/.feishu-agent-bridge/plugins/<name>.mjs\`

## 一、来消息链路（Inbound）
- **onMessage(ctx)**：收到任意通过规则的消息（最早入口）
  - 额外字段：\`rawText\`, \`messageType\`, \`attachmentCount\`
  - 返回：\`{ action: 'handled', reply?, card? }\` | \`{ action: 'continue', reply?, card?, modifiedText?, extraContext? }\` | \`{ action: 'pass' }\`
- **onCommand(ctx)**：收到 \`/cmd\` 斜杠命令时触发
  - 额外字段：\`command\`, \`args\`, \`rawText\`，返回值同 \`onMessage\`
- **beforePrompt(ctx)**：发给 Orca Agent 前触发
  - 额外字段：\`prompt\`
  - 返回：\`{ prompt?, extraContext?, abort?, reply?, card? }\`

## 二、回复消息链路（Outbound）
- **afterReply(ctx)**：Agent 完成后、回发飞书前触发（脱敏 / 改写 / 替代发送）
  - 额外字段：\`prompt\`, \`replyText\`, \`ok\`, \`durationMs\`
  - 返回：\`{ replyText?, suppress?, extraReply?, extraCard? }\`
- **afterSend(ctx)**：回复送达飞书后触发（归档 / 埋点）
  - 额外字段：\`prompt\`, \`replyText\`, \`ok\`, \`durationMs\`, \`sentMessageId\`

## 三、交互与生命周期（Interactive & Lifecycle）
- **onCardAction(ctx)**：飞书交互卡片按钮点击回调
  - 字段：\`actionValue\`, \`operatorOpenId\`, \`openMessageId\`, \`storage\`, \`sendMessage\`
  - 返回：\`{ handled: true, toast?: '提示文案' }\`
- **onError(ctx)**：Agent 任务执行报错时触发（告警 / 诊断）
  - 额外字段：\`prompt\`, \`error\`, \`durationMs\`

## 四、上下文能力 API（ctx）
- \`await ctx.reply(text)\`：回复文本到当前会话/话题
- \`await ctx.sendMarkdownCard(title, md, footer?)\`：一键发标准飞书 Markdown 卡片
- \`await ctx.sendCard(cardJson)\`：发送自定义飞书交互卡片
- \`await ctx.sendMessage(chatId, text)\`：主动向任意群/私聊发消息
- \`await ctx.storage.get / set / delete\`：插件专属 JSON 持久化存储
- \`await ctx.exec(cmd, args, { cwd?, timeoutMs? })\`：跨平台执行本机命令（支持 Windows/macOS）
- \`ctx.log('info' | 'warn' | 'error', msg)\`：写入日志面板

## 五、面板内置 UI 组件（configSchema）
- \`boolean\`：开关勾选行
- \`string\` / \`password\`：单行文本 / 密码掩码输入
- \`number\`：数字输入（支持 \`min\` / \`max\`）
- \`select\`：下拉选择（\`options: [{ value, label }]\`）
- \`textarea\`：多行文本 / 规则编辑器
- \`tags\`：标签列表（存为 \`string[]\`）
- \`kv\`：键值对映射（每行 \`key=value\`，存为 \`Record<string, string>\`）
- \`notice\` / \`divider\`：只读提示条 / 分组标题

## 六、最小示例
\`\`\`js
export default {
  meta: { id: 'demo', name: '示例', version: '1.0.0', hooks: ['onCommand'], configSchema: [] },
  async onCommand(ctx) {
    if (ctx.command !== 'hi') return { action: 'pass' }
    await ctx.sendMarkdownCard('Hi', '收到参数：' + (ctx.args || '无'))
    return { action: 'handled' }
  }
}
\`\`\``
