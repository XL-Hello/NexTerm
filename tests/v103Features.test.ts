import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTabInfo } from '@shared/types'
import { BuiltinEnvService, parseWslDistroOutput } from '../src/main/services/builtinEnvService'
import { Base64FallbackSecretStore, ConfigStore } from '../src/main/services/configStore'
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

function waitForTabStatus(
  terminalManager: TerminalManager,
  serverId: string,
  tabId: string,
  status: TerminalTabInfo['status'],
  timeoutMs = 5000
): Promise<TerminalTabInfo> {
  const found = terminalManager.getTabs(serverId).find((t) => t.id === tabId)
  if (found && found.status === status) {
    return Promise.resolve(found)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      terminalManager.off('tabChanged', listener)
      reject(new Error(`Timed out waiting for tab ${tabId} to become "${status}"`))
    }, timeoutMs)
    const listener = (tab: TerminalTabInfo) => {
      if (tab.id === tabId && tab.status === status) {
        clearTimeout(timer)
        terminalManager.off('tabChanged', listener)
        resolve(tab)
      }
    }
    terminalManager.on('tabChanged', listener)
  })
}

describe('v1.0.3 BuiltinEnvService & parseWslDistroOutput', () => {
  it('parses UTF-16LE buffer with BOM & NUL bytes as well as UTF-8 fallback', () => {
    const bom = Buffer.from([0xff, 0xfe])
    const utf16Body = Buffer.from('Ubuntu-22.04\r\nDebian\r\nUbuntu-22.04\r\n  \r\n', 'utf16le')
    const utf16WithBom = Buffer.concat([bom, utf16Body])

    expect(parseWslDistroOutput(utf16WithBom)).toEqual(['Ubuntu-22.04', 'Debian'])

    const utf16NoBom = Buffer.from('Alpine\r\nUbuntu\r\n', 'utf16le')
    expect(parseWslDistroOutput(utf16NoBom)).toEqual(['Alpine', 'Ubuntu'])

    const utf8Buf = Buffer.from('Ubuntu-24.04\nArch\n\nUbuntu-24.04\n', 'utf8')
    expect(parseWslDistroOutput(utf8Buf)).toEqual(['Ubuntu-24.04', 'Arch'])

    expect(parseWslDistroOutput(Buffer.alloc(0))).toEqual([])
  })

  it('discovers Windows local shells + mocked WSL distros and merges visibilityMap', async () => {
    const existingFiles = new Set([
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      'C:\\Program Files\\Git\\bin\\bash.exe'
    ])

    const service = new BuiltinEnvService({
      platform: 'win32',
      env: {},
      fileExists: (p) => existingFiles.has(p),
      wslLister: async () => ['Ubuntu-22.04', 'Debian', 'Ubuntu-22.04', '  ']
    })

    const envs = await service.discover({
      'builtin:cmd': false,
      'builtin:wsl:Debian': false,
      'builtin:powershell': true
    })

    expect(envs).toEqual([
      {
        id: 'builtin:powershell',
        name: 'PowerShell',
        kind: 'local',
        executable: 'powershell.exe',
        visibleInTerminal: true
      },
      {
        id: 'builtin:pwsh',
        name: 'PowerShell 7',
        kind: 'local',
        executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        visibleInTerminal: true
      },
      {
        id: 'builtin:cmd',
        name: 'Command Prompt (CMD)',
        kind: 'local',
        executable: 'cmd.exe',
        visibleInTerminal: false
      },
      {
        id: 'builtin:git-bash',
        name: 'Git Bash',
        kind: 'local',
        executable: 'C:\\Program Files\\Git\\bin\\bash.exe',
        visibleInTerminal: true
      },
      {
        id: 'builtin:wsl:Ubuntu-22.04',
        name: 'WSL · Ubuntu-22.04',
        kind: 'wsl',
        executable: 'wsl.exe -d Ubuntu-22.04',
        visibleInTerminal: true
      },
      {
        id: 'builtin:wsl:Debian',
        name: 'WSL · Debian',
        kind: 'wsl',
        executable: 'wsl.exe -d Debian',
        visibleInTerminal: false
      }
    ])
  })

  it('omits optional shells when absent and detects Git Bash under LOCALAPPDATA', async () => {
    const localGitBash = path.join('C:\\Users\\dev\\AppData\\Local', 'Programs', 'Git', 'bin', 'bash.exe')
    const service = new BuiltinEnvService({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      fileExists: (p) => p === localGitBash,
      wslLister: async () => []
    })

    const envs = await service.discover()
    const ids = envs.map((e) => e.id)
    expect(ids).toEqual(['builtin:powershell', 'builtin:cmd', 'builtin:git-bash'])
    expect(envs.find((e) => e.id === 'builtin:git-bash')?.executable).toBe(localGitBash)
  })

  it('gracefully degrades when wslLister rejects and still returns local shells', async () => {
    const service = new BuiltinEnvService({
      platform: 'win32',
      env: {},
      fileExists: () => false,
      wslLister: async () => {
        throw new Error('wsl.exe not installed')
      }
    })

    const envs = await service.discover()
    expect(envs.map((e) => e.id)).toEqual(['builtin:powershell', 'builtin:cmd'])
    expect(envs.every((e) => e.visibleInTerminal === true)).toBe(true)
  })

  it('returns empty array cleanly on non-win32 platforms', async () => {
    const wslLister = vi.fn(async () => ['Ubuntu'])
    const linuxService = new BuiltinEnvService({
      platform: 'linux',
      fileExists: () => true,
      wslLister
    })
    const darwinService = new BuiltinEnvService({
      platform: 'darwin',
      fileExists: () => true,
      wslLister
    })

    expect(await linuxService.discover()).toEqual([])
    expect(await darwinService.discover()).toEqual([])
    expect(wslLister).not.toHaveBeenCalled()
  })
})

