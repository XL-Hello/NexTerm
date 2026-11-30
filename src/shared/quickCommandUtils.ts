import type { QuickCommandEnvType, QuickCommandScope, QuickCommandsExportFile, TerminalSourceKind } from './types'

export function getQuickCommandEnv(value: unknown): QuickCommandEnvType | undefined {
  if (value === 'all' || value === 'ssh' || value === 'local' || value === 'wsl' || value === 'adb') return value
  return undefined
}

export function canRunQuickCommandInAdbContext(environment: QuickCommandEnvType, terminal?: TerminalSourceKind): boolean {
  if (environment === 'adb') return terminal === 'adb'
  return terminal !== 'adb' || environment === 'all'
}

export const DEFAULT_QUICK_COMMAND_GROUP_ID = 'default-global-group'
export const DEFAULT_QUICK_COMMAND_GROUP_NAME = '默认分组'

/**
 * Normalizes line endings from Windows CRLF (\r\n) or CR (\r) to Linux LF (\n)
 * so Linux shells never see stray ^M characters.
 * - appendNewline = true (direct execute): guarantees trailing '\n'
 * - appendNewline = false (fill-only): strips trailing newlines so user can edit before pressing Enter
 */
export function normalizeQuickCommandForPty(command: string, appendNewline: boolean): string {
  const lf = command.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (appendNewline) {
    const trimmedRight = lf.replace(/\n+$/, '')
    return `${trimmedRight}\n`
  }
  return lf.replace(/\n+$/, '')
}

/**
 * Cleans terminal selection text for clipboard copy or saving as a Quick Command:
 * normalizes line endings to LF (\n) and strips trailing spaces/tabs from every line.
 */
export function cleanTerminalSelectionForCopy(rawText: string): string {
  return rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
}

/**
 * Normalizes clipboard text before pasting into a Linux PTY (\r\n / \r -> \n).
 */
export function normalizeClipboardForPaste(rawText: string): string {
  return rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/**
 * Splits a multi-line quick command into executable non-empty lines:
 * normalizes \r\n / \r to \n, removes pure blank lines, and preserves each line's content
 * so callers can write each line followed by Enter (\r) sequentially.
 */
export function splitQuickCommandLinesForExecution(command: string): string[] {
  return command
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((line) => line.trim().length > 0)
}

export function countCommandLines(command: string): number {
  const lf = command.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, '')
  if (!lf) return 0
  return lf.split('\n').length
}

export function getCommandFirstLine(command: string): string {
  const lf = command.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const first = lf.split('\n').find((line) => line.trim().length > 0) ?? ''
  return first.trim()
}

export function validateQuickCommandsExportFile(
  raw: unknown
): { ok: true; data: QuickCommandsExportFile } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '导入文件格式无效：根节点必须为 JSON 对象' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== 1) {
    return { ok: false, error: `不支持的快捷命令文件版本（schemaVersion=${String(obj.schemaVersion)}）` }
  }
  if (!Array.isArray(obj.groups)) {
    return { ok: false, error: '导入文件缺少合法的 groups 数组' }
  }

  const sanitizedGroups: QuickCommandsExportFile['groups'] = []
  for (const g of obj.groups) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) {
      return { ok: false, error: '导入文件包含无效的分组结构' }
    }
    const gObj = g as Record<string, unknown>
    const name = typeof gObj.name === 'string' ? gObj.name.trim() : ''
    const scope: QuickCommandScope = gObj.scope === 'server' ? 'server' : 'global'
    const envType = getQuickCommandEnv(gObj.envType) ?? 'all'
    if (!name) {
      return { ok: false, error: '导入文件存在空名称的分组' }
    }
    if (!Array.isArray(gObj.commands)) {
      return { ok: false, error: `分组「${name}」缺少 commands 数组` }
    }
    const commands: QuickCommandsExportFile['groups'][number]['commands'] = []
    for (const c of gObj.commands) {
      if (!c || typeof c !== 'object' || Array.isArray(c)) {
        return { ok: false, error: `分组「${name}」包含无效的命令项` }
      }
      const cObj = c as Record<string, unknown>
      const cName = typeof cObj.name === 'string' ? cObj.name.trim() : ''
      const cCmd = typeof cObj.command === 'string' ? cObj.command : ''
      if (!cName || !cCmd.trim()) {
        continue
      }
      const commandEnv = getQuickCommandEnv(cObj.envType)
      commands.push({
        ...(commandEnv ? { envType: commandEnv } : {}),
        name: cName,
        command: cCmd,
        confirmBeforeRun: Boolean(cObj.confirmBeforeRun),
        description: typeof cObj.description === 'string' && cObj.description.trim()
          ? cObj.description.trim()
          : undefined
      })
    }
    sanitizedGroups.push({ name, scope, envType, commands })
  }

  return {
    ok: true,
    data: {
      schemaVersion: 1,
      app: 'NexTerm',
      appVersion: typeof obj.appVersion === 'string' ? obj.appVersion : undefined,
      exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
      groups: sanitizedGroups
    }
  }
}
