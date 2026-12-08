export type ThemeMode = 'system' | 'light' | 'dark'
export type AppLanguage = 'en' | 'zh-CN'
export type AuthMethodUsed = 'privateKey' | 'password'
export type ServerConnectionState = 'disconnected' | 'connecting' | 'connected' | 'interrupted'

export interface ServerProfile {
  id: string
  name?: string
  primaryHost: string
  backupHost?: string
  macAddress?: string
  port: number
  timeoutSec: number
  username: string
  privateKeyPath?: string
  rememberPassword: boolean
  hasSavedPassword?: boolean
  lastConnectedAt?: number
}

export interface SaveServerInput {
  id?: string
  name?: string
  primaryHost: string
  backupHost?: string
  macAddress?: string
  port: number
  timeoutSec: number
  username: string
  privateKeyPath?: string
  rememberPassword: boolean
  password?: string
  clearSavedPassword?: boolean
}

export interface SshConfigPathInfo {
  effectivePath: string
  defaultPath: string
  isCustom: boolean
  exists: boolean
  savedPaths: string[]
}

export interface SshConfigHostEntry {
  blockIndex: number
  fileVersion: string
  host: string
  hostName?: string
  user?: string
  port?: number
  identityFile?: string
  isManagedCompatible: boolean
  rawLineStart: number
  rawLineEnd: number
}

export interface SaveSshConfigEntryInput {
  originalHost?: string
  blockIndex?: number
  expectedPath?: string
  expectedFileVersion?: string
  host: string
  hostName?: string
  user?: string
  port?: number
  identityFile?: string
  preservePort?: boolean
  overwriteExisting?: boolean
}

export interface SshConfigUpsertResult {
  status: 'saved' | 'conflict' | 'version_changed'
  entry?: SshConfigHostEntry
  existingEntry?: SshConfigHostEntry
  effectivePath: string
  fileVersion: string
}

export interface LocalSshSessionStartInput {
  mode: 'saved_host' | 'adhoc_form'
  host?: string
  hostName?: string
  user?: string
  identityFile?: string
  cols?: number
  rows?: number
}

export interface LocalSshSessionInfo {
  sessionId: string
  commandDisplay: string
}

export interface LocalSshDataEvent {
  sessionId: string
  data: string
}

export interface LocalSshExitedEvent {
  sessionId: string
  exitCode?: number
  error?: string
}

export interface ServerConnectAttemptError {
  host: string
  role: 'primary' | 'backup'
  reason: string
}

export interface ServerRuntimeStatus {
  serverId: string
  state: ServerConnectionState
  activeHost?: string
  activeHostRole?: 'primary' | 'backup'
  authMethodUsed?: AuthMethodUsed
  connectingMessage?: string
  errors?: ServerConnectAttemptError[]
  activeTaskCount: number
  suspendedTaskCount: number
}

export interface AdbSettings {
  enabled: boolean
  manualPath: string
}

export interface AdbDevice {
  serial: string
  state: string
}

export interface AdbStatus extends AdbSettings {
  executable?: string
  version?: string
  detectionError?: string
  devices: AdbDevice[]
  queryError?: string
  refreshing: boolean
}

export type SyncEndpoint =
  | { kind: 'local'; path: string }
  | { kind: 'ssh'; deviceId: string; path: string }
  | { kind: 'adb'; deviceId: string; path: string }

export interface SyncEndpoints {
  source: SyncEndpoint
  target: SyncEndpoint
}

export type SyncDirection = 'remote-to-local' | 'local-to-remote'
export type SyncMode = 'copy' | 'mirror'

export interface SyncItem {
  endpoints?: SyncEndpoints
  id: string
  serverId: string
  name?: string
  remotePath: string
  localPath: string
  direction: SyncDirection
  mode: SyncMode
  intervalSec: number
  createdAt: number
  updatedAt: number
}