describe('v1.0.3 ConfigStore backward compatibility & new fields', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-cfg-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('loads legacy v1.0.2 nexterm-config.json with safe v1.0.3 defaults', () => {
    const legacyV102Config = {
      servers: [
        {
          id: 'srv-v102',
          name: 'Legacy Node',
          primaryHost: '192.168.1.100',
          port: 22,
          timeoutSec: 3,
          username: 'root',
          rememberPassword: false
        }
      ],
      syncItems: [],
      terminalPresets: [],
      quickCommandGroups: [
        {
          id: 'default',
          name: '默认分组',
          scope: 'global',
          collapsed: false,
          order: 0
        }
      ],
      quickCommandItems: [],
      theme: 'dark',
      lastSelectedServerId: 'srv-v102'
      // Intentionally omitting alwaysOnTop, defaultTerminalFontSize, builtinEnvVisibility
    }

    fs.writeFileSync(
      path.join(tmpDir, 'nexterm-config.json'),
      JSON.stringify(legacyV102Config, null, 2),
      'utf8'
    )

    const store = new ConfigStore(tmpDir)
    const cfg = store.getConfig()

    expect(cfg.servers).toHaveLength(1)
    expect(cfg.servers[0].id).toBe('srv-v102')
    expect(cfg.theme).toBe('dark')
    expect(cfg.lastSelectedServerId).toBe('srv-v102')
    expect(cfg.alwaysOnTop).toBe(false)
    expect(cfg.defaultTerminalFontSize).toBe(14)
    expect(cfg.builtinEnvVisibility).toEqual({})
  })

  it('persists alwaysOnTop, clamped defaultTerminalFontSize (10..22), builtinEnvVisibility, and envType across reload', () => {
    const store = new ConfigStore(tmpDir)

    store.setAlwaysOnTop(true)
    expect(store.getConfig().alwaysOnTop).toBe(true)

    // Clamping checks
    store.setDefaultTerminalFontSize(6)
    expect(store.getConfig().defaultTerminalFontSize).toBe(10)

    store.setDefaultTerminalFontSize(30)
    expect(store.getConfig().defaultTerminalFontSize).toBe(22)

    store.setDefaultTerminalFontSize(16.6)
    expect(store.getConfig().defaultTerminalFontSize).toBe(17)

    store.setBuiltinEnvVisibility('builtin:cmd', false)
    store.setBuiltinEnvVisibility('builtin:wsl:Ubuntu', true)

    const group = store.saveQuickCommandGroup({
      name: 'Local Scripts',
      scope: 'global',
      envType: 'local'
    })
    const item = store.saveQuickCommandItem({
      groupId: group.id,
      name: 'List Processes',
      command: 'Get-Process',
      confirmBeforeRun: false,
      envType: 'local'
    })

    // Reload from disk
    const reloaded = new ConfigStore(tmpDir)
    const cfg = reloaded.getConfig()

    expect(cfg.alwaysOnTop).toBe(true)
    expect(cfg.defaultTerminalFontSize).toBe(17)
    expect(cfg.builtinEnvVisibility).toEqual({
      'builtin:cmd': false,
      'builtin:wsl:Ubuntu': true
    })

    const reloadedGroup = cfg.quickCommandGroups.find((g) => g.id === group.id)
    expect(reloadedGroup?.envType).toBe('local')

    const reloadedItem = cfg.quickCommandItems.find((i) => i.id === item.id)
    expect(reloadedItem?.envType).toBe('local')
  })

  it('supports saving and retrieving TerminalPreset entries for built-in env IDs', () => {
    const store = new ConfigStore(tmpDir)

    const psPreset1 = store.saveTerminalPreset({
      serverId: 'builtin:powershell',
      name: 'Workspace',
      remotePath: 'D:\\Projects',
      isDefault: true
    })
    const psPreset2 = store.saveTerminalPreset({
      serverId: 'builtin:powershell',
      name: 'Downloads',
      remotePath: 'C:\\Users\\dev\\Downloads',
      isDefault: false
    })
    const wslPreset = store.saveTerminalPreset({
      serverId: 'builtin:wsl:Ubuntu',
      name: 'Home Repo',
      remotePath: '/home/dev/repo',
      isDefault: true
    })

    // Reload and verify
    const reloaded = new ConfigStore(tmpDir)
    const psPresets = reloaded.getTerminalPresetsByServer('builtin:powershell')
    expect(psPresets).toHaveLength(2)
    expect(psPresets.find((p) => p.id === psPreset1.id)?.isDefault).toBe(true)
    expect(psPresets.find((p) => p.id === psPreset2.id)?.remotePath).toBe('C:\\Users\\dev\\Downloads')

    const wslPresets = reloaded.getTerminalPresetsByServer('builtin:wsl:Ubuntu')
    expect(wslPresets).toHaveLength(1)
    expect(wslPresets[0]).toMatchObject({
      id: wslPreset.id,
      serverId: 'builtin:wsl:Ubuntu',
      name: 'Home Repo',
      remotePath: '/home/dev/repo',
      isDefault: true
    })

    // Flip default on builtin:powershell
    const updated = reloaded.setDefaultTerminalPreset('builtin:powershell', psPreset2.id)
    expect(updated.find((p) => p.id === psPreset1.id)?.isDefault).toBe(false)
    expect(updated.find((p) => p.id === psPreset2.id)?.isDefault).toBe(true)
  })
})

