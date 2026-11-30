import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import * as fs from 'fs'
import { Client as SshClient } from 'ssh2'
import type {
  ActionResult,
  AdbSettings,
  AppEnvInfo,
  AppLanguage,
  CreateTerminalTabInput,
  DeleteQuickCommandGroupMode,
  LogEntry,
  MacLookupProgress,
  MacLookupResult,
  PickLocalPathOptions,
  QuickCommandExportResult,
  QuickCommandGroup,
  QuickCommandImportOptions,
  QuickCommandImportPreview,
  QuickCommandImportResult,
  QuickCommandItem,
  SaveQuickCommandGroupInput,
  SaveQuickCommandItemInput,
  SaveServerInput,
  SaveSyncItemInput,
  SaveTerminalPresetInput,
  ServerProfile,
  ServerRuntimeStatus,
  SyncItem,
  SyncTaskRuntime,
  TerminalPreset,
  TerminalTabInfo,
  ThemeMode
} from '@shared/types'
import { validateQuickCommandsExportFile } from '@shared/quickCommandUtils'
import type { AdbService } from './services/adbService'
import type { BuiltinEnvService } from './services/builtinEnvService'
import type { ConfigStore } from './services/configStore'
import type { MacLookupService } from './services/macLookupService'
import type { SshSessionManager } from './services/sshSessionManager'
import type { SyncEngine } from './services/syncEngine'
import type { TerminalManager } from './services/terminalManager'

export interface IpcDependencies {
  configStore: ConfigStore
  adbService: AdbService
  sshManager: SshSessionManager
  syncEngine: SyncEngine
  terminalManager: TerminalManager
  macLookupService: MacLookupService
  builtinEnvService: BuiltinEnvService
  getMainWindow: () => BrowserWindow | null
  syncTitleBarTheme?: (theme: ThemeMode) => void
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }
}