export interface SaveSyncItemInput {
  endpoints?: SyncEndpoints
  id?: string
  serverId: string
  name?: string
  remotePath: string
  localPath: string
  direction: SyncDirection
  mode: SyncMode
  intervalSec: number
}

export type SyncTaskPhase = 'idle' | 'running' | 'polling-wait' | 'suspended'

export interface SyncProgress {
  currentFile?: string
  filesDone: number
  filesTotal: number
  bytesDone: number
  bytesTotal: number
  percent: number
}

export interface SyncTaskLastResult {
  status: 'success' | 'error' | 'cancelled'
  finishedAt: number
  message?: string
  filesTransferred?: number
  bytesTransferred?: number
}

export interface SyncTaskRuntime {
  itemId: string
  serverId: string
  phase: SyncTaskPhase
  continuous: boolean
  nextRunAt?: number
  progress?: SyncProgress
  lastResult?: SyncTaskLastResult
}

export type LogLevel = 'info' | 'warn' | 'error' | 'success'

export interface LogEntry {
  id: string
  serverId: string
  taskId?: string
  taskName: string
  level: LogLevel
  message: string
  timestamp: number
}

export interface TerminalPreset {
  id: string
  serverId: string
  name: string
  remotePath: string
  isDefault: boolean
}

export interface SaveTerminalPresetInput {
  id?: string
  serverId: string
  name: string
  remotePath: string
  isDefault: boolean
}

export type TerminalTabStatus = 'running' | 'exited' | 'interrupted'
export type TerminalSourceKind = 'ssh' | 'local' | 'wsl' | 'adb'

export interface TerminalTabInfo {
  sessionId?: string
  id: string
  serverId: string
  sourceKind: TerminalSourceKind
  title: string
  presetId?: string
  remotePath?: string
  currentPath?: string
  status: TerminalTabStatus
}

export interface CreateTerminalTabInput {
  serverId: string
  sourceKind?: TerminalSourceKind
  title?: string
  presetId?: string
  remotePath?: string
  cols?: number
  rows?: number
}

export type BuiltinEnvKind = 'local' | 'wsl'

export interface BuiltinEnvInfo {
  id: string
  name: string
  kind: BuiltinEnvKind
  executable: string
  visibleInTerminal: boolean
}

export interface AppConfigData {
  servers: ServerProfile[]
  syncItems: SyncItem[]
  terminalPresets: TerminalPreset[]
  quickCommandGroups: QuickCommandGroup[]
  quickCommandItems: QuickCommandItem[]
  theme: ThemeMode
  language?: AppLanguage
  lastSelectedServerId?: string
  alwaysOnTop?: boolean
  defaultTerminalFontSize?: number
  adb?: AdbSettings
  builtinEnvVisibility?: Record<string, boolean>
  sshConfigPath?: string
  sshConfigPaths?: string[]
}

export type QuickCommandScope = 'global' | 'server'
export type QuickCommandEnvType = 'all' | 'ssh' | 'local' | 'wsl' | 'adb'

export interface QuickCommandGroup {
  id: string
  name: string
  scope: QuickCommandScope
  serverId?: string
  envType?: QuickCommandEnvType
  collapsed?: boolean
  order: number
}

export interface QuickCommandItem {
  id: string
  groupId: string
  name: string
  command: string
  confirmBeforeRun: boolean
  description?: string
  envType?: QuickCommandEnvType
  order: number
}

export interface SaveQuickCommandGroupInput {
  id?: string
  name: string
  scope: QuickCommandScope
  serverId?: string
  envType?: QuickCommandEnvType
}

export interface SaveQuickCommandItemInput {
  id?: string
  groupId: string
  name: string
  command: string
  confirmBeforeRun: boolean
  description?: string
  envType?: QuickCommandEnvType | null
}

export type DeleteQuickCommandGroupMode = 'move-to-default' | 'delete-commands'

