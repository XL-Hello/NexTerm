import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type {
  AdbSettings,
  AdbStatus,
  AppLanguage,
  CreateTerminalTabInput,
  DeleteQuickCommandGroupMode,
  FileBrowserTarget,
  FileBrowserTransferItem,
  LocalSshDataEvent,
  LocalSshExitedEvent,
  LogEntry,
  MacLookupProgress,
  NexTermApi,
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
  ThemeMode
} from '@shared/types'

function subscribe<T>(eventName: string, cb: (payload: T) => void): () => void {
  let active = true
  let unlistenFn: UnlistenFn | null = null

  void listen<T>(eventName, (event) => {
    if (active) {
      cb(event.payload)
    }
  }).then((fn) => {
    if (!active) {
      fn()
    } else {
      unlistenFn = fn
    }
  })

  return () => {
    active = false
    if (unlistenFn) {
      unlistenFn()
      unlistenFn = null
    }
  }
}

export const tauriApi: NexTermApi = {
  getAdbStatus: () => invoke('adb_get_status'),
  detectAdb: () => invoke('adb_detect'),
  refreshAdbDevices: () => invoke('adb_refresh'),
  setAdbSettings: (settings: AdbSettings) => invoke('adb_set_settings', { settings }),
  onAdbStatusChanged: (cb) => subscribe<AdbStatus>('event:adbStatusChanged', cb),

  getEnvInfo: () => invoke('app_get_env_info'),
  getConfig: () => invoke('config_get'),
  setTheme: (theme: ThemeMode) => invoke('config_set_theme', { theme }),
  setLanguage: (language: AppLanguage) => invoke('config_set_language', { language }),
  setLastSelectedServer: (serverId: string | undefined) =>
    invoke('config_set_last_selected_server', { serverId: serverId ?? null }),
  setAlwaysOnTop: (flag: boolean) => invoke('window_set_always_on_top', { flag }),
  toggleFullScreen: () => invoke('window_toggle_fullscreen'),
  setDefaultTerminalFontSize: (size: number) =>
    invoke('config_set_default_terminal_font_size', { size }),
  getBuiltinEnvs: () => invoke('env_get_builtins'),
  setBuiltinEnvVisibility: (envId: string, visible: boolean) =>
    invoke('config_set_builtin_env_visibility', { envId, visible }),
  openConfigDir: () => invoke('app_open_config_dir'),
  quitApp: () => invoke('app_quit'),
  detectDefaultPrivateKey: () => invoke('config_detect_default_private_key'),
  pickLocalPath: (options: PickLocalPathOptions) => invoke('dialog_pick_local_path', { options }),
  openLocalFolder: (localPath: string) => invoke('shell_open_local_folder', { localPath }),

  saveServer: (input: SaveServerInput) => invoke('server_save', { input }),
  getSshConfigPath: () => invoke('ssh_config_get_path'),
  setSshConfigPath: (path) => invoke('ssh_config_set_path', { path: path ?? null }),
  addSshConfigPath: (path) => invoke('ssh_config_add_path', { path }),
  removeSshConfigPath: (path) => invoke('ssh_config_remove_path', { path }),
  listSshConfigEntries: () => invoke('ssh_config_list_entries'),
  upsertSshConfigEntry: (input) => invoke('ssh_config_upsert_entry', { input }),
  deleteSshConfigEntry: (host, blockIndex, expectedFileVersion) =>
    invoke('ssh_config_delete_entry', { host, blockIndex, expectedFileVersion }),
  importServersFromSshConfig: (inputs) => invoke('ssh_config_import_servers', { inputs }),
  startLocalSshSession: (input) => invoke('local_ssh_start_session', { input }),
  writeLocalSsh: (sessionId, data) => invoke('local_ssh_write', { sessionId, data }),
  resizeLocalSsh: (sessionId, cols, rows) => invoke('local_ssh_resize', { sessionId, cols, rows }),
  closeLocalSshSession: (sessionId) => invoke('local_ssh_close_session', { sessionId }),
  onLocalSshData: (cb) => listen<LocalSshDataEvent>('event:localSshData', ({ payload }) => cb(payload)),
  onLocalSshExited: (cb) =>
    listen<LocalSshExitedEvent>('event:localSshExited', ({ payload }) => cb(payload)),

  deleteServer: (serverId: string) => invoke('server_delete', { serverId }),
  getServerStatuses: () => invoke('server_get_statuses'),
  connectServer: (serverId: string, oneTimePassword?: string) =>
    invoke('server_connect', { serverId, oneTimePassword: oneTimePassword ?? null }),
  cancelConnect: (serverId: string) => invoke('server_cancel_connect', { serverId }),
  disconnectServer: (serverId: string) => invoke('server_disconnect', { serverId }),

  saveSyncItem: (input: SaveSyncItemInput) => invoke('sync_save_item', { input }),
  deleteSyncItem: (itemId: string) => invoke('sync_delete_item', { itemId }),
  flipSyncDirection: (itemId: string) => invoke('sync_flip_direction', { itemId }),
  getSyncRuntimes: () => invoke('sync_get_runtimes'),
  startSingleSync: (itemId: string) => invoke('sync_start_single', { itemId }),
  cancelSingleSync: (itemId: string) => invoke('sync_cancel_single', { itemId }),
  startContinuousSync: (itemId: string) => invoke('sync_start_continuous', { itemId }),
  stopContinuousSync: (itemId: string) => invoke('sync_stop_continuous', { itemId }),
  getLogs: (serverId?: string) => invoke('sync_get_logs', { serverId: serverId ?? null }),
  clearLogs: (serverId?: string) => invoke('sync_clear_logs', { serverId: serverId ?? null }),

  saveTerminalPreset: (input: SaveTerminalPresetInput) => invoke('terminal_save_preset', { input }),
  deleteTerminalPreset: (presetId: string) => invoke('terminal_delete_preset', { presetId }),
  setDefaultTerminalPreset: (serverId: string, presetId: string | null) =>
    invoke('terminal_set_default_preset', { serverId, presetId }),
  getTerminalTabs: (serverId?: string) =>
    invoke('terminal_get_tabs', { serverId: serverId ?? null }),
  createTerminalTab: (input: CreateTerminalTabInput) => invoke('terminal_create_tab', { input }),
  duplicateTerminalTab: (tabId: string) => invoke('terminal_duplicate_tab', { tabId }),
  renameTerminalTab: (tabId: string, title: string) =>
    invoke('terminal_rename_tab', { tabId, title }),
  writeTerminal: (tabId: string, data: string, sessionId?: string) =>
    invoke('terminal_write', { tabId, data, sessionId: sessionId ?? null }),
  resizeTerminal: (tabId: string, cols: number, rows: number) =>
    invoke('terminal_resize', { tabId, cols, rows }),
  reconnectTerminalTab: (tabId: string) => invoke('terminal_reconnect_tab', { tabId }),
  closeTerminalTab: (tabId: string) => invoke('terminal_close_tab', { tabId }),

  findIpByMac: (mac: string) => invoke('network_find_ip_by_mac', { mac }),
  cancelFindMac: () => invoke('network_cancel_find_mac'),

  saveQuickCommandGroup: (input: SaveQuickCommandGroupInput) =>
    invoke('quick_cmd_save_group', { input }),
  deleteQuickCommandGroup: (groupId: string, mode: DeleteQuickCommandGroupMode) =>
    invoke('quick_cmd_delete_group', { groupId, mode }),
  toggleQuickCommandGroupCollapse: (groupId: string, collapsed: boolean) =>
    invoke('quick_cmd_toggle_group_collapse', { groupId, collapsed }),
  saveQuickCommandItem: (input: SaveQuickCommandItemInput) =>
    invoke('quick_cmd_save_item', { input }),
  deleteQuickCommandItem: (itemId: string) => invoke('quick_cmd_delete_item', { itemId }),
  exportQuickCommandsToFile: (groupIds: string[]) =>
    invoke('quick_cmd_export_to_file', { groupIds }),
  pickQuickCommandsImportFile: () => invoke('quick_cmd_pick_import_file'),
  importQuickCommandsFromFile: (options: QuickCommandImportOptions) =>
    invoke('quick_cmd_import_from_file', { options }),

  onServerStatusChanged: (cb: (status: ServerRuntimeStatus) => void) =>
    subscribe<ServerRuntimeStatus>('event:serverStatusChanged', cb),
  onSyncRuntimeChanged: (cb: (runtime: SyncTaskRuntime) => void) =>
    subscribe<SyncTaskRuntime>('event:syncRuntimeChanged', cb),
  onLogAppended: (cb: (entry: LogEntry) => void) => subscribe<LogEntry>('event:logAppended', cb),
  onTerminalData: (cb: (payload: { tabId: string; serverId: string; data: string }) => void) =>
    subscribe<{ tabId: string; serverId: string; data: string }>('event:terminalData', cb),
  onTerminalTabChanged: (cb: (tab: TerminalTabInfo) => void) =>
    subscribe<TerminalTabInfo>('event:terminalTabChanged', cb),
  onTerminalTabClosed: (cb: (payload: { tabId: string; serverId: string }) => void) =>
    subscribe<{ tabId: string; serverId: string }>('event:terminalTabClosed', cb),
  onMacLookupProgress: (cb: (progress: MacLookupProgress) => void) =>
    subscribe<MacLookupProgress>('event:macLookupProgress', cb),

  fbResolveHome: (target: FileBrowserTarget) => invoke('file_browser_resolve_home', { target }),
  fbListDir: (target: FileBrowserTarget, path: string) =>
    invoke('file_browser_list_dir', { target, path }),
  fbCreateDir: (target: FileBrowserTarget, parentPath: string, name: string) =>
    invoke('file_browser_create_dir', { target, parentPath, name }),
  fbCreateFile: (target: FileBrowserTarget, parentPath: string, name: string) =>
    invoke('file_browser_create_file', { target, parentPath, name }),
  fbRename: (target: FileBrowserTarget, path: string, newName: string) =>
    invoke('file_browser_rename', { target, path, newName }),
  fbDelete: (target: FileBrowserTarget, paths: string[]) =>
    invoke('file_browser_delete', { target, paths }),
  fbPaste: (
    target: FileBrowserTarget,
    sourcePaths: string[],
    destDir: string,
    mode: 'copy' | 'cut'
  ) => invoke('file_browser_paste', { target, sourcePaths, destDir, mode }),
  fbReadText: (target: FileBrowserTarget, path: string) =>
    invoke('file_browser_read_text', { target, path }),
  fbWriteText: (target: FileBrowserTarget, path: string, content: string) =>
    invoke('file_browser_write_text', { target, path, content }),
  fbUpload: (target: FileBrowserTarget, localPaths: string[], remoteDir: string) =>
    invoke('file_browser_upload', { target, localPaths, remoteDir }),
  fbDownload: (target: FileBrowserTarget, remotePaths: string[], localDir: string) =>
    invoke('file_browser_download', { target, remotePaths, localDir }),
  fbCancelTransfer: (transferId: string) =>
    invoke('file_browser_cancel_transfer', { transferId }),
  fbGetTransfers: () => invoke('file_browser_get_transfers'),
  fbClearFinishedTransfers: () => invoke('file_browser_clear_finished_transfers'),
  onFbTransferChanged: (cb: (item: FileBrowserTransferItem) => void) =>
    subscribe<FileBrowserTransferItem>('event:fbTransferChanged', cb)
}

export function installTauriBridge(): void {
  ;(window as unknown as { api: NexTermApi }).api = tauriApi
}
