import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { QuickCommandsExportFile } from '@shared/types'
import {
  DEFAULT_QUICK_COMMAND_GROUP_ID,
  DEFAULT_QUICK_COMMAND_GROUP_NAME,
  cleanTerminalSelectionForCopy,
  countCommandLines,
  getCommandFirstLine,
  normalizeClipboardForPaste,
  normalizeQuickCommandForPty,
  splitQuickCommandLinesForExecution,
  validateQuickCommandsExportFile
} from '@shared/quickCommandUtils'
import { ConfigStore } from '../src/main/services/configStore'
import { SshSessionManager } from '../src/main/services/sshSessionManager'
import { TerminalManager } from '../src/main/services/terminalManager'
import { MockSshServer } from './helpers/mockSshServer'

function waitForOutput(
  outputs: Map<string, string>,
  terminalManager: TerminalManager,
  tabId: string,
  expectedSubstring: string,
  timeoutMs = 5000
): Promise<string> {
  const existing = outputs.get(tabId) ?? ''
  if (existing.includes(expectedSubstring)) {
    return Promise.resolve(existing)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      terminalManager.off('terminalData', listener)
      reject(
        new Error(
          `Timed out waiting for "${expectedSubstring}" in tab ${tabId}; got: ${JSON.stringify(
            outputs.get(tabId) ?? ''
          )}`
        )
      )
    }, timeoutMs)
    const listener = (payload: { tabId: string; data: string }) => {
      if (payload.tabId === tabId && (outputs.get(tabId) ?? '').includes(expectedSubstring)) {
        clearTimeout(timer)
        terminalManager.off('terminalData', listener)
        resolve(outputs.get(tabId) ?? '')
      }
    }
    terminalManager.on('terminalData', listener)
  })
}

