import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ownsFeishuPrompt } from './feishuTurn'

// Native Chat Stop is a turn-targeted Orca runtime operation, not `agent send --now`.
// Only use the local CLI profile's socket. Never forward its credentials to a paired host.
async function localRuntime() {
  const profile = process.env.ORCA_USER_DATA_PATH || (process.platform === 'darwin'
    ? join(homedir(), 'Library/Application Support/orca')
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca'))
  const metadata = join(profile, 'orca-runtime.json')
  const uid = process.getuid?.()
  const trustedDir = async (path: string) => {
    const st = await lstat(path)
    return st.isDirectory() && st.uid === uid && !(st.mode & 0o022)
  }
  const file = await lstat(metadata)
  if (uid === undefined || !await trustedDir(profile) || !file.isFile() || file.uid !== uid || file.mode & 0o022) throw Error('runtime unavailable')
  const meta = JSON.parse(await readFile(metadata, 'utf8'))
  const endpoint = (meta.transports ?? [meta.transport]).find((t?: {kind: string}) => t?.kind === 'unix')?.endpoint
  if (typeof endpoint !== 'string' || !isAbsolute(endpoint) || !await trustedDir(dirname(endpoint)) || !meta.authToken) throw Error('runtime unavailable')
  const socketFile = await lstat(endpoint)
  if (!socketFile.isSocket() || socketFile.uid !== uid) throw Error('runtime unavailable')
  return async function rpc<T>(method: 'agentSession.history' | 'agentSession.item' | 'agentSession.cancel', params: object): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = randomUUID()
      const socket = createConnection(endpoint)
      const fail = () => { socket.destroy(); reject(Error('Orca runtime request failed')) }
      const timer = setTimeout(fail, 3000)
      socket.once('connect', () => socket.write(JSON.stringify({ id, method, params, authToken: meta.authToken }) + '\n'))
      socket.once('error', fail).once('close', () => { clearTimeout(timer); reject(Error('Orca runtime closed')) })
      socket.setEncoding('utf8')
      let pending = ''
      socket.on('data', data => {
        pending += data
        if (pending.length > 8 * 1024 * 1024) return fail()
        let end: number
        while ((end = pending.indexOf('\n')) >= 0) {
          try {
            const frame = JSON.parse(pending.slice(0, end)); pending = pending.slice(end + 1)
            if ('_keepalive' in frame) continue
            if (frame.id !== id || frame.ok !== true) return fail()
            resolve(frame.result); socket.destroy(); return
          } catch { return fail() }
        }
      })
    })
  }
}

type Item = { itemId: string; agentId?: string; body: { kind: string; role?: string; blocks?: {type: string; text?: string}[] } }
type Page = { sessionId: string; fence?: number; items: Item[]; latestTurn?: { turn: { turnId: string; state: string; userItemId?: string } } }

export async function stopLocalChatTurn(sessionId: string, taskId: string): Promise<string> {
  let submitted = false
  try {
    const rpc = await localRuntime()
    const history = async (limit: number) => {
      const result = await rpc<{ok: boolean; page: Page}>('agentSession.history', { sessionId, direction: 'tail', limit })
      if (!result.ok || result.page.sessionId !== sessionId) throw Error('no matching session')
      return result.page
    }
    // Dispatch may still be publishing the opening user row. Never cancel the preceding turn.
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) await delay(300)
      const page = await history(20)
      const turn = page.latestTurn?.turn
      if (!turn?.turnId || !turn.userItemId) continue
      const opener = page.items.find(i => i.itemId === turn.userItemId) ??
        (await rpc<{item: Item | null}>('agentSession.item', { sessionId, itemId: turn.userItemId })).item
      const text = opener?.body.blocks?.find(b => b.type === 'text')?.text
      if (!opener || opener.agentId || opener.body.kind !== 'message' || opener.body.role !== 'user' || !text || !ownsFeishuPrompt(text, taskId)) continue
      if (turn.state === 'interrupted' || turn.state === 'completed') return '对应 Orca 轮次已结束。'
      if (turn.state !== 'running' || !Number.isSafeInteger(page.fence)) break
      const fields = { turnId: turn.turnId }
      const method = 'agentSession.cancel'
      // Orca fingerprints canonical JSON (keys in lexical order), including the captured turn ID.
      const payloadFingerprint = createHash('sha256').update(JSON.stringify({ fields, method, sessionId })).digest('hex')
      submitted = true
      const receipt = await rpc<{ok: boolean; value?: {turnId?: string; cancelled: boolean}}>(method, {
        envelope: { sessionId, expectedRuntimeFence: page.fence, clientOperationId: `${Date.now()}-${randomUUID().replaceAll('-', '')}`, payloadFingerprint }, ...fields
      })
      if (!receipt.ok) return 'Orca 未接受本轮停止请求，请在 Orca 中检查。'
      if (receipt.value?.turnId !== turn.turnId) break
      for (let poll = 0; poll < 6; poll++) {
        if (poll) await delay(350)
        const latest = (await history(1)).latestTurn?.turn
        if (latest?.turnId !== turn.turnId) break
        if (latest.state === 'interrupted') return 'Orca 已确认本轮已停止。'
        if (latest.state === 'completed') return '对应 Orca 轮次已结束。'
      }
      break
    }
  } catch { /* An unavailable host or uncertain write never proves that the provider stopped. */ }
  return submitted ? '已请求停止，未确认 Orca 本轮已结束，请在 Orca 中检查。' : '未能核实对应 Orca 轮次，未发送停止请求，请在 Orca 中检查。'
}
