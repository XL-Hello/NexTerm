import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {
  CheckSquare,
  ChevronDown,
  ClipboardPaste,
  Copy,
  Eraser,
  FolderCog,
  Home,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Settings,
  ShieldAlert,
  Star,
  TerminalSquare,
  X,
  Zap
} from 'lucide-react'
import type {
  AdbStatus,
  BuiltinEnvInfo,
  CreateTerminalTabInput,
  ServerProfile,
  ServerRuntimeStatus,
  TerminalPreset,
  TerminalTabInfo
} from '@shared/types'
import { getServerDisplayName } from '@shared/pathSafety'
import {
  cleanTerminalSelectionForCopy,
  normalizeClipboardForPaste
} from '@shared/quickCommandUtils'
import { useI18n } from '../i18n'

const TERMINAL_BG = '#1B1E24'

function getLocalShortBadge(serverId: string, fallbackName?: string): string {
  switch (serverId) {
    case 'builtin:powershell':
      return 'PS'
    case 'builtin:pwsh':
      return 'PS7'
    case 'builtin:cmd':
      return 'CMD'
    case 'builtin:git-bash':
      return 'Bash'
    default:
      return fallbackName || 'Local'
  }
}

function getWslShortBadge(serverId: string, fallbackName?: string): string {
  if (serverId.startsWith('builtin:wsl:')) {
    const distro = serverId.slice('builtin:wsl:'.length).trim()
    if (distro) return distro
  }
  return fallbackName || 'WSL'
}

type ToastVariant = 'info' | 'success' | 'warning' | 'danger'

interface XtermPaneActions {
  clearSelection: () => void
  selectAll: () => void
  focus: () => void
}

interface XtermPaneProps {
  tab: TerminalTabInfo
  visible: boolean
  dimmed: boolean
  fontSize: number
  onAdjustFontSize: (delta: number) => void
  onResetFontSize: () => void
  subscribeOutput: (tabId: string, onData: (data: string) => void) => () => void
  registerClear: (tabId: string, onClear: () => void) => () => void
  registerPaneActions: (tabId: string, actions: XtermPaneActions) => () => void
  onCanvasContextMenu: (
    tab: TerminalTabInfo,
    clientX: number,
    clientY: number,
    selectedText: string
  ) => void
  onNotify: (message: string, variant?: ToastVariant, durationMs?: number) => void
}

