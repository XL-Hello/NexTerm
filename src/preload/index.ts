import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  AdbSettings,
  AdbStatus,
  AppLanguage,
  CreateTerminalTabInput,
  DeleteQuickCommandGroupMode,
  LogEntry,
  MacLookupProgress,
  PickLocalPathOptions,
  QuickCommandImportOptions,
  SaveQuickCommandGroupInput,
  SaveQuickCommandItemInput,
  SaveServerInput,
  SaveSyncItemInput,
  SaveTerminalPresetInput,
  ServerRuntimeStatus,
  SyncTaskRuntime,
  TerminalTabInfo,
  ThemeMode,
  NexTermApi
} from '@shared/types'

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T): void => {
    cb(payload)
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: NexTermApi = {
  getAdbStatus: () => ipcRenderer.invoke('adb:getStatus'),
  detectAdb: () => ipcRenderer.invoke('adb:detect'),
  refreshAdbDevices: () => ipcRenderer.invoke('adb:refresh'),
  setAdbSettings: (settings: AdbSettings) => ipcRenderer.invoke('adb:setSettings', settings),
  onAdbStatusChanged: (cb) => subscribe<AdbStatus>('event:adbStatusChanged', cb),
  getEnvInfo: () => ipcRenderer.invoke('app:getEnvInfo'),
  getConfig: () => ipcRenderer.invoke('config:get'),
  setTheme: (theme: ThemeMode) => ipcRenderer.invoke('config:setTheme', theme),
  setLanguage: (language: AppLanguage) => ipcRenderer.invoke('config:setLanguage', language),
  setLastSelectedServer: (serverId: string | undefined) =>
    ipcRenderer.invoke('config:setLastSelectedServer', serverId),
  setAlwaysOnTop: (flag: boolean) => ipcRenderer.invoke('window:setAlwaysOnTop', flag),
  toggleFullScreen: () => ipcRenderer.invoke('window:toggleFullScreen'),
  setDefaultTerminalFontSize: (size: number) =>
    ipcRenderer.invoke('config:setDefaultTerminalFontSize', size),
  getBuiltinEnvs: () => ipcRenderer.invoke('env:getBuiltins'),
  setBuiltinEnvVisibility: (envId: string, visible: boolean) =>
    ipcRenderer.invoke('config:setBuiltinEnvVisibility', envId, visible),
  openConfigDir: () => ipcRenderer.invoke('app:openConfigDir'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  detectDefaultPrivateKey: () => ipcRenderer.invoke('config:detectDefaultPrivateKey'),
  pickLocalPath: (options: PickLocalPathOptions) =>
    ipcRenderer.invoke('dialog:pickLocalPath', options),
  openLocalFolder: (localPath: string) =>
    ipcRenderer.invoke('shell:openLocalFolder', localPath),

  saveServer: (input: SaveServerInput) => ipcRenderer.invoke('server:save', input),
  deleteServer: (serverId: string) => ipcRenderer.invoke('server:delete', serverId),
  getServerStatuses: () => ipcRenderer.invoke('server:getStatuses'),
  connectServer: (serverId: string, oneTimePassword?: string) =>
    ipcRenderer.invoke('server:connect', serverId, oneTimePassword),
  cancelConnect: (serverId: string) => ipcRenderer.invoke('server:cancelConnect', serverId),
  disconnectServer: (serverId: string) => ipcRenderer.invoke('server:disconnect', serverId),

  saveSyncItem: (input: SaveSyncItemInput) => ipcRenderer.invoke('sync:saveItem', input),
  deleteSyncItem: (itemId: string) => ipcRenderer.invoke('sync:deleteItem', itemId),
  flipSyncDirection: (itemId: string) => ipcRenderer.invoke('sync:flipDirection', itemId),
  getSyncRuntimes: () => ipcRenderer.invoke('sync:getRuntimes'),
  startSingleSync: (itemId: string) => ipcRenderer.invoke('sync:startSingle', itemId),
  cancelSingleSync: (itemId: string) => ipcRenderer.invoke('sync:cancelSingle', itemId),
  startContinuousSync: (itemId: string) => ipcRenderer.invoke('sync:startContinuous', itemId),
  stopContinuousSync: (itemId: string) => ipcRenderer.invoke('sync:stopContinuous', itemId),
  getLogs: (serverId?: string) => ipcRenderer.invoke('sync:getLogs', serverId),
  clearLogs: (serverId?: string) => ipcRenderer.invoke('sync:clearLogs', serverId),

  saveTerminalPreset: (input: SaveTerminalPresetInput) =>
    ipcRenderer.invoke('terminal:savePreset', input),
  deleteTerminalPreset: (presetId: string) =>
    ipcRenderer.invoke('terminal:deletePreset', presetId),
  setDefaultTerminalPreset: (serverId: string, presetId: string | null) =>
    ipcRenderer.invoke('terminal:setDefaultPreset', serverId, presetId),
  getTerminalTabs: (serverId?: string) => ipcRenderer.invoke('terminal:getTabs', serverId),
  createTerminalTab: (input: CreateTerminalTabInput) =>
    ipcRenderer.invoke('terminal:createTab', input),
  duplicateTerminalTab: (tabId: string) => ipcRenderer.invoke('terminal:duplicateTab', tabId),
  renameTerminalTab: (tabId: string, title: string) =>
    ipcRenderer.invoke('terminal:renameTab', tabId, title),
  writeTerminal: (tabId: string, data: string, sessionId?: string) =>
    ipcRenderer.invoke('terminal:write', tabId, data, sessionId),
  resizeTerminal: (tabId: string, cols: number, rows: number) =>
    ipcRenderer.invoke('terminal:resize', tabId, cols, rows),
  reconnectTerminalTab: (tabId: string) =>
    ipcRenderer.invoke('terminal:reconnectTab', tabId),
  closeTerminalTab: (tabId: string) => ipcRenderer.invoke('terminal:closeTab', tabId),

  findIpByMac: (mac: string) => ipcRenderer.invoke('network:findIpByMac', mac),
  cancelFindMac: () => ipcRenderer.invoke('network:cancelFindMac'),

  saveQuickCommandGroup: (input: SaveQuickCommandGroupInput) =>
    ipcRenderer.invoke('quickCmd:saveGroup', input),
  deleteQuickCommandGroup: (groupId: string, mode: DeleteQuickCommandGroupMode) =>
    ipcRenderer.invoke('quickCmd:deleteGroup', groupId, mode),
  toggleQuickCommandGroupCollapse: (groupId: string, collapsed: boolean) =>
    ipcRenderer.invoke('quickCmd:toggleGroupCollapse', groupId, collapsed),
  saveQuickCommandItem: (input: SaveQuickCommandItemInput) =>
    ipcRenderer.invoke('quickCmd:saveItem', input),
  deleteQuickCommandItem: (itemId: string) => ipcRenderer.invoke('quickCmd:deleteItem', itemId),
  exportQuickCommandsToFile: (groupIds: string[]) =>
    ipcRenderer.invoke('quickCmd:exportToFile', groupIds),
  pickQuickCommandsImportFile: () => ipcRenderer.invoke('quickCmd:pickImportFile'),
  importQuickCommandsFromFile: (options: QuickCommandImportOptions) =>
    ipcRenderer.invoke('quickCmd:importFromFile', options),

  onServerStatusChanged: (cb: (status: ServerRuntimeStatus) => void) =>
    subscribe<ServerRuntimeStatus>('event:serverStatusChanged', cb),
  onSyncRuntimeChanged: (cb: (runtime: SyncTaskRuntime) => void) =>
    subscribe<SyncTaskRuntime>('event:syncRuntimeChanged', cb),
  onLogAppended: (cb: (entry: LogEntry) => void) =>
    subscribe<LogEntry>('event:logAppended', cb),
  onTerminalData: (cb: (payload: { tabId: string; serverId: string; data: string }) => void) =>
    subscribe<{ tabId: string; serverId: string; data: string }>('event:terminalData', cb),
  onTerminalTabChanged: (cb: (tab: TerminalTabInfo) => void) =>
    subscribe<TerminalTabInfo>('event:terminalTabChanged', cb),
  onTerminalTabClosed: (cb: (payload: { tabId: string; serverId: string }) => void) =>
    subscribe<{ tabId: string; serverId: string }>('event:terminalTabClosed', cb),
  onMacLookupProgress: (cb: (progress: MacLookupProgress) => void) =>
    subscribe<MacLookupProgress>('event:macLookupProgress', cb)
}

export type { NexTermApi }

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error('Failed to expose preload API:', error)
  }
} else {
  ;(window as unknown as { api: NexTermApi }).api = api
}
