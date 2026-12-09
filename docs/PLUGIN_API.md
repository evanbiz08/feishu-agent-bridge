# Feishu Agent Bridge — 插件开发接口文档 (Plugin SDK)

Feishu Agent Bridge 为社区插件暴露了 **飞书来消息（Inbound）** 与 **回复消息（Outbound）** 两条完整链路上的标准钩子，以及自动渲染配置表单的声明式 UI 组件。

外部插件以单个 ESM 文件（`.mjs` / `.js`）形式存放在：

```text
~/.feishu-agent-bridge/plugins/<your-plugin>.mjs
```

也可直接在面板「插件」Tab 点击 **「导入/安装插件」** 通过文件路径或粘贴代码一键安装。

---

## 1. 最小插件模板

```js
export default {
  meta: {
    id: 'my-hello-plugin',
    name: '示例插件',
    version: '1.0.0',
    author: 'Your Name',
    description: '演示斜杠命令拦截、消息增强与回复后处理。',
    category: 'command', // 'command' | 'context' | 'postprocess' | 'event'
    defaultEnabled: true,
    commands: ['hello'],
    configSchema: [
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
    const prefix = String(ctx.config.greeting || '你好')

    if (ctx.config.intercept) {
      // 执行并拦截：直接回复，不传给后续插件或 Agent
      return { action: 'handled', reply: `${prefix}，${ctx.args || '世界'}！` }
    }

    // 执行但不拦截：可先发一条消息、改写文本或注入上下文，继续交给 Agent
    return {
      action: 'continue',
      reply: `已收到 /hello，正在交给 Agent…`,
      modifiedText: ctx.args || '请打个招呼',
      extraContext: `[插件上下文] 用户偏好前缀：${prefix}`
    }
  }
}
```

---

## 2. 完整生命周期钩子（Hooks）

### A. 飞书来消息链路（Inbound）

按顺序依次触发：

1. **`onMessage(ctx)`**：收到任意通过规则校验的飞书消息时触发（最早入口）。
   - 额外字段：`ctx.rawText`、`ctx.messageType`、`ctx.attachmentCount`
   - 返回值：
     - `{ action: 'handled', reply?, card? }` — **执行并拦截**，终止后续钩子与 Agent
     - `{ action: 'continue', reply?, card?, modifiedText?, extraContext? }` — **执行但不拦截**，可改写消息或注入上下文
     - `{ action: 'pass' }` / `undefined` — 跳过
2. **`onCommand(ctx)`**：当消息以 `/` 开头时触发（在内置 `/new` `/stop` `/start` 之后）。
   - 额外字段：`ctx.command`（不含 `/` 的小写命令名）、`ctx.args`、`ctx.rawText`
   - 返回值同 `onMessage`（`handled` / `continue` / `pass`）。
3. **`beforePrompt(ctx)`**：多模态解析完成后、即将发给 Orca Agent 前触发。
   - 额外字段：`ctx.prompt`
   - 返回值：`{ prompt?, extraContext?, abort?, reply?, card? }`

### B. 回复消息链路（Outbound）

4. **`afterReply(ctx)`**：Agent 执行完毕、即将回发飞书前触发（适合脱敏、改写、自定义卡片）。
   - 额外字段：`ctx.prompt`、`ctx.replyText`、`ctx.ok`、`ctx.durationMs`
   - 返回值：`{ replyText?, suppress?, extraReply?, extraCard? }`
     - `suppress: true` 可阻止默认回发（例如插件自行发送了自定义卡片）
5. **`afterSend(ctx)`**：消息成功发到飞书后异步触发（适合归档、统计、通知）。
   - 额外字段：`ctx.prompt`、`ctx.replyText`、`ctx.ok`、`ctx.durationMs`

---

## 3. 上下文通用 API（`ctx`）

每个钩子都会收到统一的基础上下文 `ctx`：

| 字段 / 方法 | 说明 |
| --- | --- |
| `ctx.bot` | 当前 Bot 配置（`id`, `name`, `cwd`, `workspaceId`, `agentId` 等） |
| `ctx.stats` | 当前 Bot 运行统计（`todayMessages`, `totalTasks`, `successTasks`, `avgDurationMs`） |
| `ctx.runtime` | 当前连接状态与活跃任务数（`state`, `activeTasks`） |
| `ctx.config` | 当前 Bot 下该插件的配置对象（已合并 `configSchema` 默认值） |
| `ctx.chatId` / `ctx.chatType` / `ctx.threadId` / `ctx.senderOpenId` / `ctx.messageId` | 来源会话与消息元信息 |
| `await ctx.reply(text)` | 向当前会话/话题回复文本消息 |
| `await ctx.sendCard(cardJson)` | 向当前会话/话题发送自定义飞书交互卡片 |
| `await ctx.sendMessage(chatId, text)` | 主动向任意 `chat_id` 发送文本消息 |
| `ctx.log('info' \| 'warn' \| 'error', msg)` | 写入插件日志（在面板「日志」Tab 可见） |

---

## 4. 面板 UI 配置组件（`configSchema`）

插件无需手写前端代码，只需在 `meta.configSchema` 中声明字段，面板会自动渲染对应的 UI 组件并支持按 Bot 持久化与 `⌘S / Ctrl+S` 保存：

| `type` | 渲染组件 | 可选属性 |
| --- | --- | --- |
| `'boolean'` | 勾选开关行 (`CheckboxRow`) | `defaultValue: boolean` |
| `'string'` | 单行文本输入框 | `placeholder`, `defaultValue: string` |
| `'password'` | 密码/密钥输入框（掩码显示） | `placeholder`, `defaultValue: string` |
| `'number'` | 数字输入框 | `min`, `max`, `defaultValue: number` |
| `'select'` | 下拉选择框 | `options: [{ value, label, labelEn? }]` |
| `'textarea'` | 多行文本/规则/模板编辑器 | `placeholder`, `defaultValue: string` |
| `'tags'` | 标签列表输入（逗号或换行分隔，存为 `string[]`） | `placeholder`, `defaultValue: string[]` |
| `'notice'` | 提示说明条（只读展示，不存值） | `label`, `description` |
