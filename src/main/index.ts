import { app, BrowserWindow, nativeTheme, safeStorage, shell } from 'electron'
import { join, resolve } from 'path'
import { electronApp, is, optimizer } from '@electron-toolkit/utils'
import type { ThemeMode } from '@shared/types'
import { registerIpcHandlers } from './ipcHandlers'
import { AdbService } from './services/adbService'
import { BuiltinEnvService } from './services/builtinEnvService'
import { ConfigStore, type SecretStoreAdapter } from './services/configStore'
import { MacLookupService } from './services/macLookupService'
import { SshSessionManager } from './services/sshSessionManager'
import { SyncEngine } from './services/syncEngine'
import { TerminalManager } from './services/terminalManager'
import { resolveTitleBarOverlayOptions } from './services/titleBarTheme'

// Ensure Electron stores userData under AppData\Roaming\NexTerm rather than package.json "name"
app.setName('NexTerm')
const profileDirectory = app.commandLine.getSwitchValue('user-data-dir')
app.setPath('userData', profileDirectory ? resolve(profileDirectory) : join(app.getPath('appData'), 'NexTerm'))

let adbService: AdbService | null = null
let mainWindow: BrowserWindow | null = null
let sshManager: SshSessionManager | null = null
let syncEngine: SyncEngine | null = null
let terminalManager: TerminalManager | null = null
let macLookupService: MacLookupService | null = null

function createElectronSecretStore(): SecretStoreAdapter {
  return {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plainText: string) => safeStorage.encryptString(plainText).toString('base64'),
    decrypt: (cipherText: string) =>
      safeStorage.decryptString(Buffer.from(cipherText, 'base64'))
  }
}

function applyTitleBarTheme(win: BrowserWindow | null, theme: ThemeMode): void {
  if (!win || win.isDestroyed() || process.platform !== 'win32') return
  try {
    win.setTitleBarOverlay(resolveTitleBarOverlayOptions(theme, nativeTheme.shouldUseDarkColors))
  } catch {
    // Ignore on platforms/modes where titleBarOverlay is unavailable
  }
}

function createWindow(initialTheme: ThemeMode): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 760,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    title: 'NexTerm Workbench',
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: resolveTitleBarOverlayOptions(
            initialTheme,
            nativeTheme.shouldUseDarkColors
          )
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.nexterm.workbench')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  const userDataDir = app.getPath('userData')
  const configStore = new ConfigStore(userDataDir, createElectronSecretStore())
  const builtinEnvService = new BuiltinEnvService()
  sshManager = new SshSessionManager(configStore)
  adbService = new AdbService(configStore.getConfig().adb)
  syncEngine = new SyncEngine(configStore, sshManager, adbService)
  terminalManager = new TerminalManager(configStore, sshManager, builtinEnvService, undefined, adbService)
  macLookupService = new MacLookupService()

  const syncTitleBarTheme = (theme: ThemeMode): void => {
    applyTitleBarTheme(mainWindow, theme)
  }

  registerIpcHandlers({
    configStore,
    adbService,
    sshManager,
    syncEngine,
    terminalManager,
    macLookupService,
    builtinEnvService,
    getMainWindow: () => mainWindow,
    syncTitleBarTheme
  })

  nativeTheme.on('updated', () => {
    applyTitleBarTheme(mainWindow, configStore.getConfig().theme)
  })

  void adbService.detect()
  createWindow(configStore.getConfig().theme)
  if (mainWindow && configStore.getConfig().alwaysOnTop) {
    mainWindow.setAlwaysOnTop(true)
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(configStore.getConfig().theme)
      if (mainWindow && configStore.getConfig().alwaysOnTop) {
        mainWindow.setAlwaysOnTop(true)
      }
    }
  })
})

let waitingToQuit = false
app.on('before-quit', (event) => {
  const pending = syncEngine?.getPendingTransfers() ?? []
  if (pending.length > 0) {
    event.preventDefault()
    if (!waitingToQuit) {
      waitingToQuit = true
      syncEngine?.disposeAll()
      void Promise.allSettled(pending).then(() => app.quit())
    }
    return
  }
  adbService?.dispose()
  macLookupService?.dispose()
  terminalManager?.disposeAll()
  syncEngine?.disposeAll()
  sshManager?.disposeAll()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
