import type { LogStore } from '../store/logStore'
import { PluginManager } from './manager'
import { replyRedactorPlugin } from './builtins/replyRedactor'
import { slashCustomPlugin } from './builtins/slashCustom'
import { slashGitPlugin } from './builtins/slashGit'
import { slashUsagePlugin } from './builtins/slashUsage'

export { PluginManager } from './manager'
export * from './types'

export function createPluginManager(logs: LogStore): PluginManager {
  const manager = new PluginManager(logs)
  manager.register(slashGitPlugin)
  manager.register(slashUsagePlugin)
  manager.register(slashCustomPlugin)
  manager.register(replyRedactorPlugin)
  return manager
}