describe('v1.0.3 Cross-device Terminal isolation (Mock SSH Server A & B)', () => {
  let tmpDir: string
  let configStore: ConfigStore
  let sshManager: SshSessionManager
  let terminalManager: TerminalManager
  let serverA: MockSshServer
  let serverB: MockSshServer
  let serverAId: string
  let serverBId: string
  let outputs: Map<string, string>

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-multi-term-'))
    const rootA = path.join(tmpDir, 'remote-a')
    const rootB = path.join(tmpDir, 'remote-b')
    fs.mkdirSync(rootA, { recursive: true })
    fs.mkdirSync(rootB, { recursive: true })

    serverA = new MockSshServer({
      host: '127.0.0.1',
      username: 'usera',
      password: 'pwa',
      rootDir: rootA
    })
    serverB = new MockSshServer({
      host: '127.0.0.1',
      username: 'userb',
      password: 'pwb',
      rootDir: rootB
    })

    const [portA, portB] = await Promise.all([serverA.start(), serverB.start()])

    configStore = new ConfigStore(path.join(tmpDir, 'config'))
    sshManager = new SshSessionManager(configStore)
    terminalManager = new TerminalManager(configStore, sshManager)

    outputs = new Map<string, string>()
    terminalManager.on('terminalData', (payload: { tabId: string; data: string }) => {
      outputs.set(payload.tabId, (outputs.get(payload.tabId) ?? '') + payload.data)
    })

    serverAId = configStore.saveServer({
      name: 'Server A',
      primaryHost: '127.0.0.1',
      port: portA,
      timeoutSec: 3,
      username: 'usera',
      rememberPassword: true,
      password: 'pwa'
    }).id

    serverBId = configStore.saveServer({
      name: 'Server B',
      primaryHost: '127.0.0.1',
      port: portB,
      timeoutSec: 3,
      username: 'userb',
      rememberPassword: true,
      password: 'pwb'
    }).id

    const [statusA, statusB] = await Promise.all([
      sshManager.connect(serverAId),
      sshManager.connect(serverBId)
    ])
    expect(statusA.state).toBe('connected')
    expect(statusB.state).toBe('connected')
  })

  afterEach(async () => {
    terminalManager.disposeAll()
    sshManager.disposeAll()
    await Promise.all([serverA.stop(), serverB.stop()])
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('isolates Server A drop so Server A tab becomes interrupted while Server B tab stays running and executes commands', async () => {
    const tabA = await terminalManager.createTab({ serverId: serverAId, title: 'A Shell' })
    const tabB = await terminalManager.createTab({ serverId: serverBId, title: 'B Shell' })

    expect(tabA.status).toBe('running')
    expect(tabB.status).toBe('running')

    // Confirm both tabs are live and isolated before drop
    terminalManager.write(tabA.id, 'echo HELLO_A\n')
    terminalManager.write(tabB.id, 'echo HELLO_B\n')
    const [outA, outB] = await Promise.all([
      waitForOutput(outputs, terminalManager, tabA.id, 'HELLO_A'),
      waitForOutput(outputs, terminalManager, tabB.id, 'HELLO_B')
    ])
    expect(outA).toContain('HELLO_A')
    expect(outA).not.toContain('HELLO_B')
    expect(outB).toContain('HELLO_B')
    expect(outB).not.toContain('HELLO_A')

    // Force-drop Server A only
    const tabAInterrupted = waitForTabStatus(terminalManager, serverAId, tabA.id, 'interrupted')
    serverA.forceDropConnections()
    const droppedTabA = await tabAInterrupted
    expect(droppedTabA.status).toBe('interrupted')

    const dropNotice = await waitForOutput(outputs, terminalManager, tabA.id, '[连接已断开')
    expect(dropNotice).toContain('[连接已断开')

    // Verify Server B's tab and session remain completely unaffected
    const currentTabB = terminalManager.getTabs(serverBId).find((t) => t.id === tabB.id)
    expect(currentTabB?.status).toBe('running')
    expect(sshManager.getStatus(serverBId).state).toBe('connected')

    // Execute new command on Server B after Server A dropped
    terminalManager.write(tabB.id, 'echo STILL_ALIVE\n')
    const aliveOut = await waitForOutput(outputs, terminalManager, tabB.id, 'STILL_ALIVE')
    expect(aliveOut).toContain('STILL_ALIVE')
    expect(aliveOut).not.toContain('[连接已断开')
  })
})
