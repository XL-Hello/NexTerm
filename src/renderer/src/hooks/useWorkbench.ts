import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ActionResult,
  AppLanguage,
  BuiltinEnvInfo,
  CreateTerminalTabInput,
  DeleteQuickCommandGroupMode,
  LogEntry,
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
  TerminalSourceKind,
  TerminalTabInfo,
  ThemeMode
} from '@shared/types'
import { canRunQuickCommandInAdbContext, splitQuickCommandLinesForExecution } from '@shared/quickCommandUtils'
import { syncUsesSsh } from '@shared/pathSafety'
import { getLineEndingForTerminal, resolveTerminalSourceKind } from '@shared/terminalCwd'
import { translate } from '../i18n'

export type ActiveView = 'devices' | 'terminal' | 'sync'

export interface ToastItem {
  id: string
  message: string
  variant: 'info' | 'success' | 'warning' | 'danger'
}

const MAX_LOGS = 2000
const MAX_TERMINAL_BUFFER_CHARS = 300_000
const MIN_FONT_SIZE = 10
const MAX_FONT_SIZE = 22
const DEFAULT_FONT_SIZE = 14

function clampFontSize(size: number): number {
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(size)))
}

export function useWorkbench() {
  const [loading, setLoading] = useState(true)
  const [servers, setServers] = useState<ServerProfile[]>([])
  const [builtinEnvs, setBuiltinEnvs] = useState<BuiltinEnvInfo[]>([])
  const [syncItems, setSyncItems] = useState<SyncItem[]>([])
  const [terminalPresets, setTerminalPresets] = useState<TerminalPreset[]>([])
  const [quickCommandGroups, setQuickCommandGroups] = useState<QuickCommandGroup[]>([])
  const [quickCommandItems, setQuickCommandItems] = useState<QuickCommandItem[]>([])
  const [theme, setThemeState] = useState<ThemeMode>('system')
  const [language, setLanguageState] = useState<AppLanguage>('en')
  const languageRef = useRef<AppLanguage>('en')
  languageRef.current = language
  const [selectedServerId, setSelectedServerId] = useState<string | undefined>(undefined)

  const [activeView, setActiveView] = useState<ActiveView>('devices')
  const [quickCmdPanelOpen, setQuickCmdPanelOpen] = useState(false)
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [logPanelOpen, setLogPanelOpen] = useState(false)
  const [alwaysOnTop, setAlwaysOnTopState] = useState(false)
  const [defaultTerminalFontSize, setDefaultTerminalFontSizeState] = useState(DEFAULT_FONT_SIZE)
  const [terminalFontSize, setTerminalFontSize] = useState(DEFAULT_FONT_SIZE)

  const [serverStatuses, setServerStatuses] = useState<Record<string, ServerRuntimeStatus>>({})
  const [syncRuntimes, setSyncRuntimes] = useState<Record<string, SyncTaskRuntime>>({})
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [terminalTabsByServer, setTerminalTabsByServer] = useState<
    Record<string, TerminalTabInfo[]>
  >({})
  const [activeTerminalTabId, setActiveTerminalTabId] = useState<string | undefined>(undefined)
  const [terminalFilterIds, setTerminalFilterIds] = useState<string[]>([])

  const [toasts, setToasts] = useState<ToastItem[]>([])

  // Terminal output buffers & live data listeners (keyed by tabId)
  const terminalBuffersRef = useRef<Map<string, string>>(new Map())
  const terminalListenersRef = useRef<Map<string, (data: string) => void>>(new Map())
  const terminalClearListenersRef = useRef<Map<string, () => void>>(new Map())

  const addToast = useCallback(
    (message: string, variant: ToastItem['variant'] = 'info', durationMs = 3200) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      setToasts((prev) => [...prev.slice(-3), { id, message, variant }])
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id))
      }, durationMs)
    },
    []
  )

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  // Sync theme attribute to <html>
  useEffect(() => {
    const root = document.documentElement
    if (theme === 'system') {
      root.removeAttribute('data-theme')
    } else {
      root.dataset.theme = theme
    }
  }, [theme])

  const setTheme = useCallback(async (next: ThemeMode) => {
    setThemeState(next)
    try {
      await window.api.setTheme(next)
    } catch (err) {
      console.error('Failed to persist theme:', err)
    }
  }, [])

  const setLanguage = useCallback(async (next: AppLanguage) => {
    languageRef.current = next
    setLanguageState(next)
    try {
      await window.api.setLanguage(next)
    } catch (err) {
      console.error('Failed to persist language:', err)
    }
  }, [])

  const cycleTheme = useCallback(() => {
    const order: ThemeMode[] = ['system', 'light', 'dark']
    const next = order[(order.indexOf(theme) + 1) % order.length]
    void setTheme(next)
  }, [theme, setTheme])

  const selectServer = useCallback((serverId: string | undefined) => {
    setSelectedServerId(serverId)
    void window.api.setLastSelectedServer(serverId).catch(console.error)
  }, [])

  const toggleQuickCmdPanel = useCallback(() => {
    if (activeView !== 'terminal') {
      setActiveView('terminal')
      setQuickCmdPanelOpen(true)
    } else {
      setQuickCmdPanelOpen((v) => !v)
    }
  }, [activeView])

  const toggleAlwaysOnTop = useCallback(async () => {
    const next = !alwaysOnTop
    try {
      const applied = await window.api.setAlwaysOnTop(next)
      setAlwaysOnTopState(applied)
      addToast(
        translate(languageRef.current, applied ? 'toast.alwaysOnTopOn' : 'toast.alwaysOnTopOff'),
        'info',
        2000
      )
    } catch (err) {
      console.error('Failed to toggle alwaysOnTop:', err)
      addToast(
        err instanceof Error
          ? err.message
          : translate(languageRef.current, 'toast.alwaysOnTopOff'),
        'danger'
      )
    }
  }, [alwaysOnTop, addToast])

  const toggleFullScreen = useCallback(async () => {
    try {
      await window.api.toggleFullScreen()
    } catch (err) {
      console.error('Failed to toggle full screen:', err)
    }
  }, [])

  const setDefaultTerminalFontSize = useCallback(async (size: number) => {
    const clamped = clampFontSize(size)
    setDefaultTerminalFontSizeState(clamped)
    setTerminalFontSize(clamped)
    try {
      await window.api.setDefaultTerminalFontSize(clamped)
    } catch (err) {
      console.error('Failed to persist defaultTerminalFontSize:', err)
    }
  }, [])

  const adjustTerminalFontSize = useCallback((delta: number) => {
    setTerminalFontSize((prev) => {
      const next = clampFontSize(prev + delta)
      setDefaultTerminalFontSizeState(next)
      void window.api.setDefaultTerminalFontSize(next).catch((err) => {
        console.error('Failed to persist terminal font size:', err)
      })
      return next
    })
  }, [])

  const resetTerminalFontSize = useCallback(() => {
    setDefaultTerminalFontSizeState(DEFAULT_FONT_SIZE)
    setTerminalFontSize(DEFAULT_FONT_SIZE)
    void window.api.setDefaultTerminalFontSize(DEFAULT_FONT_SIZE).catch((err) => {
      console.error('Failed to reset terminal font size:', err)
    })
  }, [])

  const setBuiltinEnvVisibility = useCallback(
    async (envId: string, visible: boolean) => {
      setBuiltinEnvs((prev) =>
        prev.map((env) => (env.id === envId ? { ...env, visibleInTerminal: visible } : env))
      )
      try {
        await window.api.setBuiltinEnvVisibility(envId, visible)
      } catch (err) {
        console.error('Failed to persist builtin env visibility:', err)
        addToast(
          err instanceof Error
            ? err.message
            : translate(languageRef.current, 'toast.serverSaveFailed'),
          'danger'
        )
      }
    },
    [addToast]
  )

  const openConfigDir = useCallback(async () => {
    const res = await window.api.openConfigDir()
    if (!res.ok) {
      addToast(res.error || translate(languageRef.current, 'toast.openConfigDirFailed'), 'warning')
    }
  }, [addToast])

  const quitApp = useCallback(async () => {
    await window.api.quitApp()
  }, [])

  const toggleTerminalFilter = useCallback((deviceId: string) => {
    setTerminalFilterIds((prev) => {
      if (prev.includes(deviceId)) {
        return prev.filter((id) => id !== deviceId)
      }
      return [...prev, deviceId]
    })
  }, [])

  const clearTerminalFilter = useCallback(() => {
    setTerminalFilterIds([])
  }, [])

  // Subscribe to terminal data for a specific xterm instance
  const subscribeTerminalOutput = useCallback(
    (tabId: string, onData: (data: string) => void): (() => void) => {
      terminalListenersRef.current.set(tabId, onData)
      const buffered = terminalBuffersRef.current.get(tabId)
      if (buffered) {
        onData(buffered)
      }
      return () => {
        if (terminalListenersRef.current.get(tabId) === onData) {
          terminalListenersRef.current.delete(tabId)
        }
      }
    },
    []
  )

  const registerTerminalClear = useCallback(
    (tabId: string, onClear: () => void): (() => void) => {
      terminalClearListenersRef.current.set(tabId, onClear)
      return () => {
        if (terminalClearListenersRef.current.get(tabId) === onClear) {
          terminalClearListenersRef.current.delete(tabId)
        }
      }
    },
    []
  )

  const clearTerminalTab = useCallback((tabId: string) => {
    terminalBuffersRef.current.set(tabId, '')
    terminalClearListenersRef.current.get(tabId)?.()
  }, [])

  // Initial load + IPC push event subscriptions
  useEffect(() => {
    let mounted = true

    async function bootstrap() {
      try {
        const [config, statuses, runtimes, initialLogs, envs] = await Promise.all([
          window.api.getConfig(),
          window.api.getServerStatuses(),
          window.api.getSyncRuntimes(),
          window.api.getLogs(),
          window.api.getBuiltinEnvs()
        ])
        if (!mounted) return

        setServers(config.servers)
        setBuiltinEnvs(envs)
        setSyncItems(config.syncItems)
        setTerminalPresets(config.terminalPresets)
        setQuickCommandGroups(config.quickCommandGroups ?? [])
        setQuickCommandItems(config.quickCommandItems ?? [])
        setThemeState(config.theme)
        const initLang: AppLanguage = config.language === 'zh-CN' ? 'zh-CN' : 'en'
        languageRef.current = initLang
        setLanguageState(initLang)
        setAlwaysOnTopState(Boolean(config.alwaysOnTop))
        const initFont = clampFontSize(config.defaultTerminalFontSize ?? DEFAULT_FONT_SIZE)
        setDefaultTerminalFontSizeState(initFont)
        setTerminalFontSize(initFont)
        setServerStatuses(statuses)
        setSyncRuntimes(runtimes)
        setLogs(initialLogs.slice(-MAX_LOGS))

        const initialSelected =
          config.lastSelectedServerId &&
          config.servers.some((s) => s.id === config.lastSelectedServerId)
            ? config.lastSelectedServerId
            : config.servers[0]?.id
        setSelectedServerId(initialSelected)

        // Load all existing terminal tabs across SSH servers and built-in environments
        const initialTabs = await window.api.getTerminalTabs()
        if (!mounted) return
        const tabsMap: Record<string, TerminalTabInfo[]> = {}
        for (const tab of initialTabs) {
          if (!tabsMap[tab.serverId]) {
            tabsMap[tab.serverId] = []
          }
          tabsMap[tab.serverId].push(tab)
        }
        setTerminalTabsByServer(tabsMap)
        if (initialTabs.length > 0) {
          setActiveTerminalTabId(initialTabs[0].id)
        }
      } catch (err) {
        console.error('Failed to bootstrap workbench:', err)
        addToast(translate(languageRef.current, 'toast.bootstrapFailed'), 'danger')
      } finally {
        if (mounted) setLoading(false)
      }
    }

    void bootstrap()

    const unsubServer = window.api.onServerStatusChanged((status) => {
      setServerStatuses((prev) => ({ ...prev, [status.serverId]: status }))
    })

    const unsubSync = window.api.onSyncRuntimeChanged((runtime) => {
      setSyncRuntimes((prev) => ({ ...prev, [runtime.itemId]: runtime }))
    })

    const unsubLog = window.api.onLogAppended((entry) => {
      setLogs((prev) => {
        const next = [...prev, entry]
        return next.length > MAX_LOGS ? next.slice(-MAX_LOGS) : next
      })
    })

    const unsubTermData = window.api.onTerminalData(({ tabId, data }) => {
      const existing = terminalBuffersRef.current.get(tabId) ?? ''
      let combined = existing + data
      if (combined.length > MAX_TERMINAL_BUFFER_CHARS) {
        combined = combined.slice(-MAX_TERMINAL_BUFFER_CHARS)
      }
      terminalBuffersRef.current.set(tabId, combined)
      terminalListenersRef.current.get(tabId)?.(data)
    })

    const unsubTermTab = window.api.onTerminalTabChanged((tab) => {
      setTerminalTabsByServer((prev) => {
        const list = prev[tab.serverId] ?? []
        const idx = list.findIndex((t) => t.id === tab.id)
        const nextList =
          idx >= 0 ? list.map((t, i) => (i === idx ? tab : t)) : [...list, tab]
        return { ...prev, [tab.serverId]: nextList }
      })
      setActiveTerminalTabId((prev) => prev ?? tab.id)
    })

    const unsubTermClosed = window.api.onTerminalTabClosed(({ tabId, serverId }) => {
      terminalBuffersRef.current.delete(tabId)
      terminalListenersRef.current.delete(tabId)
      terminalClearListenersRef.current.delete(tabId)
      setTerminalTabsByServer((prev) => {
        const list = prev[serverId] ?? []
        const idx = list.findIndex((t) => t.id === tabId)
        if (idx < 0) return prev
        const nextMap = { ...prev, [serverId]: list.filter((t) => t.id !== tabId) }
        const remainingFlat = Object.values(nextMap).flat()
        setActiveTerminalTabId((activePrev) => {
          if (activePrev !== tabId) return activePrev
          return remainingFlat[Math.min(idx, remainingFlat.length - 1)]?.id
        })
        return nextMap
      })
    })

    return () => {
      mounted = false
      unsubServer()
      unsubSync()
      unsubLog()
      unsubTermData()
      unsubTermTab()
      unsubTermClosed()
    }
  }, [addToast])

  // Global cross-device terminal derived data
  const allTerminalTabs = useMemo(
    () => Object.values(terminalTabsByServer).flat(),
    [terminalTabsByServer]
  )

  const visibleTerminalTabs = useMemo(() => {
    if (terminalFilterIds.length === 0) return allTerminalTabs
    const filterSet = new Set(terminalFilterIds)
    return allTerminalTabs.filter((t) => filterSet.has(t.serverId) || (t.sourceKind === 'adb' && filterSet.has('adb:')))
  }, [allTerminalTabs, terminalFilterIds])

  const activeTerminalTab = useMemo<TerminalTabInfo | undefined>(() => {
    if (activeTerminalTabId) {
      const inVisible = visibleTerminalTabs.find((t) => t.id === activeTerminalTabId)
      if (inVisible) return inVisible
    }
    return visibleTerminalTabs[0]
  }, [activeTerminalTabId, visibleTerminalTabs])

  const firstOnlineServerId = useMemo(
    () => servers.find((s) => serverStatuses[s.id]?.state === 'connected')?.id,
    [servers, serverStatuses]
  )

  const activeTerminalServerId = useMemo(
    () => activeTerminalTab?.serverId ?? firstOnlineServerId ?? servers[0]?.id,
    [activeTerminalTab, firstOnlineServerId, servers]
  )

  const currentQuickCommandGroups = useMemo(() => {
    return quickCommandGroups
      .filter(
        (g) =>
          g.scope === 'global' || (g.scope === 'server' && g.serverId === activeTerminalServerId)
      )
      .sort((a, b) => a.order - b.order)
  }, [quickCommandGroups, activeTerminalServerId])

  const currentQuickCommandItems = useMemo(() => {
    const visibleGroupIds = new Set(currentQuickCommandGroups.map((g) => g.id))
    return quickCommandItems
      .filter((item) => visibleGroupIds.has(item.groupId))
      .sort((a, b) => a.order - b.order)
  }, [quickCommandItems, currentQuickCommandGroups])

  const globalStats = useMemo(() => {
    let onlineCount = 0
    let interruptedCount = 0
    let activeTasks = 0
    for (const s of servers) {
      const st = serverStatuses[s.id]
      if (st?.state === 'connected') onlineCount += 1
      if (st?.state === 'interrupted') interruptedCount += 1
      if (st) activeTasks += st.activeTaskCount
    }
    return {
      totalServers: servers.length,
      onlineCount,
      interruptedCount,
      activeTasks,
      totalTerminalTabs: allTerminalTabs.length,
      totalSyncItems: syncItems.length
    }
  }, [servers, serverStatuses, allTerminalTabs.length, syncItems.length])

  // Server actions
  const refreshServersAfterSshImport = useCallback(async (imported: ServerProfile[]) => {
    try {
      const config = await window.api.getConfig()
      setServers(config.servers)
    } catch (error) {
      setServers((previous) => {
        const existingIds = new Set(previous.map(({ id }) => id))
        return [...previous, ...imported.filter(({ id }) => !existingIds.has(id))]
      })
      addToast(translate(languageRef.current, 'sshSync.refreshFailed', {
        error: error instanceof Error ? error.message : String(error)
      }), 'warning')
    }
    addToast(translate(languageRef.current, 'sshSync.imported', { count: imported.length }), 'success', 6000)
  }, [addToast])

  const saveServer = useCallback(
    async (input: SaveServerInput): Promise<ActionResult<ServerProfile>> => {
      const res = await window.api.saveServer(input)
      if (res.ok && res.data) {
        const saved = res.data
        setServers((prev) => {
          const exists = prev.some((s) => s.id === saved.id)
          return exists ? prev.map((s) => (s.id === saved.id ? saved : s)) : [...prev, saved]
        })
        if (!input.id) {
          selectServer(saved.id)
        }
        addToast(
          translate(languageRef.current, input.id ? 'toast.serverUpdated' : 'toast.serverAdded'),
          'success'
        )
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.serverSaveFailed'), 'danger')
      }
      return res
    },
    [addToast, selectServer]
  )

  const deleteServer = useCallback(
    async (serverId: string): Promise<ActionResult> => {
      const res = await window.api.deleteServer(serverId)
      if (res.ok) {
        setServers((prev) => {
          const next = prev.filter((s) => s.id !== serverId)
          if (selectedServerId === serverId) {
            selectServer(next[0]?.id)
          }
          return next
        })
        setSyncItems((prev) => prev.filter((i) => !syncUsesSsh(i, serverId)))
        setTerminalPresets((prev) => prev.filter((p) => p.serverId !== serverId))
        setTerminalFilterIds((prev) => prev.filter((id) => id !== serverId))
        const removedGroupIds = new Set(
          quickCommandGroups
            .filter((g) => g.scope === 'server' && g.serverId === serverId)
            .map((g) => g.id)
        )
        if (removedGroupIds.size > 0) {
          setQuickCommandGroups((prev) => prev.filter((g) => !removedGroupIds.has(g.id)))
          setQuickCommandItems((prev) => prev.filter((i) => !removedGroupIds.has(i.groupId)))
        }
        setServerStatuses((prev) => {
          const copy = { ...prev }
          delete copy[serverId]
          return copy
        })
        setTerminalTabsByServer((prev) => {
          const copy = { ...prev }
          delete copy[serverId]
          return copy
        })
        addToast(translate(languageRef.current, 'toast.serverDeleted'), 'info')
      } else {
        addToast(res.error || translate(languageRef.current, 'toast.serverDeleteFailed'), 'danger')
      }
      return res
    },
    [addToast, selectServer, selectedServerId, quickCommandGroups]
  )

  const connectServer = useCallback(
    async (serverId: string, oneTimePassword?: string) => {
      try {
        const status = await window.api.connectServer(serverId, oneTimePassword)
        setServerStatuses((prev) => ({ ...prev, [serverId]: status }))
        if (status.state === 'connected') {
          const role = translate(
            languageRef.current,
            status.activeHostRole === 'backup' ? 'devices.backup' : 'devices.primary'
          )
          addToast(
            translate(languageRef.current, 'toast.connected', {
              host: status.activeHost ?? '',
              role
            }),
            'success'
          )
        }
      } catch (err) {
        addToast(
          err instanceof Error
            ? err.message
            : translate(languageRef.current, 'toast.connectFailed'),
          'danger'
        )
      }
    },
    [addToast]
  )

  const cancelConnect = useCallback(async (serverId: string) => {
    await window.api.cancelConnect(serverId)
  }, [])

  const disconnectServer = useCallback(
    async (serverId: string) => {
      await window.api.disconnectServer(serverId)
      addToast(translate(languageRef.current, 'toast.disconnected'), 'info')
    },
    [addToast]
  )

  // Sync item actions
  const saveSyncItem = useCallback(
    async (input: SaveSyncItemInput): Promise<ActionResult<SyncItem>> => {
      const res = await window.api.saveSyncItem(input)
      if (res.ok && res.data) {
        const saved = res.data
        setSyncItems((prev) => {
          const exists = prev.some((i) => i.id === saved.id)
          return exists ? prev.map((i) => (i.id === saved.id ? saved : i)) : [...prev, saved]
        })
        addToast(
          translate(languageRef.current, input.id ? 'toast.syncUpdated' : 'toast.syncAdded'),
          'success'
        )
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.syncSaveFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const deleteSyncItem = useCallback(
    async (itemId: string): Promise<ActionResult> => {
      const res = await window.api.deleteSyncItem(itemId)
      if (res.ok) {
        setSyncItems((prev) => prev.filter((i) => i.id !== itemId))
        setSyncRuntimes((prev) => {
          const copy = { ...prev }
          delete copy[itemId]
          return copy
        })
        addToast(translate(languageRef.current, 'toast.syncDeleted'), 'info')
      } else {
        addToast(res.error || translate(languageRef.current, 'toast.syncDeleteFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const flipSyncDirection = useCallback(
    async (itemId: string): Promise<ActionResult<SyncItem>> => {
      const res = await window.api.flipSyncDirection(itemId)
      if (res.ok && res.data) {
        const updated = res.data
        setSyncItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)))
        const dir =
          updated.direction === 'remote-to-local'
            ? `${translate(languageRef.current, 'sync.remote')} → ${translate(languageRef.current, 'sync.local')}`
            : `${translate(languageRef.current, 'sync.local')} → ${translate(languageRef.current, 'sync.remote')}`
        addToast(translate(languageRef.current, 'toast.directionFlipped', { dir }), 'success')
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.flipFailed'), 'danger', 4500)
      }
      return res
    },
    [addToast]
  )

  const startSingleSync = useCallback(
    async (itemId: string) => {
      const res = await window.api.startSingleSync(itemId)
      if (!res.ok) {
        addToast(
          res.error || translate(languageRef.current, 'toast.singleSyncFailed'),
          'danger',
          4500
        )
      }
      return res
    },
    [addToast]
  )

  const cancelSingleSync = useCallback(
    async (itemId: string) => {
      const res = await window.api.cancelSingleSync(itemId)
      if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.cancelSyncFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const startContinuousSync = useCallback(
    async (itemId: string) => {
      const res = await window.api.startContinuousSync(itemId)
      if (!res.ok) {
        addToast(
          res.error || translate(languageRef.current, 'toast.contSyncFailed'),
          'danger',
          4500
        )
      }
      return res
    },
    [addToast]
  )

  const stopContinuousSync = useCallback(
    async (itemId: string) => {
      const res = await window.api.stopContinuousSync(itemId)
      if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.stopContFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const openLocalFolder = useCallback(
    async (localPath: string) => {
      const res = await window.api.openLocalFolder(localPath)
      if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.openFolderFailed'), 'warning')
      }
    },
    [addToast]
  )

  const clearServerLogs = useCallback(async (serverId?: string) => {
    await window.api.clearLogs(serverId)
    setLogs((prev) => (serverId ? prev.filter((l) => l.serverId !== serverId) : []))
  }, [])

  // Terminal preset & tab actions
  const saveTerminalPreset = useCallback(
    async (input: SaveTerminalPresetInput): Promise<ActionResult<TerminalPreset>> => {
      const res = await window.api.saveTerminalPreset(input)
      if (res.ok && res.data) {
        const saved = res.data
        setTerminalPresets((prev) => {
          const updated = prev.map((p) => {
            if (saved.isDefault && p.serverId === saved.serverId && p.id !== saved.id) {
              return { ...p, isDefault: false }
            }
            return p
          })
          const exists = updated.some((p) => p.id === saved.id)
          return exists
            ? updated.map((p) => (p.id === saved.id ? saved : p))
            : [...updated, saved]
        })
        addToast(
          translate(languageRef.current, input.id ? 'toast.presetUpdated' : 'toast.presetAdded'),
          'success'
        )
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.presetSaveFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const deleteTerminalPreset = useCallback(
    async (presetId: string): Promise<ActionResult> => {
      const res = await window.api.deleteTerminalPreset(presetId)
      if (res.ok) {
        setTerminalPresets((prev) => prev.filter((p) => p.id !== presetId))
        addToast(translate(languageRef.current, 'toast.presetDeleted'), 'info')
      } else {
        addToast(res.error || translate(languageRef.current, 'toast.presetDeleteFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const setDefaultTerminalPreset = useCallback(
    async (serverId: string, presetId: string | null) => {
      const updatedForServer = await window.api.setDefaultTerminalPreset(serverId, presetId)
      setTerminalPresets((prev) => [
        ...prev.filter((p) => p.serverId !== serverId),
        ...updatedForServer
      ])
    },
    []
  )

  const createTerminalTab = useCallback(
    async (input: CreateTerminalTabInput): Promise<ActionResult<TerminalTabInfo>> => {
      const res = await window.api.createTerminalTab(input)
      if (res.ok && res.data) {
        const tab = res.data
        setTerminalTabsByServer((prev) => {
          const list = prev[tab.serverId] ?? []
          if (list.some((t) => t.id === tab.id)) return prev
          return { ...prev, [tab.serverId]: [...list, tab] }
        })
        setActiveTerminalTabId(tab.id)
        // If current filter hides this server, include it so the new tab is immediately visible
        setTerminalFilterIds((prev) =>
          prev.length > 0 && !prev.includes(tab.serverId) && !(tab.sourceKind === 'adb' && prev.includes('adb:')) ? [...prev, tab.serverId] : prev
        )
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.createTabFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const duplicateTerminalTab = useCallback(
    async (tabId: string): Promise<ActionResult<TerminalTabInfo>> => {
      const res = await window.api.duplicateTerminalTab(tabId)
      if (res.ok && res.data) {
        const tab = res.data
        setTerminalTabsByServer((prev) => {
          const list = prev[tab.serverId] ?? []
          if (list.some((t) => t.id === tab.id)) return prev
          return { ...prev, [tab.serverId]: [...list, tab] }
        })
        setActiveTerminalTabId(tab.id)
        setTerminalFilterIds((prev) =>
          prev.length > 0 && !prev.includes(tab.serverId) && !(tab.sourceKind === 'adb' && prev.includes('adb:')) ? [...prev, tab.serverId] : prev
        )
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.duplicateTabFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const renameTerminalTab = useCallback(
    async (tabId: string, title: string) => {
      const trimmed = title.trim()
      if (!trimmed) return
      const res = await window.api.renameTerminalTab(tabId, trimmed)
      if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.renameTabFailed'), 'danger')
      }
    },
    [addToast]
  )

  const reconnectTerminalTab = useCallback(
    async (tabId: string) => {
      const res = await window.api.reconnectTerminalTab(tabId)
      if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.reconnectTabFailed'), 'danger')
      }
    },
    [addToast]
  )

  const closeTerminalTab = useCallback(async (tabId: string) => {
    await window.api.closeTerminalTab(tabId)
  }, [])

  const setActiveTerminalTab = useCallback((tabId: string) => {
    setActiveTerminalTabId(tabId)
  }, [])

  // Quick Commands actions
  const saveQuickCommandGroup = useCallback(
    async (input: SaveQuickCommandGroupInput): Promise<ActionResult<QuickCommandGroup>> => {
      const res = await window.api.saveQuickCommandGroup(input)
      if (res.ok && res.data) {
        const saved = res.data
        setQuickCommandGroups((prev) => {
          const exists = prev.some((g) => g.id === saved.id)
          return exists ? prev.map((g) => (g.id === saved.id ? saved : g)) : [...prev, saved]
        })
        addToast(
          translate(languageRef.current, input.id ? 'toast.groupUpdated' : 'toast.groupAdded'),
          'success'
        )
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.groupSaveFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const deleteQuickCommandGroup = useCallback(
    async (
      groupId: string,
      mode: DeleteQuickCommandGroupMode
    ): Promise<ActionResult<{ groups: QuickCommandGroup[]; items: QuickCommandItem[] }>> => {
      const res = await window.api.deleteQuickCommandGroup(groupId, mode)
      if (res.ok && res.data) {
        setQuickCommandGroups(res.data.groups)
        setQuickCommandItems(res.data.items)
        addToast(
          translate(
            languageRef.current,
            mode === 'move-to-default' ? 'toast.groupDeletedMoved' : 'toast.groupDeletedPurged'
          ),
          'info'
        )
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.groupDeleteFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const toggleQuickCommandGroupCollapse = useCallback(
    async (groupId: string, collapsed: boolean) => {
      setQuickCommandGroups((prev) =>
        prev.map((g) => (g.id === groupId ? { ...g, collapsed } : g))
      )
      try {
        await window.api.toggleQuickCommandGroupCollapse(groupId, collapsed)
      } catch (err) {
        console.error('Failed to persist group collapse:', err)
      }
    },
    []
  )

  const saveQuickCommandItem = useCallback(
    async (input: SaveQuickCommandItemInput): Promise<ActionResult<QuickCommandItem>> => {
      const res = await window.api.saveQuickCommandItem(input)
      if (res.ok && res.data) {
        const saved = res.data
        setQuickCommandItems((prev) => {
          const exists = prev.some((i) => i.id === saved.id)
          return exists ? prev.map((i) => (i.id === saved.id ? saved : i)) : [...prev, saved]
        })
        addToast(
          translate(languageRef.current, input.id ? 'toast.cmdUpdated' : 'toast.cmdAdded'),
          'success'
        )
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.cmdSaveFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const deleteQuickCommandItem = useCallback(
    async (itemId: string): Promise<ActionResult> => {
      const res = await window.api.deleteQuickCommandItem(itemId)
      if (res.ok) {
        setQuickCommandItems((prev) => prev.filter((i) => i.id !== itemId))
        addToast(translate(languageRef.current, 'toast.cmdDeleted'), 'info')
      } else {
        addToast(res.error || translate(languageRef.current, 'toast.cmdDeleteFailed'), 'danger')
      }
      return res
    },
    [addToast]
  )

  const exportQuickCommandsToFile = useCallback(
    async (groupIds: string[]): Promise<ActionResult<QuickCommandExportResult>> => {
      const res = await window.api.exportQuickCommandsToFile(groupIds)
      if (res.ok && res.data) {
        addToast(
          translate(languageRef.current, 'toast.exported', {
            groups: res.data.groupCount,
            commands: res.data.commandCount
          }),
          'success'
        )
      } else if (!res.ok && res.error && !res.error.includes('取消')) {
        addToast(res.error, 'danger', 4500)
      }
      return res
    },
    [addToast]
  )

  const pickQuickCommandsImportFile = useCallback(async (): Promise<
    ActionResult<QuickCommandImportPreview>
  > => {
    const res = await window.api.pickQuickCommandsImportFile()
    if (!res.ok && res.error && !res.error.includes('取消')) {
      addToast(res.error, 'danger', 4500)
    }
    return res
  }, [addToast])

  const importQuickCommandsFromFile = useCallback(
    async (
      options: QuickCommandImportOptions
    ): Promise<
      ActionResult<
        QuickCommandImportResult & { groups: QuickCommandGroup[]; items: QuickCommandItem[] }
      >
    > => {
      const res = await window.api.importQuickCommandsFromFile(options)
      if (res.ok && res.data) {
        setQuickCommandGroups(res.data.groups)
        setQuickCommandItems(res.data.items)
        const { addedGroups, addedCommands, skippedCommands } = res.data
        const skipped =
          skippedCommands > 0
            ? translate(languageRef.current, 'toast.importedSkipped', { count: skippedCommands })
            : ''
        addToast(
          translate(languageRef.current, 'toast.imported', {
            groups: addedGroups,
            commands: addedCommands,
            skipped
          }),
          'success',
          4000
        )
      } else if (!res.ok) {
        addToast(res.error || translate(languageRef.current, 'toast.importFailed'), 'danger', 4500)
      }
      return res
    },
    [addToast]
  )

  const executeQuickCommand = useCallback(
    async (item: QuickCommandItem, mode: 'run' | 'new-tab') => {
      const lines = splitQuickCommandLinesForExecution(item.command)
      if (lines.length === 0) {
        addToast(translate(languageRef.current, 'toast.cmdEmpty'), 'warning')
        return
      }

      const environment = item.envType ?? quickCommandGroups.find((group) => group.id === item.groupId)?.envType ?? 'all'
      const allows = (kind?: TerminalSourceKind) => {
        if (canRunQuickCommandInAdbContext(environment, kind)) return true
        addToast(translate(languageRef.current, 'adb.wrongEnv', { environment: environment.toUpperCase() }), 'warning')
        return false
      }
      if (environment === 'adb' && !allows(activeTerminalTab?.sourceKind)) return

      const writeLinesSequentially = async (
        tab: TerminalTabInfo,
        lineEnding: '\r' | '\n',
        initialDelayMs: number
      ) => {
        if (initialDelayMs > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, initialDelayMs))
        }
        for (let i = 0; i < lines.length; i++) {
          const sent = await window.api.writeTerminal(tab.id, `${lines[i]}${lineEnding}`, tab.sessionId).catch(() => false)
          if (!sent) {
            addToast(translate(languageRef.current, 'adb.commandStopped'), 'warning')
            return
          }
          if (i < lines.length - 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 40))
          }
        }
      }

      if (mode === 'run' && activeTerminalTab) {
        const sourceKind =
          activeTerminalTab.sourceKind ?? resolveTerminalSourceKind(activeTerminalTab.serverId)
        if (!allows(sourceKind)) return
        if (sourceKind === 'ssh') {
          const tabServerConnected =
            serverStatuses[activeTerminalTab.serverId]?.state === 'connected'
          if (!tabServerConnected) {
            addToast(
              translate(languageRef.current, 'terminal.disconnectedBanner', {
                name: activeTerminalTab.title
              }),
              'warning'
            )
            return
          }
        } else if (activeTerminalTab.status !== 'running') {
          addToast(
            translate(languageRef.current, 'terminal.exitedBanner', {
              name: activeTerminalTab.title
            }),
            'warning'
          )
          return
        }
        const lineEnding = getLineEndingForTerminal(sourceKind, activeTerminalTab.serverId)
        await writeLinesSequentially(activeTerminalTab, lineEnding, 0)
        return
      }

      // Resolve target terminal environment:
      // 1. Active tab's target (if built-in or connected SSH)
      // 2. First connected SSH server
      // 3. First visible local shell (or any visible built-in env)
      let targetServerId: string | undefined
      let targetSourceKind: TerminalSourceKind | undefined

      if (activeTerminalTab) {
        const activeKind =
          activeTerminalTab.sourceKind ?? resolveTerminalSourceKind(activeTerminalTab.serverId)
        if (
          activeKind !== 'ssh' ||
          serverStatuses[activeTerminalTab.serverId]?.state === 'connected'
        ) {
          targetServerId = activeTerminalTab.serverId
          targetSourceKind = activeKind
        }
      }

      if (!targetServerId && firstOnlineServerId) {
        targetServerId = firstOnlineServerId
        targetSourceKind = 'ssh'
      }

      if (!targetServerId) {
        const fallbackEnv =
          builtinEnvs.find((e) => e.visibleInTerminal && e.kind === 'local') ??
          builtinEnvs.find((e) => e.visibleInTerminal)
        if (fallbackEnv) {
          targetServerId = fallbackEnv.id
          targetSourceKind = fallbackEnv.kind
        }
      }

      if (!targetServerId || !targetSourceKind) {
        addToast(translate(languageRef.current, 'toast.noTerminalTarget'), 'warning')
        return
      }

      if (!allows(targetSourceKind)) return
      const defaultPreset = terminalPresets.find(
        (p) => p.serverId === targetServerId && p.isDefault
      )
      const inheritedPath =
        mode === 'new-tab' && activeTerminalTab && activeTerminalTab.serverId === targetServerId
          ? activeTerminalTab.currentPath || activeTerminalTab.remotePath || defaultPreset?.remotePath
          : defaultPreset?.remotePath

      const res = await createTerminalTab({
        serverId: targetServerId,
        sourceKind: targetSourceKind,
        presetId: defaultPreset?.id,
        remotePath: inheritedPath,
        title: mode === 'new-tab' ? item.name : defaultPreset?.name
      })
      if (res.ok && res.data) {
        const newTab = res.data
        const newSourceKind = newTab.sourceKind ?? targetSourceKind
        const lineEnding = getLineEndingForTerminal(newSourceKind, newTab.serverId)
        const delayMs = newSourceKind === 'ssh' ? (inheritedPath ? 220 : 80) : 320
        await writeLinesSequentially(newTab, lineEnding, delayMs)
      }
    },
    [
      activeTerminalTab,
      serverStatuses,
      firstOnlineServerId,
      builtinEnvs,
      terminalPresets,
      quickCommandGroups,
      createTerminalTab,
      addToast
    ]
  )

  return {
    loading,
    servers,
    builtinEnvs,
    syncItems,
    terminalPresets,
    quickCommandGroups,
    quickCommandItems,
    theme,
    language,
    selectedServerId,
    activeView,
    quickCmdPanelOpen,
    sidebarVisible,
    sidebarCollapsed,
    logPanelOpen,
    alwaysOnTop,
    defaultTerminalFontSize,
    terminalFontSize,
    serverStatuses,
    syncRuntimes,
    logs,
    terminalTabsByServer,
    allTerminalTabs,
    visibleTerminalTabs,
    activeTerminalTabId,
    activeTerminalTab,
    activeTerminalServerId,
    firstOnlineServerId,
    terminalFilterIds,
    currentQuickCommandGroups,
    currentQuickCommandItems,
    globalStats,
    toasts,

    setActiveView,
    setQuickCmdPanelOpen,
    toggleQuickCmdPanel,
    setSidebarVisible,
    setSidebarCollapsed,
    setLogPanelOpen,
    setTheme,
    setLanguage,
    cycleTheme,
    selectServer,
    toggleAlwaysOnTop,
    toggleFullScreen,
    setDefaultTerminalFontSize,
    adjustTerminalFontSize,
    resetTerminalFontSize,
    setBuiltinEnvVisibility,
    openConfigDir,
    quitApp,
    toggleTerminalFilter,
    clearTerminalFilter,
    addToast,
    dismissToast,

    saveServer,
    refreshServersAfterSshImport,
    deleteServer,
    connectServer,
    cancelConnect,
    disconnectServer,

    saveSyncItem,
    deleteSyncItem,
    flipSyncDirection,
    startSingleSync,
    cancelSingleSync,
    startContinuousSync,
    stopContinuousSync,
    openLocalFolder,
    clearServerLogs,

    saveTerminalPreset,
    deleteTerminalPreset,
    setDefaultTerminalPreset,
    createTerminalTab,
    duplicateTerminalTab,
    renameTerminalTab,
    reconnectTerminalTab,
    closeTerminalTab,
    setActiveTerminalTab,
    subscribeTerminalOutput,
    registerTerminalClear,
    clearTerminalTab,

    saveQuickCommandGroup,
    deleteQuickCommandGroup,
    toggleQuickCommandGroupCollapse,
    saveQuickCommandItem,
    deleteQuickCommandItem,
    exportQuickCommandsToFile,
    pickQuickCommandsImportFile,
    importQuickCommandsFromFile,
    executeQuickCommand
  }
}

export type WorkbenchStore = ReturnType<typeof useWorkbench>