function XtermPane({
  tab,
  visible,
  dimmed,
  fontSize,
  onAdjustFontSize,
  onResetFontSize,
  subscribeOutput,
  registerClear,
  registerPaneActions,
  onCanvasContextMenu,
  onNotify
}: XtermPaneProps): React.JSX.Element {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const fontSizeRef = useRef(fontSize)
  const onAdjustRef = useRef(onAdjustFontSize)
  const onResetRef = useRef(onResetFontSize)
  const onNotifyRef = useRef(onNotify)
  const tRef = useRef(t)

  fontSizeRef.current = fontSize
  onAdjustRef.current = onAdjustFontSize
  onResetRef.current = onResetFontSize
  onNotifyRef.current = onNotify
  tRef.current = t

  // Mount xterm once per tab lifecycle (never unmount on tab/filter/view switch!)
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"Cascadia Code", "Cascadia Mono", "JetBrains Mono", Consolas, monospace',
      fontSize: fontSizeRef.current,
      lineHeight: 1.28,
      scrollback: 5000,
      theme: {
        background: TERMINAL_BG,
        foreground: '#E6EAF0',
        cursor: '#60CDFF',
        cursorAccent: TERMINAL_BG,
        selectionBackground: 'rgba(96, 205, 255, 0.28)',
        black: '#1B1E24',
        red: '#F87171',
        green: '#4ADE80',
        yellow: '#FACC15',
        blue: '#60A5FA',
        magenta: '#C084FC',
        cyan: '#22D3EE',
        white: '#E6EAF0',
        brightBlack: '#64748B',
        brightRed: '#FCA5A5',
        brightGreen: '#86EFAC',
        brightYellow: '#FDE047',
        brightBlue: '#93C5FD',
        brightMagenta: '#D8B4FE',
        brightCyan: '#67E8F9',
        brightWhite: '#F8FAFC'
      }
    })

    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(el)

    termRef.current = term
    fitRef.current = fitAddon

    const safeFitAndResize = () => {
      if (!el.offsetWidth || !el.offsetHeight) return
      try {
        fitAddon.fit()
        void window.api.resizeTerminal(tab.id, term.cols, term.rows)
      } catch {
        // Ignore fit errors when hidden
      }
    }

    // Intercept Ctrl+0, Ctrl+L, Ctrl+Shift+C, Ctrl+Shift+V inside xterm
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === 'keydown' && ev.ctrlKey && !ev.shiftKey && !ev.altKey) {
        if (ev.key === '0') {
          ev.preventDefault()
          onResetRef.current()
          return false
        }
        if (ev.key.toLowerCase() === 'l') {
          ev.preventDefault()
          term.clear()
          return false
        }
      }
      if (ev.type === 'keydown' && ev.ctrlKey && ev.shiftKey && !ev.altKey) {
        if (ev.key.toLowerCase() === 'c') {
          if (term.hasSelection()) {
            ev.preventDefault()
            const cleaned = cleanTerminalSelectionForCopy(term.getSelection())
            void navigator.clipboard
              .writeText(cleaned)
              .then(() => {
                term.clearSelection()
                onNotifyRef.current(tRef.current('terminal.copiedSelection'), 'success')
              })
              .catch(() => {
                onNotifyRef.current(tRef.current('terminal.clipboardEmpty'), 'warning')
              })
            return false
          }
          return true
        }
        if (ev.key.toLowerCase() === 'v') {
          ev.preventDefault()
          void navigator.clipboard
            .readText()
            .then((text) => {
              const normalized = normalizeClipboardForPaste(text)
              if (normalized) {
                void window.api.writeTerminal(tab.id, normalized)
              }
            })
            .catch(() => {
              onNotifyRef.current(tRef.current('terminal.clipboardEmpty'), 'warning')
            })
          return false
        }
      }
      return true
    })

    const inputDisposable = term.onData((data) => {
      void window.api.writeTerminal(tab.id, data)
    })

    const unsubOutput = subscribeOutput(tab.id, (data) => {
      term.write(data)
    })

    const unsubClear = registerClear(tab.id, () => {
      term.clear()
    })

    const unsubPaneActions = registerPaneActions(tab.id, {
      clearSelection: () => term.clearSelection(),
      selectAll: () => term.selectAll(),
      focus: () => term.focus()
    })

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      onAdjustRef.current(e.deltaY < 0 ? 1 : -1)
    }
    el.addEventListener('wheel', onWheel, { passive: false })

    const resizeObserver = new ResizeObserver(() => {
      safeFitAndResize()
    })
    resizeObserver.observe(el)

    requestAnimationFrame(() => {
      safeFitAndResize()
    })

    return () => {
      resizeObserver.disconnect()
      el.removeEventListener('wheel', onWheel)
      unsubOutput()
      unsubClear()
      unsubPaneActions()
      inputDisposable.dispose()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [tab.id, subscribeOutput, registerClear, registerPaneActions])

  // Update font size smoothly
  useEffect(() => {
    const term = termRef.current
    const fitAddon = fitRef.current
    const el = containerRef.current
    if (!term || !fitAddon || !el) return
    term.options.fontSize = fontSize
    if (visible && el.offsetWidth && el.offsetHeight) {
      requestAnimationFrame(() => {
        try {
          fitAddon.fit()
          void window.api.resizeTerminal(tab.id, term.cols, term.rows)
        } catch {
          // ignore
        }
      })
    }
  }, [fontSize, visible, tab.id])

  // Fit and focus when tab becomes visible
  useEffect(() => {
    if (!visible) return
    const term = termRef.current
    const fitAddon = fitRef.current
    const el = containerRef.current
    if (!term || !fitAddon || !el) return
    const raf = requestAnimationFrame(() => {
      if (el.offsetWidth && el.offsetHeight) {
        try {
          fitAddon.fit()
          void window.api.resizeTerminal(tab.id, term.cols, term.rows)
          if (!dimmed) {
            term.focus()
          }
        } catch {
          // ignore
        }
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [visible, dimmed, tab.id])

  return (
    <div
      ref={containerRef}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        const rawSelection = termRef.current?.hasSelection() ? termRef.current.getSelection() : ''
        onCanvasContextMenu(tab, e.clientX, e.clientY, rawSelection)
      }}
      className={`xterm-container h-full w-full transition-opacity ${
        visible ? 'block' : 'hidden'
      } ${dimmed ? 'opacity-60' : 'opacity-100'}`}
      style={{ backgroundColor: TERMINAL_BG }}
    />
  )
}

interface TerminalViewProps {
  adb: AdbStatus
  visible: boolean
  servers: ServerProfile[]
  builtinEnvs: BuiltinEnvInfo[]
  serverStatuses: Record<string, ServerRuntimeStatus>
  allTabs: TerminalTabInfo[]
  visibleTabs: TerminalTabInfo[]
  activeTab?: TerminalTabInfo
  filterIds: string[]
  allPresets: TerminalPreset[]
  fontSize: number
  quickCmdPanelOpen: boolean
  quickCmdCount: number
  onToggleQuickCmdPanel: () => void
  onAdjustFontSize: (delta: number) => void
  onResetFontSize: () => void
  onToggleFilter: (deviceId: string) => void
  onClearFilter: () => void
  onSelectTab: (tabId: string) => void
  onCreateTab: (input: CreateTerminalTabInput) => Promise<unknown>
  onDuplicateTab: (tabId: string) => Promise<unknown>
  onRenameTab: (tabId: string, title: string) => Promise<unknown>
  onReconnectTab: (tabId: string) => Promise<unknown>
  onCloseTab: (tabId: string) => Promise<unknown>
  onClearTab: (tabId: string) => void
  onConnectServer: (serverId: string) => void
  onNavigateDevices: () => void
  onOpenPresetsModal: (targetId?: string) => void
  onSaveSelectionAsQuickCommand: (commandText: string) => void
  onNotify: (message: string, variant?: ToastVariant, durationMs?: number) => void
  subscribeOutput: (tabId: string, onData: (data: string) => void) => () => void
  registerClear: (tabId: string, onClear: () => void) => () => void
}

interface ContextMenuState {
  tab: TerminalTabInfo
  x: number
  y: number
}

interface CanvasContextMenuState {
  tab: TerminalTabInfo
  x: number
  y: number
  selectedText: string
}

export function TerminalView({
  adb,
  visible,
  servers,
  builtinEnvs,
  serverStatuses,
  allTabs,
  visibleTabs,
  activeTab,
  filterIds,
  allPresets,
  fontSize,
  quickCmdPanelOpen,
  quickCmdCount,
  onToggleQuickCmdPanel,
  onAdjustFontSize,
  onResetFontSize,
  onToggleFilter,
  onClearFilter,
  onSelectTab,
  onCreateTab,
  onDuplicateTab,
  onRenameTab,
  onReconnectTab,
  onCloseTab,
  onClearTab,
  onConnectServer,
  onNavigateDevices,
  onOpenPresetsModal,
  onSaveSelectionAsQuickCommand,
  onNotify,
  subscribeOutput,
  registerClear
}: TerminalViewProps): React.JSX.Element {
  const { t } = useI18n()
  const tRef = useRef(t)
  tRef.current = t

  const [fontToast, setFontToast] = useState<string | null>(null)
  const fontToastTimerRef = useRef<number | null>(null)
  const prevFontSizeRef = useRef(fontSize)

  const [renamingTabId, setRenamingTabId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)

  const [newMenuPos, setNewMenuPos] = useState<{ top: number; left: number } | null>(null)
  const [adbMenuSerial, setAdbMenuSerial] = useState<string | null>(null)
  const onlineAdb = adb.executable ? adb.devices.filter(({ state }) => state === 'device') : []
  const newBtnRef = useRef<HTMLButtonElement>(null)

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [canvasContextMenu, setCanvasContextMenu] = useState<CanvasContextMenuState | null>(null)
  const paneActionsRef = useRef<Map<string, XtermPaneActions>>(new Map())

  const registerPaneActions = useCallback((tabId: string, actions: XtermPaneActions) => {
    paneActionsRef.current.set(tabId, actions)
    return () => {
      if (paneActionsRef.current.get(tabId) === actions) {
        paneActionsRef.current.delete(tabId)
      }
    }
  }, [])

  // Show 1-second font toast when fontSize changes
  useEffect(() => {
    if (prevFontSizeRef.current === fontSize) return
    prevFontSizeRef.current = fontSize
    if (!visible) return
    setFontToast(tRef.current('terminal.fontToast', { size: fontSize }))
    if (fontToastTimerRef.current) {
      window.clearTimeout(fontToastTimerRef.current)
    }
    fontToastTimerRef.current = window.setTimeout(() => {
      setFontToast(null)
    }, 1000)
  }, [fontSize, visible])

  const serverMap = useMemo(() => {
    const map = new Map<string, ServerProfile>()
    for (const s of servers) map.set(s.id, s)
    return map
  }, [servers])

  const builtinEnvMap = useMemo(() => {
    const map = new Map<string, BuiltinEnvInfo>()
    for (const e of builtinEnvs) map.set(e.id, e)
    return map
  }, [builtinEnvs])

  const tabCountByServer = useMemo(() => {
    const map = new Map<string, number>()
    for (const t of allTabs) {
      map.set(t.serverId, (map.get(t.serverId) ?? 0) + 1)
    }
    return map
  }, [allTabs])

  const presetsByTarget = useMemo(() => {
    const map = new Map<string, TerminalPreset[]>()
    for (const p of allPresets) {
      const list = map.get(p.serverId)
      if (list) list.push(p)
      else map.set(p.serverId, [p])
    }
    return map
  }, [allPresets])

  const visibleBuiltinEnvs = useMemo(
    () => builtinEnvs.filter((env) => env.visibleInTerminal),
    [builtinEnvs]
  )

  const onlineServers = useMemo(
    () => servers.filter((s) => serverStatuses[s.id]?.state === 'connected'),
    [servers, serverStatuses]
  )

  // Close Portal menus on outside click / Escape
  useEffect(() => {
    if (!newMenuPos && !contextMenu && !canvasContextMenu) return
    const onMouseDown = () => {
      setNewMenuPos(null)
      setContextMenu(null)
      setCanvasContextMenu(null)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNewMenuPos(null)
        setContextMenu(null)
        setCanvasContextMenu(null)
      }
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [newMenuPos, contextMenu, canvasContextMenu])

  // Focus inline rename input
  useEffect(() => {
    if (renamingTabId) {
      requestAnimationFrame(() => {
        renameInputRef.current?.focus()
        renameInputRef.current?.select()
      })
    }
  }, [renamingTabId])

  const handleOpenNewMenu = (e: React.MouseEvent) => {
    e.stopPropagation()
    setContextMenu(null)
    setCanvasContextMenu(null)
    if (newMenuPos) {
      setNewMenuPos(null)
      return
    }
    const rect = newBtnRef.current?.getBoundingClientRect()
    if (!rect) return
    const menuWidth = 288
    const left = Math.min(rect.left, window.innerWidth - menuWidth - 12)
    setAdbMenuSerial(null)
    setNewMenuPos({ top: rect.bottom + 4, left: Math.max(8, left) })
  }

  const startRename = (tab: TerminalTabInfo) => {
    setRenamingTabId(tab.id)
    setRenameValue(tab.title)
  }

  const commitRename = () => {
    if (!renamingTabId) return
    const trimmed = renameValue.trim()
    const targetId = renamingTabId
    setRenamingTabId(null)
    if (trimmed) {
      void onRenameTab(targetId, trimmed)
    }
  }

  const handleTabContextMenu = (e: React.MouseEvent, tab: TerminalTabInfo) => {
    e.preventDefault()
    e.stopPropagation()
    setNewMenuPos(null)
    setCanvasContextMenu(null)
    const menuWidth = 196
    const menuHeight = 250
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 8)
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 8)
    setContextMenu({ tab, x: Math.max(8, x), y: Math.max(8, y) })
  }

  const handleCanvasContextMenu = useCallback(
    (tab: TerminalTabInfo, clientX: number, clientY: number, selectedText: string) => {
      setNewMenuPos(null)
      setContextMenu(null)
      const menuWidth = 216
      const menuHeight = selectedText.length > 0 ? 96 : 168
      const x = Math.min(clientX, window.innerWidth - menuWidth - 8)
      const y = Math.min(clientY, window.innerHeight - menuHeight - 8)
      setCanvasContextMenu({ tab, x: Math.max(8, x), y: Math.max(8, y), selectedText })
    },
    []
  )

  const handleCloseOtherTabs = (keepTabId: string) => {
    for (const t of visibleTabs) {
      if (t.id !== keepTabId) {
        void onCloseTab(t.id)
      }
    }
  }

  const handleCloseRightTabs = (pivotTabId: string) => {
    const idx = visibleTabs.findIndex((t) => t.id === pivotTabId)
    if (idx < 0) return
    for (let i = idx + 1; i < visibleTabs.length; i++) {
      void onCloseTab(visibleTabs[i].id)
    }
  }

  const activeTabServer = activeTab ? serverMap.get(activeTab.serverId) : undefined
  const activeTabBuiltin = activeTab ? builtinEnvMap.get(activeTab.serverId) : undefined
  const activeTabServerState = activeTab
    ? serverStatuses[activeTab.serverId]?.state ?? 'disconnected'
    : undefined
  const isActiveTabDisconnected = Boolean(
    activeTab && activeTab.sourceKind === 'ssh' && activeTabServerState !== 'connected'
  )
  const isActiveTabBuiltinExited = Boolean(
    activeTab && activeTab.sourceKind !== 'ssh' && activeTab.status === 'exited'
  )
  const hasAnyAvailableTarget = visibleBuiltinEnvs.length > 0 || onlineServers.length > 0 || onlineAdb.length > 0

  return (
    <div
      className={`h-full flex flex-col min-h-0 bg-surface-base ${
        visible ? 'flex' : 'hidden'
      }`}
    >
      {/* D1 Fluent rounded terminal container */}
      <div className="flex-1 min-h-0 m-3 flex flex-col rounded-lg border border-stroke-default overflow-hidden shadow-fluent-card">
        {/* Layer 1: 36px Toolbar & Multi-Select Device Filter Bar (FR-07 Plan A) */}
        <div className="h-[36px] shrink-0 flex items-center gap-1.5 px-2 bg-surface-base border-b border-stroke-default select-none">
          {/* Left: Quick Commands Slide-out Toggle */}
          <button
            type="button"
            onClick={onToggleQuickCmdPanel}
            title={
              quickCmdPanelOpen ? t('terminal.closeQuickCmdTitle') : t('terminal.openQuickCmdTitle')
            }
            className={`h-[26px] px-2 rounded-md text-[12px] font-medium shrink-0 inline-flex items-center gap-1.5 transition-colors border ${
              quickCmdPanelOpen
                ? 'bg-accent-soft text-accent border-accent/40'
                : 'bg-surface-card text-fg-secondary border-stroke-strong hover:text-fg-primary hover:bg-surface-subtle'
            }`}
          >
            <Zap className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
            <span>{t('terminal.quickCommands')}</span>
            {quickCmdCount > 0 && (
              <span className="font-mono-num text-[10.5px] px-1 rounded bg-surface-subtle text-fg-secondary">
                {quickCmdCount}
              </span>
            )}
          </button>

          <div className="w-px h-4 bg-stroke-default mx-0.5 shrink-0" />

          {/* Middle: Horizontally scrollable multi-select filter pills */}
          <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto no-scrollbar py-1">
            <button
              type="button"
              onClick={onClearFilter}
              className={`h-[24px] px-2.5 rounded-md text-[11.5px] font-medium shrink-0 inline-flex items-center gap-1.5 transition-colors border ${
                filterIds.length === 0
                  ? 'bg-accent-soft text-accent border-accent/40'
                  : 'bg-surface-card text-fg-secondary border-stroke-default hover:text-fg-primary hover:bg-surface-subtle'
              }`}
            >
              <span>{t('common.all')}</span>
              <span className="font-mono-num text-[10.5px] opacity-80">{allTabs.length}</span>
            </button>

          {(adb.executable || allTabs.some((tab) => tab.sourceKind === 'adb')) && (
            <button type="button" onClick={() => onToggleFilter('adb:')}
              aria-pressed={filterIds.includes('adb:')}
              className={`h-[24px] px-2 rounded-md border shrink-0 text-[11.5px] ${filterIds.includes('adb:') ? 'bg-accent-soft text-accent border-accent/40' : 'bg-surface-card border-stroke-default'}`}>
              ADB {allTabs.filter((tab) => tab.sourceKind === 'adb').length}
            </button>
          )}
          {visibleBuiltinEnvs.map((env) => {
            const isSelected = filterIds.includes(env.id)
            const count = tabCountByServer.get(env.id) ?? 0
            const dotClass =
              env.kind === 'local' ? 'bg-status-success-fg' : 'bg-status-warning-fg'

            return (
              <button
                key={env.id}
                type="button"
                onClick={() => onToggleFilter(env.id)}
                title={t('terminal.filterTooltip', { name: env.name })}
                className={`h-[24px] px-2 rounded-md text-[11.5px] font-medium shrink-0 inline-flex items-center gap-1.5 transition-colors border ${
                  isSelected
                    ? 'bg-accent-soft text-accent border-accent/40'
                    : 'bg-surface-card text-fg-secondary border-stroke-default hover:text-fg-primary hover:bg-surface-subtle'
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass}`} />
                <span className="truncate max-w-[120px]">{env.name}</span>
                {count > 0 && (
                  <span className="font-mono-num text-[10.5px] px-1 rounded bg-surface-subtle text-fg-secondary">
                    {count}
                  </span>
                )}
              </button>
            )
          })}

          {visibleBuiltinEnvs.length > 0 && servers.length > 0 && (
            <div className="w-px h-4 bg-stroke-default mx-0.5 shrink-0" />
          )}

          {servers.map((srv) => {
            const st = serverStatuses[srv.id]?.state ?? 'disconnected'
            const isSelected = filterIds.includes(srv.id)
            const count = tabCountByServer.get(srv.id) ?? 0
            const dotClass =
              st === 'connected'
                ? 'bg-status-success-fg'
                : st === 'connecting'
                  ? 'bg-status-warning-fg animate-fluent-pulse'
                  : st === 'interrupted'
                    ? 'bg-status-danger-fg'
                    : 'bg-fg-muted'

            return (
              <button
                key={srv.id}
                type="button"
                onClick={() => onToggleFilter(srv.id)}
                title={t('terminal.filterTooltip', { name: getServerDisplayName(srv) })}
                className={`h-[24px] px-2 rounded-md text-[11.5px] font-medium shrink-0 inline-flex items-center gap-1.5 transition-colors border ${
                  isSelected
                    ? 'bg-accent-soft text-accent border-accent/40'
                    : 'bg-surface-card text-fg-secondary border-stroke-default hover:text-fg-primary hover:bg-surface-subtle'
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass}`} />
                <span className="truncate max-w-[120px]">{getServerDisplayName(srv)}</span>
                {count > 0 && (
                  <span className="font-mono-num text-[10.5px] px-1 rounded bg-surface-subtle text-fg-secondary">
                    {count}
                  </span>
                )}
              </button>
            )
          })}
          </div>

          {/* Right: Path Presets button (moved up from Row 2 per FR-07) */}
          <button
            type="button"
            onClick={() => onOpenPresetsModal(activeTab?.serverId)}
            className="shrink-0 h-[26px] px-2 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-subtle text-[12px] text-fg-secondary hover:text-fg-primary inline-flex items-center gap-1 transition-colors"
            title={t('terminal.pathConfigTitle')}
          >
            <FolderCog className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span className="hidden sm:inline">{t('terminal.pathConfig')}</span>
          </button>
        </div>

        {/* Layer 2: 36px High-Capacity Cross-Device Unified Tab Bar */}
        <div className="h-[36px] shrink-0 flex items-center gap-1.5 px-2 bg-surface-sidebar border-b border-stroke-default">
          {/* Horizontally scrollable tabs */}
          <div className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto no-scrollbar py-1">
            {visibleTabs.map((tab) => {
              const isActive = tab.id === activeTab?.id
              const isRenaming = renamingTabId === tab.id
              const srv = serverMap.get(tab.serverId)
              const builtinEnv = builtinEnvMap.get(tab.serverId)
              const srvState = serverStatuses[tab.serverId]?.state ?? 'disconnected'

              const badgeLabel =
                tab.sourceKind === 'adb' ? `ADB · ${tab.serverId.slice(4)}` : tab.sourceKind === 'local'
                  ? getLocalShortBadge(tab.serverId, builtinEnv?.name)
                  : tab.sourceKind === 'wsl'
                    ? getWslShortBadge(tab.serverId, builtinEnv?.name)
                    : srv
                      ? getServerDisplayName(srv)
                      : tab.serverId

              const sourceDisplayName =
                tab.sourceKind === 'ssh'
                  ? srv
                    ? getServerDisplayName(srv)
                    : tab.serverId
                  : builtinEnv?.name ?? badgeLabel

              const badgeClass =
                tab.sourceKind === 'local'
                  ? 'bg-status-success-bg text-status-success-fg border-status-success-border'
                  : tab.sourceKind === 'wsl'
                    ? 'bg-status-warning-bg text-status-warning-fg border-status-warning-border'
                    : 'bg-accent-soft text-accent border-stroke-default'

              const dotClass =
                tab.sourceKind === 'ssh'
                  ? srvState !== 'connected'
                    ? 'bg-status-danger-fg'
                    : tab.status === 'running'
                      ? 'bg-status-success-fg'
                      : tab.status === 'interrupted'
                        ? 'bg-status-danger-fg'
                        : 'bg-fg-muted'
                  : tab.status === 'running'
                    ? 'bg-status-success-fg'
                    : tab.status === 'interrupted'
                      ? 'bg-status-danger-fg'
                      : 'bg-fg-muted'

              const pathForTitle = tab.currentPath || tab.remotePath

              return (
                <div
                  key={tab.id}
                  onClick={() => onSelectTab(tab.id)}
                  onDoubleClick={() => startRename(tab)}
                  onContextMenu={(e) => handleTabContextMenu(e, tab)}
                  title={`${sourceDisplayName} · ${tab.title}${pathForTitle ? ` (${pathForTitle})` : ''}`}
                  className={`group h-[26px] max-w-[230px] min-w-[110px] shrink-0 flex items-center gap-1.5 px-2 rounded-md cursor-pointer transition-colors ${
                    isActive
                      ? 'bg-surface-card text-fg-primary font-medium border border-stroke-default shadow-fluent-card'
                      : 'text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary border border-transparent'
                  }`}
                >
                  {/* Source Micro-Badge */}
                  <span
                    className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded border text-[10px] font-medium shrink-0 max-w-[78px] ${badgeClass}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass}`} />
                    <span className="truncate">{badgeLabel}</span>
                  </span>

                  {isRenaming ? (
                    <input
                      ref={renameInputRef}
                      type="text"
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          commitRename()
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          setRenamingTabId(null)
                        }
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="w-full min-w-[54px] h-5 px-1 rounded bg-surface-base border border-accent text-[12px] text-fg-primary"
                    />
                  ) : (
                    <span className="flex-1 text-[12px] truncate">{tab.title}</span>
                  )}

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      void onCloseTab(tab.id)
                    }}
                    className="inline-flex h-4 w-4 items-center justify-center rounded text-fg-muted hover:bg-surface-subtle hover:text-fg-primary opacity-70 group-hover:opacity-100 shrink-0"
                    title={t('terminal.closeTabTitle')}
                  >
                    <X className="h-3 w-3" strokeWidth={1.75} />
                  </button>
                </div>
              )
            })}
          </div>

          {/* Single "+ ▾" New Terminal Menu Button (OUTSIDE overflow-x-auto!) */}
          <button
            ref={newBtnRef}
              id="nexterm-new-terminal"
            type="button"
            onClick={handleOpenNewMenu}
            title={t('terminal.newTabTitle')}
            className="shrink-0 h-[26px] px-2 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-subtle text-fg-primary inline-flex items-center gap-1 text-[12px] font-medium transition-colors"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
            <ChevronDown className="h-3 w-3 text-fg-secondary" strokeWidth={1.75} />
          </button>
        </div>

        {/* Layer 3: Terminal Canvas (#1B1E24 charcoal) */}
        <div
          className="relative flex-1 min-h-0 flex flex-col overflow-hidden"
          style={{ backgroundColor: TERMINAL_BG }}
        >
          {/* Per-tab Disconnect Notice Strip (ONLY for the active tab's own server) */}
          {isActiveTabDisconnected && activeTab && (
            <div className="shrink-0 z-10 px-3.5 py-2 border-b border-status-warning-border bg-status-warning-bg text-status-warning-fg text-[12px] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                <span className="truncate">
                  {t('terminal.disconnectedBanner', {
                    name: activeTabServer
                      ? getServerDisplayName(activeTabServer)
                      : activeTab.serverId
                  })}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onConnectServer(activeTab.serverId)}
                className="shrink-0 h-6.5 px-2.5 rounded bg-accent hover:bg-accent-hover text-accent-fg text-[11.5px] font-medium inline-flex items-center gap-1 transition-colors"
              >
                <Plug className="h-3 w-3" strokeWidth={2} />
                {t('terminal.reconnectDevice')}
              </button>
            </div>
          )}

          {/* Per-tab Built-in Exited Banner */}
          {activeTab?.sourceKind === 'adb' && activeTab.status === 'interrupted' && (
            <div className="flex items-center justify-between gap-3 px-3 py-2 bg-status-warning-bg text-status-warning-fg text-[12px]">
              <span>{t('adb.interrupted', { name: activeTab.serverId.slice(4) })}</span>
              <button type="button" className="underline disabled:opacity-50"
                disabled={!onlineAdb.some(({ serial }) => serial === activeTab.serverId.slice(4))}
                onClick={() => void onReconnectTab(activeTab.id)}>{t('terminal.ctxReconnect')}</button>
            </div>
          )}
          {isActiveTabBuiltinExited && activeTab && (
            <div className="shrink-0 z-10 px-3.5 py-1.5 border-b border-stroke-default bg-surface-card text-fg-secondary text-[12px] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <span className="h-2 w-2 rounded-full bg-fg-muted shrink-0" />
                <span className="truncate">
                  {t('terminal.exitedBanner', {
                    name: activeTabBuiltin?.name ?? activeTab.title
                  })}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void onReconnectTab(activeTab.id)}
                className="shrink-0 h-6.5 px-2.5 rounded bg-accent hover:bg-accent-hover text-accent-fg text-[11.5px] font-medium inline-flex items-center gap-1 transition-colors"
              >
                <RefreshCw className="h-3 w-3" strokeWidth={2} />
                {t('terminal.restartTerminal')}
              </button>
            </div>
          )}

          <div className="relative flex-1 min-h-0 overflow-hidden">
            {visibleTabs.length === 0 && (
              <div className="absolute inset-0 flex flex-col items-center justify-center text-fg-muted gap-2.5 p-6 text-center">
                <TerminalSquare className="h-8 w-8 opacity-60" strokeWidth={1.5} />
                <p className="text-[13px]">
                  {allTabs.length > 0
                    ? t('terminal.emptyTitle')
                    : hasAnyAvailableTarget
                      ? t('terminal.emptyHint')
                      : t('terminal.emptyNoTargets')}
                </p>
                <div className="flex items-center gap-2 mt-1">
                  {allTabs.length > 0 && filterIds.length > 0 ? (
                    <button
                      type="button"
                      onClick={onClearFilter}
                      className="h-8 px-3.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-fg-primary text-[12.5px] font-medium transition-colors"
                    >
                      {t('common.all')} ({allTabs.length})
                    </button>
                  ) : hasAnyAvailableTarget ? (
                    <button
                      type="button"
                      onClick={handleOpenNewMenu}
                      className="h-8 px-3.5 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[12.5px] font-medium inline-flex items-center gap-1.5 transition-colors"
                    >
                      <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                      {t('shortcuts.newTerminal')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onNavigateDevices}
                      className="h-8 px-3.5 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[12.5px] font-medium inline-flex items-center gap-1.5 transition-colors"
                    >
                      <Server className="h-3.5 w-3.5" strokeWidth={1.75} />
                      {t('sync.goDevices')}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Render ALL tabs across ALL servers to preserve scrollback & PTY state */}
            {allTabs.map((tab) => {
              const isTabVisible = visible && tab.id === activeTab?.id
              const isTabDimmed =
                tab.sourceKind === 'ssh'
                  ? (serverStatuses[tab.serverId]?.state ?? 'disconnected') !== 'connected'
                  : tab.status !== 'running'
              return (
                <XtermPane
                  key={tab.id}
                  tab={tab}
                  visible={isTabVisible}
                  dimmed={isTabDimmed}
                  fontSize={fontSize}
                  onAdjustFontSize={onAdjustFontSize}
                  onResetFontSize={onResetFontSize}
                  subscribeOutput={subscribeOutput}
                  registerClear={registerClear}
                  registerPaneActions={registerPaneActions}
                  onCanvasContextMenu={handleCanvasContextMenu}
                  onNotify={onNotify}
                />
              )
            })}

            {/* 1-second Font Size Toast */}
            {fontToast && (
              <div className="pointer-events-none absolute right-3 bottom-3 px-2.5 py-1 rounded-md border border-stroke-strong bg-surface-card/95 text-[12px] font-mono-num text-fg-primary shadow-fluent-dialog">
                {fontToast}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Unified "+ ▾" New Terminal Portal Menu */}
      {newMenuPos &&
        createPortal(
          <div
            onMouseDown={(e) => e.stopPropagation()}
            style={{ top: newMenuPos.top, left: newMenuPos.left }}
            className="fixed z-50 w-[288px] max-h-[440px] flex flex-col rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden"
          >
            <div className="flex-1 overflow-y-auto py-1">
              {adbMenuSerial ? (
                <div className="pb-1">
                  <button type="button" onClick={() => setAdbMenuSerial(null)}
                    className="w-full px-3 py-1 text-left text-accent text-[12px]">← ADB</button>
                  <div className="px-3 py-1 text-[11px] font-semibold text-fg-muted">
                    {t('adb.selectPath', { name: adbMenuSerial })}
                  </div>
                  {[...(presetsByTarget.get(`adb:${adbMenuSerial}`) ?? []), null].map((preset) => (
                    <button key={preset?.id ?? 'default'} type="button"
                      className="w-full px-3 py-1.5 text-left text-[12px] hover:bg-surface-subtle"
                      onClick={() => {
                        setNewMenuPos(null)
                        void onCreateTab({
                          serverId: `adb:${adbMenuSerial}`, sourceKind: 'adb',
                          presetId: preset?.id, title: adbMenuSerial
                        })
                      }}>
                      {preset?.name ?? t('terminal.newMenuDefaultDir')}{preset?.isDefault ? ' ★' : ''}
                    </button>
                  ))}
                </div>
              ) : <>
              {onlineAdb.length > 0 && (
                <div className="pb-1">
                  <div className="px-3 py-1 text-[11px] font-semibold text-fg-muted">ADB</div>
                  {onlineAdb.map(({ serial }) => (
                    <button key={serial} type="button" onClick={() => setAdbMenuSerial(serial)}
                      className="w-full px-3 py-1.5 text-left text-[12px] hover:bg-surface-subtle flex justify-between">
                      <span>{serial}</span><span aria-hidden="true">›</span>
                    </button>
                  ))}
                </div>
              )}
              {/* Group 1: Built-in Environments (visibleInTerminal === true) */}
              {visibleBuiltinEnvs.length > 0 && (
                <div className="pb-1">
                  <div className="px-3 py-1 text-[11px] font-semibold text-fg-muted tracking-wide">
                    {t('terminal.newMenuBuiltin')}
                  </div>
                  {visibleBuiltinEnvs.map((env) => {
                    const envPresets = presetsByTarget.get(env.id) ?? []
                    const sortedPresets = [...envPresets].sort(
                      (a, b) => Number(b.isDefault) - Number(a.isDefault)
                    )
                    const dotClass =
                      env.kind === 'local' ? 'bg-status-success-fg' : 'bg-status-warning-fg'

                    return (
                      <div key={env.id} className="pb-1">
                        <div className="px-3 pt-1.5 pb-0.5 flex items-center gap-1.5 text-[11.5px] font-semibold text-fg-primary">
                          <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass}`} />
                          <span className="truncate">{env.name}</span>
                        </div>

                        {sortedPresets.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => {
                              setNewMenuPos(null)
                              void onCreateTab({
                                serverId: env.id,
                                sourceKind: env.kind,
                                presetId: preset.id,
                                title: preset.name,
                                remotePath: preset.remotePath
                              })
                            }}
                            className="w-full pl-6 pr-3 py-1.5 text-left hover:bg-surface-subtle transition-colors flex flex-col gap-0.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[12.5px] font-medium text-fg-primary truncate">
                                {preset.name}
                              </span>
                              {preset.isDefault && (
                                <span className="inline-flex items-center gap-0.5 text-[10.5px] text-status-warning-fg shrink-0">
                                  <Star
                                    className="h-2.5 w-2.5"
                                    fill="currentColor"
                                    strokeWidth={1.75}
                                  />
                                  {t('common.default')}
                                </span>
                              )}
                            </div>
                            <span className="font-mono-num text-[11px] text-fg-secondary truncate">
                              {preset.remotePath}
                            </span>
                          </button>
                        ))}

                        <button
                          type="button"
                          onClick={() => {
                            setNewMenuPos(null)
                            void onCreateTab({
                              serverId: env.id,
                              sourceKind: env.kind,
                              title: env.name,
                              remotePath: env.kind === 'wsl' ? '~' : undefined
                            })
                          }}
                          className="w-full pl-6 pr-3 py-1.5 text-left text-[12px] text-fg-primary hover:bg-surface-subtle transition-colors flex items-center gap-2"
                        >
                          <Home className="h-3.5 w-3.5 text-fg-secondary shrink-0" strokeWidth={1.75} />
                          <span>
                            {env.kind === 'wsl'
                              ? t('terminal.newMenuHomeDir')
                              : t('terminal.newMenuDefaultDir')}
                          </span>
                        </button>
                      </div>
                    )
                  })}
                  <div className="my-1 border-t border-stroke-default" />
                </div>
              )}

              {/* Group 2: Online SSH Devices */}
              <div>
                <div className="px-3 py-1 text-[11px] font-semibold text-fg-muted tracking-wide">
                  {t('terminal.newMenuSsh')} ({onlineServers.length})
                </div>

                {onlineServers.length === 0 ? (
                  <div className="px-3 py-2.5 text-[12px] text-fg-secondary space-y-1.5">
                    <p className="text-fg-muted">{t('terminal.newMenuNoSsh')}</p>
                    <button
                      type="button"
                      onClick={() => {
                        setNewMenuPos(null)
                        onNavigateDevices()
                      }}
                      className="text-accent hover:underline font-medium inline-flex items-center gap-1"
                    >
                      {t('terminal.newMenuGoDevices')}
                    </button>
                  </div>
                ) : (
                  onlineServers.map((srv) => {
                    const srvPresets = presetsByTarget.get(srv.id) ?? []
                    const sortedPresets = [...srvPresets].sort(
                      (a, b) => Number(b.isDefault) - Number(a.isDefault)
                    )
                    return (
                      <div key={srv.id} className="pb-1">
                        <div className="px-3 pt-1.5 pb-0.5 flex items-center gap-1.5 text-[11.5px] font-semibold text-fg-primary">
                          <span className="h-1.5 w-1.5 rounded-full bg-status-success-fg shrink-0" />
                          <span className="truncate">{getServerDisplayName(srv)}</span>
                        </div>

                        {sortedPresets.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => {
                              setNewMenuPos(null)
                              void onCreateTab({
                                serverId: srv.id,
                                sourceKind: 'ssh',
                                presetId: preset.id,
                                title: preset.name,
                                remotePath: preset.remotePath
                              })
                            }}
                            className="w-full pl-6 pr-3 py-1.5 text-left hover:bg-surface-subtle transition-colors flex flex-col gap-0.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[12.5px] font-medium text-fg-primary truncate">
                                {preset.name}
                              </span>
                              {preset.isDefault && (
                                <span className="inline-flex items-center gap-0.5 text-[10.5px] text-status-warning-fg shrink-0">
                                  <Star className="h-2.5 w-2.5" fill="currentColor" strokeWidth={1.75} />
                                  {t('common.default')}
                                </span>
                              )}
                            </div>
                            <span className="font-mono-num text-[11px] text-fg-secondary truncate">
                              {preset.remotePath}
                            </span>
                          </button>
                        ))}

                        <button
                          type="button"
                          onClick={() => {
                            setNewMenuPos(null)
                            void onCreateTab({
                              serverId: srv.id,
                              sourceKind: 'ssh',
                              title: '~',
                              remotePath: '~'
                            })
                          }}
                          className="w-full pl-6 pr-3 py-1.5 text-left text-[12px] text-fg-primary hover:bg-surface-subtle transition-colors flex items-center gap-2"
                        >
                          <Home className="h-3.5 w-3.5 text-fg-secondary shrink-0" strokeWidth={1.75} />
                          <span>{t('terminal.newMenuHomeDir')}</span>
                        </button>
                      </div>
                    )
                  })
                )}
              </div>
              </>}
            </div>

            {/* Footer: Serial placeholder + Manage Presets */}
            <div className="border-t border-stroke-default bg-surface-base py-1 shrink-0">
              <div className="px-3 py-1 text-[11.5px] text-fg-muted opacity-70 cursor-not-allowed flex items-center justify-between">
                <span>{t('terminal.newMenuSerial')}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setNewMenuPos(null)
                  onOpenPresetsModal(activeTab?.serverId)
                }}
                className="w-full px-3 py-1.5 text-left text-[12.5px] text-accent hover:bg-surface-subtle transition-colors flex items-center gap-2 font-medium"
              >
                <Settings className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>{t('terminal.newMenuManagePresets')}</span>
              </button>
            </div>
          </div>,
          document.body
        )}

      {/* Right-Click Tab Context Menu (Portal) */}
      {contextMenu &&
        createPortal(
          <div
            onMouseDown={(e) => e.stopPropagation()}
            style={{ top: contextMenu.y, left: contextMenu.x }}
            className="fixed z-50 w-[196px] rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog py-1 text-[12.5px]"
          >
            <button
              type="button"
              onClick={() => {
                const tab = contextMenu.tab
                setContextMenu(null)
                startRename(tab)
              }}
              className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center gap-2"
            >
              <Pencil className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
              {t('terminal.ctxRename')}
            </button>
            <button
              type="button"
              onClick={() => {
                const tab = contextMenu.tab
                setContextMenu(null)
                void onDuplicateTab(tab.id)
              }}
              className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center gap-2"
            >
              <Copy className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
              {t('terminal.ctxDuplicate')}
            </button>
            <button
              type="button"
              onClick={() => {
                const tab = contextMenu.tab
                setContextMenu(null)
                onClearTab(tab.id)
              }}
              className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center gap-2"
            >
              <Eraser className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
              {t('terminal.ctxClear')}
            </button>
            <button
              type="button"
              onClick={() => {
                const tab = contextMenu.tab
                setContextMenu(null)
                void onReconnectTab(tab.id)
              }}
              className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center gap-2"
            >
              <RefreshCw className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
              {t('terminal.ctxReconnect')}
            </button>

            <div className="my-1 border-t border-stroke-default" />

            <button
              type="button"
              onClick={() => {
                const tab = contextMenu.tab
                setContextMenu(null)
                void onCloseTab(tab.id)
              }}
              className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-status-danger-bg hover:text-status-danger-fg flex items-center gap-2"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.75} />
              {t('terminal.ctxClose')}
            </button>
            <button
              type="button"
              disabled={visibleTabs.length <= 1}
              onClick={() => {
                const tab = contextMenu.tab
                setContextMenu(null)
                handleCloseOtherTabs(tab.id)
              }}
              className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle disabled:opacity-40 disabled:pointer-events-none pl-8"
            >
              {t('terminal.ctxCloseOthers')}
            </button>
            <button
              type="button"
              disabled={
                visibleTabs.findIndex((t) => t.id === contextMenu.tab.id) ===
                visibleTabs.length - 1
              }
              onClick={() => {
                const tab = contextMenu.tab
                setContextMenu(null)
                handleCloseRightTabs(tab.id)
              }}
              className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle disabled:opacity-40 disabled:pointer-events-none pl-8"
            >
              {t('terminal.ctxCloseRight')}
            </button>
          </div>,
          document.body
        )}

      {/* Right-Click Terminal Canvas Context Menu (Portal) */}
      {canvasContextMenu &&
        createPortal(
          <div
            onMouseDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
            style={{ top: canvasContextMenu.y, left: canvasContextMenu.x }}
            className="fixed z-50 w-[216px] rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog py-1 text-[12.5px]"
          >
            {canvasContextMenu.selectedText.length > 0 ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    const { tab, selectedText } = canvasContextMenu
                    setCanvasContextMenu(null)
                    const cleaned = cleanTerminalSelectionForCopy(selectedText)
                    void navigator.clipboard
                      .writeText(cleaned)
                      .then(() => {
                        paneActionsRef.current.get(tab.id)?.clearSelection()
                        onNotify(t('terminal.copiedSelection'), 'success')
                        paneActionsRef.current.get(tab.id)?.focus()
                      })
                      .catch(() => {
                        onNotify(t('terminal.clipboardEmpty'), 'warning')
                        paneActionsRef.current.get(tab.id)?.focus()
                      })
                  }}
                  className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center justify-between gap-2 transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <Copy className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                    <span>{t('terminal.canvasCopy')}</span>
                  </span>
                  <span className="text-[11px] font-mono-num text-fg-muted">Ctrl+Shift+C</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const { tab, selectedText } = canvasContextMenu
                    setCanvasContextMenu(null)
                    const cleaned = cleanTerminalSelectionForCopy(selectedText)
                    paneActionsRef.current.get(tab.id)?.clearSelection()
                    onSaveSelectionAsQuickCommand(cleaned)
                  }}
                  className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center gap-2 transition-colors"
                >
                  <Zap className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                  <span>{t('terminal.canvasSaveQuickCmd')}</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    const { tab } = canvasContextMenu
                    setCanvasContextMenu(null)
                    void navigator.clipboard
                      .readText()
                      .then((text) => {
                        const normalized = normalizeClipboardForPaste(text)
                        if (normalized) {
                          void window.api.writeTerminal(tab.id, normalized)
                        } else {
                          onNotify(t('terminal.clipboardEmpty'), 'warning')
                        }
                        paneActionsRef.current.get(tab.id)?.focus()
                      })
                      .catch(() => {
                        onNotify(t('terminal.clipboardEmpty'), 'warning')
                        paneActionsRef.current.get(tab.id)?.focus()
                      })
                  }}
                  className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center justify-between gap-2 transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <ClipboardPaste className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                    <span>{t('terminal.canvasPaste')}</span>
                  </span>
                  <span className="text-[11px] font-mono-num text-fg-muted">Ctrl+Shift+V</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const { tab } = canvasContextMenu
                    setCanvasContextMenu(null)
                    paneActionsRef.current.get(tab.id)?.selectAll()
                  }}
                  className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center gap-2 transition-colors"
                >
                  <CheckSquare className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                  <span>{t('terminal.canvasSelectAll')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const { tab } = canvasContextMenu
                    setCanvasContextMenu(null)
                    onClearTab(tab.id)
                    paneActionsRef.current.get(tab.id)?.focus()
                  }}
                  className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center gap-2 transition-colors"
                >
                  <Eraser className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                  <span>{t('terminal.ctxClear')}</span>
                </button>
                <div className="my-1 border-t border-stroke-default" />
                <button
                  type="button"
                  onClick={() => {
                    const { tab } = canvasContextMenu
                    setCanvasContextMenu(null)
                    void onReconnectTab(tab.id)
                  }}
                  className="w-full px-3 py-1.5 text-left text-fg-primary hover:bg-surface-subtle flex items-center gap-2 transition-colors"
                >
                  <RefreshCw className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                  <span>{t('terminal.ctxReconnect')}</span>
                </button>
              </>
            )}
          </div>,
          document.body
        )}
    </div>
  )
}