describe('Quick Commands Utilities (normalization, line count, preview, validation)', () => {
  it('normalizes CRLF and CR line endings to LF for PTY execution and fill-only mode', () => {
    const crlfCmd = 'echo LINE1\r\necho LINE2\r\n\r\n'
    const runPayload = normalizeQuickCommandForPty(crlfCmd, true)
    expect(runPayload).toBe('echo LINE1\necho LINE2\n')
    expect(runPayload).not.toContain('\r')

    const fillPayload = normalizeQuickCommandForPty(crlfCmd, false)
    expect(fillPayload).toBe('echo LINE1\necho LINE2')
    expect(fillPayload).not.toContain('\r')
    expect(fillPayload.endsWith('\n')).toBe(false)

    const loneCrCmd = 'cd /app\rls -la\r'
    expect(normalizeQuickCommandForPty(loneCrCmd, true)).toBe('cd /app\nls -la\n')
    expect(normalizeQuickCommandForPty(loneCrCmd, false)).toBe('cd /app\nls -la')

    const singleLine = 'nvidia-smi'
    expect(normalizeQuickCommandForPty(singleLine, true)).toBe('nvidia-smi\n')
    expect(normalizeQuickCommandForPty(singleLine, false)).toBe('nvidia-smi')
  })

  it('counts command lines and extracts first non-empty line accurately', () => {
    expect(countCommandLines('')).toBe(0)
    expect(countCommandLines('\r\n\n')).toBe(0)
    expect(countCommandLines('df -h')).toBe(1)
    expect(countCommandLines('echo 1\r\necho 2\r\necho 3\r\n')).toBe(3)
    expect(countCommandLines('a\rb\rc')).toBe(3)

    expect(getCommandFirstLine('  \r\n  echo hello  \r\necho world')).toBe('echo hello')
    expect(getCommandFirstLine('   \n\t  ')).toBe('')
  })

  it('cleans terminal selection for copy by normalizing line endings and stripping trailing spaces/tabs while preserving indentation', () => {
    const rawSelection = '  if [ -f /etc/os-release ]; then   \t \r\n\t  cat /etc/os-release  \t\r    fi   \r\n   \t  '
    const cleaned = cleanTerminalSelectionForCopy(rawSelection)
    expect(cleaned).toBe('  if [ -f /etc/os-release ]; then\n\t  cat /etc/os-release\n    fi\n')
    expect(cleaned).not.toContain('\r')

    // Preserves leading indentation and multi-line structure across blank lines
    const multiline = '  line1   \r\n    \t  \r\n    line3\t\t'
    expect(cleanTerminalSelectionForCopy(multiline)).toBe('  line1\n\n    line3')
  })

  it('normalizes clipboard text for paste by converting CRLF and CR to LF while preserving intentional trailing newlines', () => {
    const crlfScript = 'echo PASTE_A\r\necho PASTE_B\r\n'
    const normalizedCrlf = normalizeClipboardForPaste(crlfScript)
    expect(normalizedCrlf).toBe('echo PASTE_A\necho PASTE_B\n')
    expect(normalizedCrlf).not.toContain('\r')
    expect(normalizedCrlf.endsWith('\n')).toBe(true)

    const multiTrailing = 'cd /app\rls -la\r\n\r\n'
    const normalizedMulti = normalizeClipboardForPaste(multiTrailing)
    expect(normalizedMulti).toBe('cd /app\nls -la\n\n')
    expect(normalizedMulti).not.toContain('\r')

    const noTrailing = 'echo NO_NEWLINE'
    expect(normalizeClipboardForPaste(noTrailing)).toBe('echo NO_NEWLINE')
  })

  it('splits multi-line quick commands into non-empty executable lines (normalizing CRLF/CR and skipping blank lines)', () => {
    const raw = '\r\n  cd /opt/app\r\n\r\n   \t \necho STEP_1\recho STEP_2\r\n\n'
    expect(splitQuickCommandLinesForExecution(raw)).toEqual([
      '  cd /opt/app',
      'echo STEP_1',
      'echo STEP_2'
    ])
    expect(splitQuickCommandLinesForExecution('   \r\n\t\n  ')).toEqual([])
    expect(splitQuickCommandLinesForExecution('nvidia-smi')).toEqual(['nvidia-smi'])
  })

  it('rejects malformed export JSON structures in validateQuickCommandsExportFile', () => {
    expect(validateQuickCommandsExportFile(null).ok).toBe(false)
    expect(validateQuickCommandsExportFile('string').ok).toBe(false)
    expect(validateQuickCommandsExportFile([]).ok).toBe(false)

    expect(validateQuickCommandsExportFile({ schemaVersion: 2, groups: [] }).ok).toBe(false)
    expect(validateQuickCommandsExportFile({ schemaVersion: '1', groups: [] }).ok).toBe(false)
    expect(validateQuickCommandsExportFile({ schemaVersion: 1 }).ok).toBe(false)
    expect(validateQuickCommandsExportFile({ schemaVersion: 1, groups: 'bad' }).ok).toBe(false)

    expect(validateQuickCommandsExportFile({ schemaVersion: 1, groups: [null] }).ok).toBe(false)
    expect(
      validateQuickCommandsExportFile({
        schemaVersion: 1,
        groups: [{ name: '   ', scope: 'global', commands: [] }]
      }).ok
    ).toBe(false)
    expect(
      validateQuickCommandsExportFile({
        schemaVersion: 1,
        groups: [{ name: 'Ops', scope: 'global', commands: 'not-array' }]
      }).ok
    ).toBe(false)
    expect(
      validateQuickCommandsExportFile({
        schemaVersion: 1,
        groups: [{ name: 'Ops', scope: 'global', commands: [42] }]
      }).ok
    ).toBe(false)

    // Valid structure with empty-command entry filtered out cleanly
    const valid = validateQuickCommandsExportFile({
      schemaVersion: 1,
      app: 'NexTerm',
      exportedAt: '2026-01-01T00:00:00.000Z',
      groups: [
        {
          name: '  Diagnostics  ',
          scope: 'global',
          commands: [
            { name: 'Disk', command: 'df -h', confirmBeforeRun: false, description: '  check disk  ' },
            { name: '', command: 'ignored' },
            { name: 'EmptyCmd', command: '   ' }
          ]
        }
      ]
    })
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.data.groups).toHaveLength(1)
      expect(valid.data.groups[0].name).toBe('Diagnostics')
      expect(valid.data.groups[0].commands).toHaveLength(1)
      expect(valid.data.groups[0].commands[0]).toEqual({
        name: 'Disk',
        command: 'df -h',
        confirmBeforeRun: false,
        description: 'check disk'
      })
    }
  })
})