export function registerIpcHandlers(deps: IpcDependencies): void {
  const {
    configStore,
    adbService,
    sshManager,
    syncEngine,
    terminalManager,
    macLookupService,
    builtinEnvService,
    getMainWindow,
    syncTitleBarTheme
  } = deps

  // Forward service events to renderer windows
  sshManager.on('statusChanged', (status: ServerRuntimeStatus) => {
    broadcast('event:serverStatusChanged', status)
  })
  syncEngine.on('runtimeChanged', (runtime: SyncTaskRuntime) => {
    broadcast('event:syncRuntimeChanged', runtime)
  })
  syncEngine.on('logAppended', (entry: LogEntry) => {
    broadcast('event:logAppended', entry)
  })
  terminalManager.on(
    'terminalData',
    (payload: { tabId: string; serverId: string; data: string }) => {
      broadcast('event:terminalData', payload)
    }
  )
  terminalManager.on('tabChanged', (tab: TerminalTabInfo) => {
    broadcast('event:terminalTabChanged', tab)
  })
  terminalManager.on('tabClosed', (payload: { tabId: string; serverId: string }) => {
    broadcast('event:terminalTabClosed', payload)
  })
  macLookupService.on('progress', (progress: MacLookupProgress) => {
    broadcast('event:macLookupProgress', progress)
  })

  adbService.on('status', (status) => broadcast('event:adbStatusChanged', status))
  ipcMain.handle('adb:getStatus', () => adbService.getStatus())
  ipcMain.handle('adb:detect', () => adbService.detect())
  ipcMain.handle('adb:refresh', () => adbService.refreshDevices())
  ipcMain.handle('adb:setSettings', (_event, settings: AdbSettings) => {
    const next = { enabled: settings.enabled === true, manualPath: settings.manualPath.trim() }
    configStore.setAdbSettings(next)
    return adbService.setSettings(next)
  })

  // App / Environment / Config
  ipcMain.handle('app:getEnvInfo', (): AppEnvInfo => {
    return {
      appVersion: app.getVersion(),
      platform: process.platform,
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      ssh2Available: typeof SshClient === 'function'
    }
  })

  ipcMain.handle('config:get', () => {
    return configStore.getConfig()
  })

  ipcMain.handle('config:setTheme', (_event, theme: ThemeMode) => {
    configStore.setTheme(theme)
    syncTitleBarTheme?.(theme)
  })

  ipcMain.handle('config:setLanguage', (_event, language: AppLanguage) => {
    configStore.setLanguage(language)
  })

  ipcMain.handle('config:setLastSelectedServer', (_event, serverId: string | undefined) => {
    configStore.setLastSelectedServer(serverId)
  })

  ipcMain.handle('window:setAlwaysOnTop', (_event, flag: boolean): boolean => {
    const next = Boolean(flag)
    const win = getMainWindow()
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(next)
    }
    configStore.setAlwaysOnTop(next)
    return Boolean(win && !win.isDestroyed() ? win.isAlwaysOnTop() : next)
  })

  ipcMain.handle('window:toggleFullScreen', (): boolean => {
    const win = getMainWindow()
    if (!win || win.isDestroyed()) {
      return false
    }
    const next = !win.isFullScreen()
    win.setFullScreen(next)
    return next
  })

  ipcMain.handle('config:setDefaultTerminalFontSize', (_event, size: number) => {
    configStore.setDefaultTerminalFontSize(size)
  })

  ipcMain.handle('env:getBuiltins', () => {
    return builtinEnvService.discover(configStore.getConfig().builtinEnvVisibility)
  })

  ipcMain.handle('config:setBuiltinEnvVisibility', (_event, envId: string, visible: boolean) => {
    configStore.setBuiltinEnvVisibility(envId, visible)
  })

  ipcMain.handle('app:openConfigDir', async (): Promise<ActionResult> => {
    try {
      const baseDir = configStore.getBaseDir()
      fs.mkdirSync(baseDir, { recursive: true })
      const errMsg = await shell.openPath(baseDir)
      if (errMsg) {
        return { ok: false, error: errMsg }
      }
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })

  ipcMain.handle('app:quit', () => {
    app.quit()
  })

  ipcMain.handle('config:detectDefaultPrivateKey', () => {
    return configStore.detectDefaultPrivateKey()
  })

  ipcMain.handle(
    'dialog:pickLocalPath',
    async (_event, options: PickLocalPathOptions): Promise<string | null> => {
      const properties: Array<'openFile' | 'openDirectory' | 'createDirectory'> =
        options.mode === 'file'
          ? ['openFile']
          : options.mode === 'directory'
            ? ['openDirectory', 'createDirectory']
            : ['openFile', 'openDirectory']

      const win = getMainWindow()
      const dialogOptions: Electron.OpenDialogOptions = {
        title: options.title,
        defaultPath: options.defaultPath,
        properties
      }
      const result = win
        ? await dialog.showOpenDialog(win, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions)

      if (result.canceled || result.filePaths.length === 0) {
        return null
      }
      return result.filePaths[0]
    }
  )

  ipcMain.handle(
    'shell:openLocalFolder',
    async (_event, localPath: string): Promise<ActionResult> => {
      const target = localPath?.trim()
      if (!target) {
        return { ok: false, error: '本地路径不能为空' }
      }
      try {
        if (!fs.existsSync(target)) {
          return { ok: false, error: `本地路径不存在: ${target}` }
        }
        const stat = fs.statSync(target)
        if (stat.isFile()) {
          shell.showItemInFolder(target)
          return { ok: true }
        }
        const errMsg = await shell.openPath(target)
        if (errMsg) {
          return { ok: false, error: errMsg }
        }
        return { ok: true }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  // Server Management & SSH Sessions
  ipcMain.handle(
    'server:save',
    (_event, input: SaveServerInput): ActionResult<ServerProfile> => {
      try {
        const profile = configStore.saveServer(input)
        return { ok: true, data: profile }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle('server:delete', (_event, serverId: string): ActionResult => {
    try {
      sshManager.disconnect(serverId)
      const deleted = configStore.deleteServer(serverId)
      if (!deleted) {
        return { ok: false, error: '未找到要删除的服务器' }
      }
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })

  ipcMain.handle('server:getStatuses', () => {
    return sshManager.getAllStatuses()
  })

  ipcMain.handle(
    'server:connect',
    async (_event, serverId: string, oneTimePassword?: string): Promise<ServerRuntimeStatus> => {
      return sshManager.connect(serverId, oneTimePassword)
    }
  )

  ipcMain.handle('server:cancelConnect', (_event, serverId: string) => {
    sshManager.cancelConnect(serverId)
  })

  ipcMain.handle('server:disconnect', (_event, serverId: string) => {
    sshManager.disconnect(serverId)
  })

  // Sync Management & Execution
  ipcMain.handle(
    'sync:saveItem',
    (_event, input: SaveSyncItemInput): ActionResult<SyncItem> => {
      if (input.id && syncEngine.isItemLocked(input.id)) {
        return {
          ok: false,
          error: '该同步项正在执行或处于持续同步阶段，请先停止后再编辑配置'
        }
      }
      try {
        const item = configStore.saveSyncItem(input)
        return { ok: true, data: item }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle('sync:deleteItem', (_event, itemId: string): ActionResult => {
    if (syncEngine.isItemLocked(itemId)) {
      return {
        ok: false,
        error: '该同步项正在执行或处于持续同步阶段，请先停止后再删除'
      }
    }
    const deleted = configStore.deleteSyncItem(itemId)
    if (!deleted) {
      return { ok: false, error: '未找到指定的同步项' }
    }
    return { ok: true }
  })

  ipcMain.handle('sync:flipDirection', (_event, itemId: string): ActionResult<SyncItem> => {
    if (syncEngine.isItemLocked(itemId)) {
      return {
        ok: false,
        error: '该同步项正在执行或处于持续同步阶段，请先停止后再切换方向'
      }
    }
    try {
      const updated = configStore.flipSyncDirection(itemId)
      return { ok: true, data: updated }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })

  ipcMain.handle('sync:getRuntimes', () => {
    return syncEngine.getRuntimes()
  })

  ipcMain.handle('sync:startSingle', (_event, itemId: string): ActionResult => {
    return syncEngine.startSingleSync(itemId)
  })

  ipcMain.handle('sync:cancelSingle', (_event, itemId: string): ActionResult => {
    return syncEngine.cancelSingleSync(itemId)
  })

  ipcMain.handle('sync:startContinuous', (_event, itemId: string): ActionResult => {
    return syncEngine.startContinuousSync(itemId)
  })

  ipcMain.handle('sync:stopContinuous', (_event, itemId: string): ActionResult => {
    return syncEngine.stopContinuousSync(itemId)
  })

  ipcMain.handle('sync:getLogs', (_event, serverId?: string) => {
    return syncEngine.getLogs(serverId)
  })

  ipcMain.handle('sync:clearLogs', (_event, serverId?: string) => {
    syncEngine.clearLogs(serverId)
  })

  // Terminal Presets & PTY Tabs
  ipcMain.handle(
    'terminal:savePreset',
    (_event, input: SaveTerminalPresetInput): ActionResult<TerminalPreset> => {
      try {
        const preset = configStore.saveTerminalPreset(input)
        return { ok: true, data: preset }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle('terminal:deletePreset', (_event, presetId: string): ActionResult => {
    const deleted = configStore.deleteTerminalPreset(presetId)
    if (!deleted) {
      return { ok: false, error: '未找到指定的终端路径预设' }
    }
    return { ok: true }
  })

  ipcMain.handle(
    'terminal:setDefaultPreset',
    (_event, serverId: string, presetId: string | null): TerminalPreset[] => {
      return configStore.setDefaultTerminalPreset(serverId, presetId)
    }
  )

  ipcMain.handle('terminal:getTabs', (_event, serverId?: string) => {
    return terminalManager.getTabs(serverId)
  })

  ipcMain.handle(
    'terminal:createTab',
    async (_event, input: CreateTerminalTabInput): Promise<ActionResult<TerminalTabInfo>> => {
      try {
        const tab = await terminalManager.createTab(input)
        return { ok: true, data: tab }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle(
    'terminal:duplicateTab',
    async (_event, tabId: string): Promise<ActionResult<TerminalTabInfo>> => {
      try {
        const tab = await terminalManager.duplicateTab(tabId)
        return { ok: true, data: tab }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle(
    'terminal:renameTab',
    (_event, tabId: string, title: string): ActionResult => {
      try {
        terminalManager.renameTab(tabId, title)
        return { ok: true }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle('terminal:write', (_event, tabId: string, data: string, sessionId?: string) => {
    return sessionId ? terminalManager.writeCommand(tabId, data, sessionId) : terminalManager.write(tabId, data)
  })

  ipcMain.handle('terminal:resize', (_event, tabId: string, cols: number, rows: number) => {
    terminalManager.resize(tabId, cols, rows)
  })

  ipcMain.handle(
    'terminal:reconnectTab',
    async (_event, tabId: string): Promise<ActionResult> => {
      try {
        await terminalManager.reconnectTab(tabId)
        return { ok: true }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle('terminal:closeTab', (_event, tabId: string) => {
    terminalManager.closeTab(tabId)
  })

  // Network: LAN MAC -> IP Lookup (v1.0.1)
  ipcMain.handle(
    'network:findIpByMac',
    async (_event, mac: string): Promise<ActionResult<MacLookupResult>> => {
      return macLookupService.findIpByMac(mac)
    }
  )

  ipcMain.handle('network:cancelFindMac', () => {
    macLookupService.cancel()
  })

  // Quick Commands (v1.0.2)
  ipcMain.handle(
    'quickCmd:saveGroup',
    (_event, input: SaveQuickCommandGroupInput): ActionResult<QuickCommandGroup> => {
      try {
        const group = configStore.saveQuickCommandGroup(input)
        return { ok: true, data: group }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle(
    'quickCmd:deleteGroup',
    (
      _event,
      groupId: string,
      mode: DeleteQuickCommandGroupMode
    ): ActionResult<{ groups: QuickCommandGroup[]; items: QuickCommandItem[] }> => {
      try {
        const data = configStore.deleteQuickCommandGroup(groupId, mode)
        return { ok: true, data }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle(
    'quickCmd:toggleGroupCollapse',
    (_event, groupId: string, collapsed: boolean) => {
      configStore.toggleQuickCommandGroupCollapse(groupId, collapsed)
    }
  )

  ipcMain.handle(
    'quickCmd:saveItem',
    (_event, input: SaveQuickCommandItemInput): ActionResult<QuickCommandItem> => {
      try {
        const item = configStore.saveQuickCommandItem(input)
        return { ok: true, data: item }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle('quickCmd:deleteItem', (_event, itemId: string): ActionResult => {
    const deleted = configStore.deleteQuickCommandItem(itemId)
    if (!deleted) {
      return { ok: false, error: '未找到指定的快捷命令' }
    }
    return { ok: true }
  })

  ipcMain.handle(
    'quickCmd:exportToFile',
    async (_event, groupIds: string[]): Promise<ActionResult<QuickCommandExportResult>> => {
      try {
        const payload = configStore.buildQuickCommandsExport(groupIds, app.getVersion())
        const now = new Date()
        const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
          now.getDate()
        ).padStart(2, '0')}`

        const win = getMainWindow()
        const dialogOptions: Electron.SaveDialogOptions = {
          title: '导出快捷命令',
          defaultPath: `nexterm-quick-commands-${dateStr}.json`,
          filters: [{ name: 'JSON 文件', extensions: ['json'] }]
        }
        const result = win
          ? await dialog.showSaveDialog(win, dialogOptions)
          : await dialog.showSaveDialog(dialogOptions)

        if (result.canceled || !result.filePath) {
          return { ok: false, error: '已取消导出' }
        }

        fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf8')
        const groupCount = payload.groups.length
        const commandCount = payload.groups.reduce((sum, g) => sum + g.commands.length, 0)
        return {
          ok: true,
          data: {
            filePath: result.filePath,
            groupCount,
            commandCount
          }
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle(
    'quickCmd:pickImportFile',
    async (): Promise<ActionResult<QuickCommandImportPreview>> => {
      try {
        const win = getMainWindow()
        const dialogOptions: Electron.OpenDialogOptions = {
          title: '选择快捷命令导入文件',
          properties: ['openFile'],
          filters: [{ name: 'JSON 文件', extensions: ['json'] }]
        }
        const result = win
          ? await dialog.showOpenDialog(win, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions)

        if (result.canceled || result.filePaths.length === 0) {
          return { ok: false, error: '已取消导入' }
        }

        const filePath = result.filePaths[0]
        const raw = fs.readFileSync(filePath, 'utf8')
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          return { ok: false, error: '导入文件不是合法的 JSON 格式' }
        }

        const validated = validateQuickCommandsExportFile(parsed)
        if (!validated.ok) {
          return { ok: false, error: validated.error }
        }

        const groups = validated.data.groups.map((g) => ({
          name: g.name,
          scope: g.scope,
          commandCount: g.commands.length
        }))
        const commandCount = groups.reduce((sum, g) => sum + g.commandCount, 0)
        const hasServerScopedGroups = groups.some((g) => g.scope === 'server')

        return {
          ok: true,
          data: {
            filePath,
            groupCount: groups.length,
            commandCount,
            hasServerScopedGroups,
            groups
          }
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  ipcMain.handle(
    'quickCmd:importFromFile',
    (
      _event,
      options: QuickCommandImportOptions
    ): ActionResult<
      QuickCommandImportResult & { groups: QuickCommandGroup[]; items: QuickCommandItem[] }
    > => {
      try {
        const raw = fs.readFileSync(options.filePath, 'utf8')
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          return { ok: false, error: '导入文件不是合法的 JSON 格式' }
        }

        const validated = validateQuickCommandsExportFile(parsed)
        if (!validated.ok) {
          return { ok: false, error: validated.error }
        }

        const data = configStore.importQuickCommandsData(validated.data, {
          serverId: options.serverId,
          mapServerScopeTo: options.mapServerScopeTo
        })
        return { ok: true, data }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )
}