export interface QuickCommandsExportFile {
  schemaVersion: 1
  app: 'NexTerm'
  appVersion?: string
  exportedAt: string
  groups: Array<{
    name: string
    scope: QuickCommandScope
    envType?: QuickCommandEnvType
    commands: Array<{
      name: string
      command: string
      confirmBeforeRun: boolean
      description?: string
      envType?: QuickCommandEnvType
    }>
  }>
}

export interface QuickCommandExportResult {
  filePath: string
  groupCount: number
  commandCount: number
}

export interface QuickCommandImportPreview {
  filePath: string
  groupCount: number
  commandCount: number
  hasServerScopedGroups: boolean
  groups: Array<{ name: string; scope: QuickCommandScope; commandCount: number }>
}

export interface QuickCommandImportOptions {
  filePath: string
  serverId?: string
  mapServerScopeTo: 'current' | 'global'
}

export interface QuickCommandImportResult {
  addedGroups: number
  addedCommands: number
  skippedCommands: number
}

export interface AppEnvInfo {
  appVersion: string
  platform: string
  tauriVersion: string
  backendRuntime: string
  sshEngine: string
}

export interface PickLocalPathOptions {
  mode: 'directory' | 'file' | 'any'
  defaultPath?: string
  title?: string
}

export interface ActionResult<T = undefined> {
  ok: boolean
  data?: T
  error?: string
}

export interface MacLookupMatch {
  ip: string
  mac: string
  interfaceIndex: number
  interfaceAlias?: string
  state: string
}

export interface MacLookupResult {
  mac: string
  matches: MacLookupMatch[]
  fromCache: boolean
  elapsedMs: number
  scannedHosts: number
}

export interface MacLookupProgress {
  stage: 'cache' | 'discover' | 'scan' | 'done'
  message: string
  percent: number
  scanned?: number
  total?: number
}

export type FileBrowserTarget =
  | { kind: 'ssh'; serverId: string }
  | { kind: 'adb'; serial: string }

export interface FileBrowserEntry {
  name: string
  path: string
  isDir: boolean
  size: number
  mtime: number
  permissions: string
  isHidden: boolean
  isSymlink: boolean
}

export interface FileBrowserListResult {
  resolvedPath: string
  entries: FileBrowserEntry[]
}

export interface FileBrowserTextFile {
  path: string
  content: string
  size: number
}

export type FileBrowserTransferDirection = 'upload' | 'download'
export type FileBrowserTransferStatus = 'running' | 'done' | 'error' | 'cancelled'

export interface FileBrowserTransferItem {
  id: string
  direction: FileBrowserTransferDirection
  targetKind: 'ssh' | 'adb'
  targetLabel: string
  name: string
  localPath: string
  remotePath: string
  transferredBytes: number
  totalBytes: number
  progress: number
  status: FileBrowserTransferStatus
  error?: string
  createdAt: number
}

export interface NexTermApi {
  getAdbStatus: () => Promise<AdbStatus>
  setAdbSettings: (settings: AdbSettings) => Promise<AdbStatus>
  detectAdb: () => Promise<AdbStatus>
  refreshAdbDevices: () => Promise<AdbStatus>
  onAdbStatusChanged: (cb: (status: AdbStatus) => void) => () => void
  getEnvInfo: () => Promise<AppEnvInfo>
  getConfig: () => Promise<AppConfigData>
  setTheme: (theme: ThemeMode) => Promise<void>
  setLanguage: (language: AppLanguage) => Promise<void>
  setLastSelectedServer: (serverId: string | undefined) => Promise<void>
  setAlwaysOnTop: (flag: boolean) => Promise<boolean>
  toggleFullScreen: () => Promise<boolean>
  setDefaultTerminalFontSize: (size: number) => Promise<void>
  getBuiltinEnvs: () => Promise<BuiltinEnvInfo[]>
  setBuiltinEnvVisibility: (envId: string, visible: boolean) => Promise<void>
  openConfigDir: () => Promise<ActionResult>
  quitApp: () => Promise<void>
  detectDefaultPrivateKey: () => Promise<string | null>
  pickLocalPath: (options: PickLocalPathOptions) => Promise<string | null>
  openLocalFolder: (localPath: string) => Promise<ActionResult>