describe('ConfigStore Quick Commands (groups, commands, cascade, export/import)', () => {
  let tmpDir: string
  let store: ConfigStore

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-test-qcmd-'))
    store = new ConfigStore(tmpDir)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('auto-creates built-in fallback group, prevents deletion, allows renaming, and persists across reload', () => {
    const initial = store.getConfig()
    expect(initial.quickCommandGroups).toHaveLength(1)
    const defGroup = initial.quickCommandGroups[0]
    expect(defGroup.id).toBe(DEFAULT_QUICK_COMMAND_GROUP_ID)
    expect(defGroup.name).toBe(DEFAULT_QUICK_COMMAND_GROUP_NAME)
    expect(defGroup.scope).toBe('global')
    expect(defGroup.serverId).toBeUndefined()

    expect(() =>
      store.deleteQuickCommandGroup(DEFAULT_QUICK_COMMAND_GROUP_ID, 'delete-commands')
    ).toThrow(/默认分组不可删除/)
    expect(() =>
      store.deleteQuickCommandGroup(DEFAULT_QUICK_COMMAND_GROUP_ID, 'move-to-default')
    ).toThrow(/默认分组不可删除/)

    // Rename default group; scope must remain 'global' even if caller passes 'server'
    const renamed = store.saveQuickCommandGroup({
      id: DEFAULT_QUICK_COMMAND_GROUP_ID,
      name: '常用基础命令',
      scope: 'server',
      serverId: 'srv-1'
    })
    expect(renamed.id).toBe(DEFAULT_QUICK_COMMAND_GROUP_ID)
    expect(renamed.name).toBe('常用基础命令')
    expect(renamed.scope).toBe('global')
    expect(renamed.serverId).toBeUndefined()

    // Reload from disk and confirm persistence
    const reloaded = new ConfigStore(tmpDir)
    const reloadedDefault = reloaded
      .getConfig()
      .quickCommandGroups.find((g) => g.id === DEFAULT_QUICK_COMMAND_GROUP_ID)
    expect(reloadedDefault).toBeDefined()
    expect(reloadedDefault?.name).toBe('常用基础命令')
    expect(reloadedDefault?.scope).toBe('global')
  })

  it('handles group CRUD, duplicate name checks per (scope, serverId), and collapse persistence', () => {
    const srvA = store.saveServer({
      name: 'Node A',
      primaryHost: '10.0.0.1',
      port: 22,
      timeoutSec: 3,
      username: 'ubuntu',
      rememberPassword: false
    })
    const srvB = store.saveServer({
      name: 'Node B',
      primaryHost: '10.0.0.2',
      port: 22,
      timeoutSec: 3,
      username: 'ubuntu',
      rememberPassword: false
    })

    // Reject empty group name or server group without serverId
    expect(() => store.saveQuickCommandGroup({ name: '   ', scope: 'global' })).toThrow()
    expect(() => store.saveQuickCommandGroup({ name: 'NoServer', scope: 'server' })).toThrow()

    const globalOps = store.saveQuickCommandGroup({ name: 'Ops', scope: 'global' })
    expect(globalOps.scope).toBe('global')
    expect(globalOps.serverId).toBeUndefined()

    // Duplicate in same global scope (case-insensitive) is rejected
    expect(() => store.saveQuickCommandGroup({ name: 'ops', scope: 'global' })).toThrow(/同名分组/)

    // Same name in server scope (srvA) is allowed
    const srvAOps = store.saveQuickCommandGroup({
      name: 'Ops',
      scope: 'server',
      serverId: srvA.id
    })
    expect(srvAOps.scope).toBe('server')
    expect(srvAOps.serverId).toBe(srvA.id)

    // Duplicate in same server scope (srvA) is rejected
    expect(() =>
      store.saveQuickCommandGroup({ name: ' OPS ', scope: 'server', serverId: srvA.id })
    ).toThrow(/同名分组/)

    // Same name in different server scope (srvB) is allowed
    const srvBOps = store.saveQuickCommandGroup({
      name: 'Ops',
      scope: 'server',
      serverId: srvB.id
    })
    expect(srvBOps.serverId).toBe(srvB.id)

    // Toggle collapse and verify persistence across reload
    store.toggleQuickCommandGroupCollapse(globalOps.id, true)
    store.toggleQuickCommandGroupCollapse(srvAOps.id, true)
    store.toggleQuickCommandGroupCollapse(srvAOps.id, false)

    const reloaded = new ConfigStore(tmpDir)
    const groups = reloaded.getConfig().quickCommandGroups
    expect(groups.find((g) => g.id === globalOps.id)?.collapsed).toBe(true)
    expect(groups.find((g) => g.id === srvAOps.id)?.collapsed).toBe(false)
  })

  it('supports both group deletion modes: move-to-default and delete-commands', () => {
    const groupMove = store.saveQuickCommandGroup({ name: 'MoveMe', scope: 'global' })
    const groupPurge = store.saveQuickCommandGroup({ name: 'PurgeMe', scope: 'global' })

    const existingDefaultCmd = store.saveQuickCommandItem({
      groupId: DEFAULT_QUICK_COMMAND_GROUP_ID,
      name: 'Uptime',
      command: 'uptime',
      confirmBeforeRun: false
    })
    const movedCmd1 = store.saveQuickCommandItem({
      groupId: groupMove.id,
      name: 'GPU Status',
      command: 'nvidia-smi',
      confirmBeforeRun: false
    })
    const movedCmd2 = store.saveQuickCommandItem({
      groupId: groupMove.id,
      name: 'Disk Usage',
      command: 'df -h',
      confirmBeforeRun: false
    })
    const purgedCmd = store.saveQuickCommandItem({
      groupId: groupPurge.id,
      name: 'Danger Reboot',
      command: 'sudo reboot',
      confirmBeforeRun: true
    })

    // 1) move-to-default
    const afterMove = store.deleteQuickCommandGroup(groupMove.id, 'move-to-default')
    expect(afterMove.groups.some((g) => g.id === groupMove.id)).toBe(false)
    const moved1 = afterMove.items.find((i) => i.id === movedCmd1.id)
    const moved2 = afterMove.items.find((i) => i.id === movedCmd2.id)
    expect(moved1?.groupId).toBe(DEFAULT_QUICK_COMMAND_GROUP_ID)
    expect(moved2?.groupId).toBe(DEFAULT_QUICK_COMMAND_GROUP_ID)
    expect(moved1!.order).toBeGreaterThan(existingDefaultCmd.order)
    expect(moved2!.order).toBeGreaterThan(moved1!.order)

    // 2) delete-commands
    const afterPurge = store.deleteQuickCommandGroup(groupPurge.id, 'delete-commands')
    expect(afterPurge.groups.some((g) => g.id === groupPurge.id)).toBe(false)
    expect(afterPurge.items.some((i) => i.id === purgedCmd.id)).toBe(false)
    // Commands in default group remain intact
    expect(afterPurge.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([existingDefaultCmd.id, movedCmd1.id, movedCmd2.id])
    )

    // Reload verifies persistence
    const reloaded = new ConfigStore(tmpDir).getConfig()
    expect(reloaded.quickCommandGroups.map((g) => g.id)).toEqual([DEFAULT_QUICK_COMMAND_GROUP_ID])
    expect(reloaded.quickCommandItems).toHaveLength(3)
  })

  it('cascades deleteServer to remove only that server-scoped groups and commands', () => {
    const srv1 = store.saveServer({
      name: 'Server 1',
      primaryHost: '192.168.1.10',
      port: 22,
      timeoutSec: 3,
      username: 'root',
      rememberPassword: false
    })
    const srv2 = store.saveServer({
      name: 'Server 2',
      primaryHost: '192.168.1.20',
      port: 22,
      timeoutSec: 3,
      username: 'root',
      rememberPassword: false
    })

    const globalGroup = store.saveQuickCommandGroup({ name: 'Global Tools', scope: 'global' })
    const srv1Group = store.saveQuickCommandGroup({
      name: 'Srv1 Only',
      scope: 'server',
      serverId: srv1.id
    })
    const srv2Group = store.saveQuickCommandGroup({
      name: 'Srv2 Only',
      scope: 'server',
      serverId: srv2.id
    })

    const globalCmd = store.saveQuickCommandItem({
      groupId: globalGroup.id,
      name: 'Top',
      command: 'top -bn1',
      confirmBeforeRun: false
    })
    const srv1Cmd = store.saveQuickCommandItem({
      groupId: srv1Group.id,
      name: 'Restart Srv1',
      command: 'systemctl restart app1',
      confirmBeforeRun: true
    })
    const srv2Cmd = store.saveQuickCommandItem({
      groupId: srv2Group.id,
      name: 'Restart Srv2',
      command: 'systemctl restart app2',
      confirmBeforeRun: true
    })

    expect(store.deleteServer(srv1.id)).toBe(true)

    const cfg = store.getConfig()
    expect(cfg.quickCommandGroups.some((g) => g.id === srv1Group.id)).toBe(false)
    expect(cfg.quickCommandItems.some((i) => i.id === srv1Cmd.id)).toBe(false)

    // Global group & server 2 group and their commands are preserved
    expect(cfg.quickCommandGroups.some((g) => g.id === DEFAULT_QUICK_COMMAND_GROUP_ID)).toBe(true)
    expect(cfg.quickCommandGroups.some((g) => g.id === globalGroup.id)).toBe(true)
    expect(cfg.quickCommandGroups.some((g) => g.id === srv2Group.id)).toBe(true)
    expect(cfg.quickCommandItems.some((i) => i.id === globalCmd.id)).toBe(true)
    expect(cfg.quickCommandItems.some((i) => i.id === srv2Cmd.id)).toBe(true)

    // Reload from disk confirms cascade persisted
    const reloaded = new ConfigStore(tmpDir).getConfig()
    expect(reloaded.quickCommandGroups.some((g) => g.id === srv1Group.id)).toBe(false)
    expect(reloaded.quickCommandItems.some((i) => i.id === srv1Cmd.id)).toBe(false)
    expect(reloaded.quickCommandItems).toHaveLength(2)
  })

  it('exports selected groups only as valid schemaVersion 1 JSON and merges cleanly on import', () => {
    const srv1 = store.saveServer({
      name: 'Source Box',
      primaryHost: '10.1.1.1',
      port: 22,
      timeoutSec: 3,
      username: 'dev',
      rememberPassword: false
    })
    const srvTarget = store.saveServer({
      name: 'Target Box',
      primaryHost: '10.1.1.2',
      port: 22,
      timeoutSec: 3,
      username: 'dev',
      rememberPassword: false
    })

    const gGlobal = store.saveQuickCommandGroup({ name: 'Linux Base', scope: 'global' })
    const gServer = store.saveQuickCommandGroup({
      name: 'Gateway Scripts',
      scope: 'server',
      serverId: srv1.id
    })
    const gUnselected = store.saveQuickCommandGroup({ name: 'Private Unexported', scope: 'global' })

    store.saveQuickCommandItem({
      groupId: gGlobal.id,
      name: 'Check Disk',
      command: 'df -h',
      confirmBeforeRun: false,
      description: 'Show mounted filesystems'
    })
    store.saveQuickCommandItem({
      groupId: gServer.id,
      name: 'Restart Gateway',
      command: 'cd /opt/gw\r\n./restart.sh',
      confirmBeforeRun: true
    })
    store.saveQuickCommandItem({
      groupId: gUnselected.id,
      name: 'Secret',
      command: 'echo secret',
      confirmBeforeRun: false
    })

    // Reject empty selection
    expect(() => store.buildQuickCommandsExport([])).toThrow()

    // Export only gGlobal and gServer
    const exported = store.buildQuickCommandsExport([gGlobal.id, gServer.id], '1.0.2')
    expect(exported.schemaVersion).toBe(1)
    expect(exported.app).toBe('NexTerm')
    expect(exported.appVersion).toBe('1.0.2')
    expect(exported.groups).toHaveLength(2)
    expect(exported.groups.map((g) => g.name)).toEqual(['Linux Base', 'Gateway Scripts'])
    expect(exported.groups.some((g) => g.name === 'Private Unexported')).toBe(false)

    // Round-trip through JSON + validator
    const parsedJson = JSON.parse(JSON.stringify(exported))
    const validated = validateQuickCommandsExportFile(parsedJson)
    expect(validated.ok).toBe(true)
    if (!validated.ok) return

    // Import into a fresh ConfigStore that already has a matching global group + duplicate command
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-test-qcmd-import-'))
    try {
      const targetStore = new ConfigStore(targetDir)
      const existingGlobal = targetStore.saveQuickCommandGroup({
        name: 'linux base', // case-insensitive match
        scope: 'global'
      })
      targetStore.saveQuickCommandItem({
        groupId: existingGlobal.id,
        name: 'Check Disk',
        command: 'df -h\n', // exact normalized duplicate
        confirmBeforeRun: false
      })

      // 1) Import with mapServerScopeTo: 'current' -> server group binds to srvTarget.id
      const importCurrent = targetStore.importQuickCommandsData(validated.data, {
        serverId: srvTarget.id,
        mapServerScopeTo: 'current'
      })
      expect(importCurrent.addedGroups).toBe(1) // Linux Base merged; Gateway Scripts added
      expect(importCurrent.addedCommands).toBe(1) // Restart Gateway added
      expect(importCurrent.skippedCommands).toBe(1) // Check Disk skipped as duplicate

      // Verify Linux Base was not duplicated
      const linuxBaseGroups = importCurrent.groups.filter(
        (g) => g.name.toLowerCase() === 'linux base' && g.scope === 'global'
      )
      expect(linuxBaseGroups).toHaveLength(1)

      // Verify Gateway Scripts mapped to srvTarget.id
      const gwServerGroup = importCurrent.groups.find(
        (g) => g.name === 'Gateway Scripts' && g.scope === 'server'
      )
      expect(gwServerGroup).toBeDefined()
      expect(gwServerGroup?.serverId).toBe(srvTarget.id)

      // Re-importing the exact same payload with CRLF vs LF should skip both commands & add 0 groups
      const lfPayload: QuickCommandsExportFile = {
        ...validated.data,
        groups: validated.data.groups.map((g) => ({
          ...g,
          commands: g.commands.map((c) => ({
            ...c,
            command: c.command.replace(/\r\n/g, '\n')
          }))
        }))
      }
      const repeatImport = targetStore.importQuickCommandsData(lfPayload, {
        serverId: srvTarget.id,
        mapServerScopeTo: 'current'
      })
      expect(repeatImport.addedGroups).toBe(0)
      expect(repeatImport.addedCommands).toBe(0)
      expect(repeatImport.skippedCommands).toBe(2)

      // 2) Import with mapServerScopeTo: 'global' -> server-scoped group becomes global
      const importAsGlobal = targetStore.importQuickCommandsData(validated.data, {
        serverId: srvTarget.id,
        mapServerScopeTo: 'global'
      })
      expect(importAsGlobal.addedGroups).toBe(1) // Gateway Scripts created in global scope
      expect(importAsGlobal.addedCommands).toBe(1) // Restart Gateway added into global group
      expect(importAsGlobal.skippedCommands).toBe(1) // Check Disk skipped in existing global group

      const gwGlobalGroup = importAsGlobal.groups.find(
        (g) => g.name === 'Gateway Scripts' && g.scope === 'global'
      )
      expect(gwGlobalGroup).toBeDefined()
      expect(gwGlobalGroup?.serverId).toBeUndefined()
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true })
    }
  })
})

