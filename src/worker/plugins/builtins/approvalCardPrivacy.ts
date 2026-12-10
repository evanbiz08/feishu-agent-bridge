import type { BridgePlugin } from '../types'

const DOC = `### 审批卡隐私

启用后，确认卡第一行的 **Agent 名称** 仍会显示，但本地工作目录、工作区路径和模型会被隐藏。

- **显示工作目录** 打开：保持原有 \`Agent · 路径 · 模型\` 样式。
- **显示工作目录** 关闭：只显示 \`Agent\`，适合群聊、转发或截图场景。
- 该设置同时作用于待审批卡片，以及批准/取消后的卡片。
- 任务本身的工作目录不会改变，Agent 仍在原来的工作区执行。

插件只改确认卡的展示，不改变审批权限、任务内容或执行路径。`

const DOC_EN = `### Approval Card Privacy

When enabled, the confirmation card still shows the **agent name**, but hides the local working directory, workspace path and model.

- **Show working directory** on: keep the original \`Agent · path · model\` line.
- **Show working directory** off: show only \`Agent\`, suitable for group chats, forwards and screenshots.
- The setting applies to the pending card and the approved/rejected card.
- The task still runs in the same working directory; only the card presentation changes.

The plugin does not change approval permissions, task content or the execution path.`

export const approvalCardPrivacyPlugin: BridgePlugin = {
  meta: {
    id: 'approval-card-privacy',
    name: '审批卡隐藏工作目录',
    nameEn: 'Approval Card Privacy',
    version: '1.0.0',
    author: 'Feishu Agent Bridge',
    description: '隐藏审批卡中的本地工作目录，只显示 Agent 名称，适合群聊、转发和截图。',
    descriptionEn:
      'Hide local working directories from approval cards and show only the agent name.',
    category: 'presentation',
    builtin: true,
    defaultEnabled: false,
    hooks: ['beforeConfirm'],
    docs: DOC,
    docsEn: DOC_EN,
    configSchema: [
      {
        key: 'showWorkingDirectory',
        label: '在审批卡中显示工作目录',
        labelEn: 'Show working directory in approval cards',
        type: 'boolean',
        defaultValue: false,
        description: '关闭后确认卡只显示 Agent 名称，不显示本地路径和模型。',
        descriptionEn: 'When off, the confirmation card shows only the agent name.'
      }
    ]
  },

  beforeConfirm(ctx) {
    return { showWorkspace: ctx.config.showWorkingDirectory === true }
  }
}