  saveServer: (input: SaveServerInput) => Promise<ActionResult<ServerProfile>>
  getSshConfigPath: () => Promise<SshConfigPathInfo>
  setSshConfigPath: (path?: string | null) => Promise<SshConfigPathInfo>
  addSshConfigPath: (path: string) => Promise<ActionResult<SshConfigPathInfo>>
  removeSshConfigPath: (path: string) => Promise<ActionResult<SshConfigPathInfo>>
  listSshConfigEntries: () => Promise<SshConfigHostEntry[]>
  upsertSshConfigEntry: (input: SaveSshConfigEntryInput) => Promise<SshConfigUpsertResult>
  deleteSshConfigEntry: (host: string, blockIndex?: number, expectedFileVersion?: string) => Promise<void>
  importServersFromSshConfig: (
    inputs: (Pick<SaveServerInput, 'primaryHost' | 'username'> & Partial<SaveServerInput>)[]
  ) => Promise<ServerProfile[]>
  startLocalSshSession: (input: LocalSshSessionStartInput) => Promise<LocalSshSessionInfo>
  writeLocalSsh: (sessionId: string, data: string) => Promise<void>
  resizeLocalSsh: (sessionId: string, cols: number, rows: number) => Promise<void>
  closeLocalSshSession: (sessionId: string) => Promise<void>
  deleteServer: (serverId: string) => Promise<ActionResult>
  getServerStatuses: () => Promise<Record<string, ServerRuntimeStatus>>
  connectServer: (serverId: string, oneTimePassword?: string) => Promise<ServerRuntimeStatus>
  cancelConnect: (serverId: string) => Promise<void>
  disconnectServer: (serverId: string) => Promise<void>

  saveSyncItem: (input: SaveSyncItemInput) => Promise<ActionResult<SyncItem>>
  deleteSyncItem: (itemId: string) => Promise<ActionResult>
  flipSyncDirection: (itemId: string) => Promise<ActionResult<SyncItem>>
  getSyncRuntimes: () => Promise<Record<string, SyncTaskRuntime>>
  startSingleSync: (itemId: string) => Promise<ActionResult>
  cancelSingleSync: (itemId: string) => Promise<ActionResult>
  startContinuousSync: (itemId: string) => Promise<ActionResult>
  stopContinuousSync: (itemId: string) => Promise<ActionResult>
  getLogs: (serverId?: string) => Promise<LogEntry[]>
  clearLogs: (serverId?: string) => Promise<void>

  saveTerminalPreset: (input: SaveTerminalPresetInput) => Promise<ActionResult<TerminalPreset>>
  deleteTerminalPreset: (presetId: string) => Promise<ActionResult>
  setDefaultTerminalPreset: (
    serverId: string,
    presetId: string | null
  ) => Promise<TerminalPreset[]>
  getTerminalTabs: (serverId?: string) => Promise<TerminalTabInfo[]>
  createTerminalTab: (input: CreateTerminalTabInput) => Promise<ActionResult<TerminalTabInfo>>
  duplicateTerminalTab: (tabId: string) => Promise<ActionResult<TerminalTabInfo>>
  renameTerminalTab: (tabId: string, title: string) => Promise<ActionResult>
  writeTerminal: (tabId: string, data: string, sessionId?: string) => Promise<boolean>
  resizeTerminal: (tabId: string, cols: number, rows: number) => Promise<void>
  reconnectTerminalTab: (tabId: string) => Promise<ActionResult>
  closeTerminalTab: (tabId: string) => Promise<void>

  findIpByMac: (mac: string) => Promise<ActionResult<MacLookupResult>>
  cancelFindMac: () => Promise<void>