describe('End-to-End Quick Command PTY Execution (MockSshServer + TerminalManager)', () => {
  let tmpDir: string
  let remoteRoot: string
  let configStore: ConfigStore
  let sshManager: SshSessionManager
  let terminalManager: TerminalManager
  let mockServer: MockSshServer
  let serverId: string
  let outputs: Map<string, string>

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-test-qcmd-pty-'))
    remoteRoot = path.join(tmpDir, 'remote')
    fs.mkdirSync(remoteRoot, { recursive: true })

    mockServer = new MockSshServer({
      host: '127.0.0.1',
      username: 'qcmduser',
      password: 'qcmdpw',
      rootDir: remoteRoot
    })
    const port = await mockServer.start()

    configStore = new ConfigStore(path.join(tmpDir, 'config'))
    sshManager = new SshSessionManager(configStore)
    terminalManager = new TerminalManager(configStore, sshManager)

    outputs = new Map<string, string>()
    terminalManager.on('terminalData', (payload: { tabId: string; data: string }) => {
      outputs.set(payload.tabId, (outputs.get(payload.tabId) ?? '') + payload.data)
    })

    const profile = configStore.saveServer({
      name: 'QuickCmd Box',
      primaryHost: '127.0.0.1',
      port,
      timeoutSec: 3,
      username: 'qcmduser',
      rememberPassword: true,
      password: 'qcmdpw'
    })
    serverId = profile.id
    const status = await sshManager.connect(serverId)
    expect(status.state).toBe('connected')
  })

  afterEach(async () => {
    terminalManager.disposeAll()
    sshManager.disposeAll()
    await mockServer.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('executes a Windows-CRLF multiline quick command cleanly via PTY and outputs both lines', async () => {
    const savedCmd = configStore.saveQuickCommandItem({
      groupId: DEFAULT_QUICK_COMMAND_GROUP_ID,
      name: 'Two-Line Echo',
      command: 'echo LINE1\r\necho LINE2',
      confirmBeforeRun: false
    })

    const tab = await terminalManager.createTab({ serverId, title: savedCmd.name })
    const payload = normalizeQuickCommandForPty(savedCmd.command, true)
    expect(payload).toBe('echo LINE1\necho LINE2\n')
    expect(payload).not.toContain('\r')

    terminalManager.write(tab.id, payload)

    const out = await waitForOutput(outputs, terminalManager, tab.id, 'LINE2')
    expect(out).toContain('LINE1')
    expect(out).toContain('LINE2')
  })

  it('fills a command without executing when appendNewline is false, then runs on manual Enter', async () => {
    const tab = await terminalManager.createTab({ serverId, title: 'Fill Mode' })
    const fillPayload = normalizeQuickCommandForPty('echo FILL_ONLY_TEST\r\n', false)
    expect(fillPayload).toBe('echo FILL_ONLY_TEST')

    terminalManager.write(tab.id, fillPayload)
    await new Promise((r) => setTimeout(r, 150))
    expect(outputs.get(tab.id) ?? '').not.toContain('FILL_ONLY_TEST')

    terminalManager.write(tab.id, '\n')
    const out = await waitForOutput(outputs, terminalManager, tab.id, 'FILL_ONLY_TEST')
    expect(out).toContain('FILL_ONLY_TEST')
  })

  it('pastes a Windows-CRLF clipboard string normalized with normalizeClipboardForPaste into PTY cleanly', async () => {
    const tab = await terminalManager.createTab({ serverId, title: 'Paste Context Menu' })
    const rawClipboard = 'echo PASTE_A\r\necho PASTE_B\r\n'
    const payload = normalizeClipboardForPaste(rawClipboard)
    expect(payload).toBe('echo PASTE_A\necho PASTE_B\n')
    expect(payload).not.toContain('\r')

    terminalManager.write(tab.id, payload)

    const out = await waitForOutput(outputs, terminalManager, tab.id, 'PASTE_B')
    expect(out).toContain('PASTE_A')
    expect(out).toContain('PASTE_B')
    expect(out).not.toContain('PASTE_A\r\r')
    expect(out).not.toContain('PASTE_B\r\r')
    expect(out).not.toContain('^M')
  })

  it('executes every line sequentially (including last line without trailing newline) with CR and short interval', async () => {
    const savedCmd = configStore.saveQuickCommandItem({
      groupId: DEFAULT_QUICK_COMMAND_GROUP_ID,
      name: 'Three-Line Sequential',
      command: 'echo SEQ_1\r\n\r\necho SEQ_2\necho SEQ_LAST',
      confirmBeforeRun: false
    })

    const tab = await terminalManager.createTab({ serverId, title: savedCmd.name })
    const lines = splitQuickCommandLinesForExecution(savedCmd.command)
    expect(lines).toEqual(['echo SEQ_1', 'echo SEQ_2', 'echo SEQ_LAST'])

    for (let i = 0; i < lines.length; i++) {
      terminalManager.write(tab.id, `${lines[i]}\r`)
      if (i < lines.length - 1) {
        await new Promise((r) => setTimeout(r, 35))
      }
    }

    const out = await waitForOutput(outputs, terminalManager, tab.id, 'SEQ_LAST')
    expect(out).toContain('SEQ_1')
    expect(out).toContain('SEQ_2')
    expect(out).toContain('SEQ_LAST')
  })
})