  saveQuickCommandGroup: (
    input: SaveQuickCommandGroupInput
  ) => Promise<ActionResult<QuickCommandGroup>>
  deleteQuickCommandGroup: (
    groupId: string,
    mode: DeleteQuickCommandGroupMode
  ) => Promise<ActionResult<{ groups: QuickCommandGroup[]; items: QuickCommandItem[] }>>
  toggleQuickCommandGroupCollapse: (groupId: string, collapsed: boolean) => Promise<void>
  saveQuickCommandItem: (
    input: SaveQuickCommandItemInput
  ) => Promise<ActionResult<QuickCommandItem>>
  deleteQuickCommandItem: (itemId: string) => Promise<ActionResult>
  exportQuickCommandsToFile: (
    groupIds: string[]
  ) => Promise<ActionResult<QuickCommandExportResult>>
  pickQuickCommandsImportFile: () => Promise<ActionResult<QuickCommandImportPreview>>
  importQuickCommandsFromFile: (
    options: QuickCommandImportOptions
  ) => Promise<
    ActionResult<
      QuickCommandImportResult & { groups: QuickCommandGroup[]; items: QuickCommandItem[] }
    >
  >

  onServerStatusChanged: (cb: (status: ServerRuntimeStatus) => void) => () => void
  onSyncRuntimeChanged: (cb: (runtime: SyncTaskRuntime) => void) => () => void
  onLogAppended: (cb: (entry: LogEntry) => void) => () => void
  onTerminalData: (
    cb: (payload: { tabId: string; serverId: string; data: string }) => void
  ) => () => void
  onTerminalTabChanged: (cb: (tab: TerminalTabInfo) => void) => () => void
  onTerminalTabClosed: (cb: (payload: { tabId: string; serverId: string }) => void) => () => void
  onMacLookupProgress: (cb: (progress: MacLookupProgress) => void) => () => void
  onLocalSshData: (cb: (payload: LocalSshDataEvent) => void) => Promise<() => void>
  onLocalSshExited: (cb: (payload: LocalSshExitedEvent) => void) => Promise<() => void>

  fbResolveHome: (target: FileBrowserTarget) => Promise<ActionResult<string>>
  fbListDir: (
    target: FileBrowserTarget,
    path: string
  ) => Promise<ActionResult<FileBrowserListResult>>
  fbCreateDir: (
    target: FileBrowserTarget,
    parentPath: string,
    name: string
  ) => Promise<ActionResult>
  fbCreateFile: (
    target: FileBrowserTarget,
    parentPath: string,
    name: string
  ) => Promise<ActionResult>
  fbRename: (
    target: FileBrowserTarget,
    path: string,
    newName: string
  ) => Promise<ActionResult>
  fbDelete: (target: FileBrowserTarget, paths: string[]) => Promise<ActionResult>
  fbPaste: (
    target: FileBrowserTarget,
    sourcePaths: string[],
    destDir: string,
    mode: 'copy' | 'cut'
  ) => Promise<ActionResult<number>>
  fbReadText: (
    target: FileBrowserTarget,
    path: string
  ) => Promise<ActionResult<FileBrowserTextFile>>
  fbWriteText: (
    target: FileBrowserTarget,
    path: string,
    content: string
  ) => Promise<ActionResult>
  fbUpload: (
    target: FileBrowserTarget,
    localPaths: string[],
    remoteDir: string
  ) => Promise<ActionResult<FileBrowserTransferItem[]>>
  fbDownload: (
    target: FileBrowserTarget,
    remotePaths: string[],
    localDir: string
  ) => Promise<ActionResult<FileBrowserTransferItem[]>>
  fbCancelTransfer: (transferId: string) => Promise<ActionResult>
  fbGetTransfers: () => Promise<FileBrowserTransferItem[]>
  fbClearFinishedTransfers: () => Promise<void>
  onFbTransferChanged: (cb: (item: FileBrowserTransferItem) => void) => () => void
}
