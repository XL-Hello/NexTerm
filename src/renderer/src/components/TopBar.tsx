import { useEffect, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  Check,
  Copy,
  FolderSync,
  History,
  Info,
  Keyboard,
  LogOut,
  Minus,
  PanelBottom,
  PanelLeft,
  PanelLeftClose,
  Pin,
  RefreshCw,
  RotateCcw,
  Settings,
  Square,
  Terminal,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import type { ActiveView } from '../hooks/useWorkbench'
import { useI18n } from '../i18n'

type MenuKey = 'app' | 'view' | 'help'

interface TopBarProps {
  globalStats: {
    totalServers: number
    onlineCount: number
    interruptedCount: number
    activeTasks: number
    totalTerminalTabs: number
    totalSyncItems: number
  }
  sidebarVisible: boolean
  sidebarCollapsed: boolean
  logPanelOpen: boolean
  alwaysOnTop: boolean
  terminalFontSize: number
  onNavigateView: (view: ActiveView) => void
  onToggleSidebarVisible: () => void
  onToggleSidebarCollapsed: () => void
  onToggleLogPanel: () => void
  onAdjustFontSize: (delta: number) => void
  onResetFontSize: () => void
  onToggleAlwaysOnTop: () => void
  onOpenAbout: () => void
  onCheckUpdate: () => void
  onOpenSettings: () => void
  onOpenShortcuts: () => void
  onOpenChangelog: () => void
  onQuitApp: () => void
}

function MenuItem({
  icon,
  label,
  shortcut,
  checked,
  danger,
  onClick
}: {
  icon?: React.ReactNode
  label: string
  shortcut?: string
  checked?: boolean
  danger?: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full px-3 py-1.5 text-left text-[12.5px] flex items-center justify-between gap-4 transition-colors ${
        danger
          ? 'text-fg-primary hover:bg-status-danger-bg hover:text-status-danger-fg'
          : 'text-fg-primary hover:bg-surface-subtle'
      }`}
    >
      <span className="inline-flex items-center gap-2 min-w-0">
        <span className="inline-flex h-4 w-4 items-center justify-center shrink-0 text-fg-secondary">
          {checked !== undefined ? (
            checked ? (
              <Check className="h-3.5 w-3.5 text-accent" strokeWidth={2.25} />
            ) : (
              icon ?? null
            )
          ) : (
            icon ?? null
          )}
        </span>
        <span className="truncate">{label}</span>
      </span>
      {shortcut && (
        <span className="font-mono-num text-[11px] text-fg-muted shrink-0">{shortcut}</span>
      )}
    </button>
  )
}

export function TopBar({
  globalStats,
  sidebarVisible,
  sidebarCollapsed,
  logPanelOpen,
  alwaysOnTop,
  terminalFontSize,
  onNavigateView,
  onToggleSidebarVisible,
  onToggleSidebarCollapsed,
  onToggleLogPanel,
  onAdjustFontSize,
  onResetFontSize,
  onToggleAlwaysOnTop,
  onOpenAbout,
  onCheckUpdate,
  onOpenSettings,
  onOpenShortcuts,
  onOpenChangelog,
  onQuitApp
}: TopBarProps): React.JSX.Element {
  const { t } = useI18n()
  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null)
  const [isMaximized, setIsMaximized] = useState(false)
  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.userAgent)
  const menuBarRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let unlisten: (() => void) | undefined
    try {
      const win = getCurrentWindow()
      void win.isMaximized().then(setIsMaximized).catch(() => {})
      void win
        .onResized(() => {
          void win.isMaximized().then(setIsMaximized).catch(() => {})
        })
        .then((fn) => {
          unlisten = fn
        })
        .catch(() => {})
    } catch {
      // Ignore outside Tauri runtime (e.g. browser preview)
    }
    return () => {
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    if (!openMenu) return
    const onMouseDown = (e: MouseEvent) => {
      if (menuBarRef.current && !menuBarRef.current.contains(e.target as Node)) {
        setOpenMenu(null)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [openMenu])

  const closeAnd = (fn: () => void) => {
    setOpenMenu(null)
    fn()
  }

  return (
    <header
      data-tauri-drag-region
      className={`app-drag-region h-[38px] shrink-0 flex items-center justify-between gap-3 ${
        isMac ? 'pl-[76px] pr-2.5' : 'pl-2.5 pr-0'
      } bg-surface-base border-b border-stroke-default select-none`}
    >
      {/* Left: Compact 18x18 App Icon + Global Menu Bar (no duplicate brand text per FR-06) */}
      <div className="app-no-drag flex items-center gap-0.5 min-w-0" ref={menuBarRef}>
        <div
          className="h-[18px] w-[18px] mr-1.5 rounded bg-accent flex items-center justify-center text-accent-fg shrink-0"
          title="NexTerm Workbench"
        >
          <Terminal className="h-3 w-3" strokeWidth={2.25} />
        </div>

        {/* NexTerm Menu */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setOpenMenu((m) => (m === 'app' ? null : 'app'))}
            onMouseEnter={() => {
              if (openMenu) setOpenMenu('app')
            }}
            className={`h-7 px-2.5 rounded-md text-[12.5px] font-medium transition-colors ${
              openMenu === 'app'
                ? 'bg-surface-subtle text-fg-primary'
                : 'text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary'
            }`}
          >
            {t('topBar.menu.app')}
          </button>

          {openMenu === 'app' && (
            <div className="absolute left-0 top-[calc(100%+4px)] z-50 w-[220px] rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog py-1">
              <MenuItem
                icon={<Info className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={t('topBar.about')}
                onClick={() => closeAnd(onOpenAbout)}
              />
              <MenuItem
                icon={<RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={t('topBar.checkUpdate')}
                onClick={() => closeAnd(onCheckUpdate)}
              />
              <MenuItem
                icon={<Settings className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={t('topBar.settings')}
                onClick={() => closeAnd(onOpenSettings)}
              />
              <div className="my-1 border-t border-stroke-default" />
              <MenuItem
                icon={<LogOut className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={t('topBar.quit')}
                danger
                onClick={() => closeAnd(onQuitApp)}
              />
            </div>
          )}
        </div>

        {/* View Menu */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setOpenMenu((m) => (m === 'view' ? null : 'view'))}
            onMouseEnter={() => {
              if (openMenu) setOpenMenu('view')
            }}
            className={`h-7 px-2.5 rounded-md text-[12.5px] font-medium transition-colors ${
              openMenu === 'view'
                ? 'bg-surface-subtle text-fg-primary'
                : 'text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary'
            }`}
          >
            {t('topBar.menu.view')}
          </button>

          {openMenu === 'view' && (
            <div className="absolute left-0 top-[calc(100%+4px)] z-50 w-[264px] rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog py-1">
              <MenuItem
                icon={<PanelLeft className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={sidebarVisible ? t('topBar.hideSidebar') : t('topBar.showSidebar')}
                checked={sidebarVisible}
                onClick={() => closeAnd(onToggleSidebarVisible)}
              />
              <MenuItem
                icon={<PanelLeftClose className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={sidebarCollapsed ? t('topBar.expandSidebar') : t('topBar.collapseSidebar')}
                onClick={() => closeAnd(onToggleSidebarCollapsed)}
              />
              <MenuItem
                icon={<PanelBottom className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={logPanelOpen ? t('topBar.hideLogPanel') : t('topBar.showLogPanel')}
                checked={logPanelOpen}
                shortcut="Ctrl+L"
                onClick={() => closeAnd(onToggleLogPanel)}
              />

              <div className="my-1 border-t border-stroke-default" />
              <div className="px-3 py-1 text-[11px] font-medium text-fg-muted">
                {t('topBar.sectionTerminalFont', { size: terminalFontSize })}
              </div>
              <MenuItem
                icon={<ZoomIn className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={t('topBar.zoomIn')}
                shortcut="Ctrl+Wheel"
                onClick={() => closeAnd(() => onAdjustFontSize(1))}
              />
              <MenuItem
                icon={<ZoomOut className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={t('topBar.zoomOut')}
                onClick={() => closeAnd(() => onAdjustFontSize(-1))}
              />
              <MenuItem
                icon={<RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={t('topBar.zoomReset')}
                shortcut="Ctrl+0"
                onClick={() => closeAnd(onResetFontSize)}
              />
            </div>
          )}
        </div>

        {/* Help Menu */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setOpenMenu((m) => (m === 'help' ? null : 'help'))}
            onMouseEnter={() => {
              if (openMenu) setOpenMenu('help')
            }}
            className={`h-7 px-2.5 rounded-md text-[12.5px] font-medium transition-colors ${
              openMenu === 'help'
                ? 'bg-surface-subtle text-fg-primary'
                : 'text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary'
            }`}
          >
            {t('topBar.menu.help')}
          </button>

          {openMenu === 'help' && (
            <div className="absolute left-0 top-[calc(100%+4px)] z-50 w-[220px] rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog py-1">
              <MenuItem
                icon={<Keyboard className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={t('topBar.shortcuts')}
                onClick={() => closeAnd(onOpenShortcuts)}
              />
              <MenuItem
                icon={<History className="h-3.5 w-3.5" strokeWidth={1.75} />}
                label={t('topBar.changelog')}
                onClick={() => closeAnd(onOpenChangelog)}
              />
            </div>
          )}
        </div>
      </div>

      {/* Right: Global Status Capsule + Integrated Window Pin Button (flush left of Minimize) */}
      <div className="app-no-drag h-full flex items-center shrink-0">
        <div className="mr-2 inline-flex items-center rounded-md border border-stroke-default bg-surface-card overflow-hidden shadow-fluent-card">
          <button
            type="button"
            onClick={() => onNavigateView('devices')}
            title={t('topBar.onlineDevicesTitle')}
            className="h-7 px-2.5 flex items-center gap-1.5 text-[12px] text-fg-primary hover:bg-surface-card-hover transition-colors"
          >
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                globalStats.onlineCount > 0 ? 'bg-status-success-fg' : 'bg-fg-muted'
              }`}
            />
            <span className="font-mono-num">
              {t('topBar.onlineDevices', { count: globalStats.onlineCount })}
            </span>
            {globalStats.interruptedCount > 0 && (
              <span className="ml-1 px-1.5 py-0.2 rounded text-[11px] font-medium bg-status-danger-bg text-status-danger-fg border border-status-danger-border font-mono-num">
                {t('topBar.interruptedDevices', { count: globalStats.interruptedCount })}
              </span>
            )}
          </button>

          <div className="w-px h-4 bg-stroke-default" />

          <button
            type="button"
            onClick={() => onNavigateView('sync')}
            title={t('topBar.activeSyncsTitle')}
            className="h-7 px-2.5 flex items-center gap-1.5 text-[12px] text-fg-secondary hover:text-fg-primary hover:bg-surface-card-hover transition-colors"
          >
            <FolderSync
              className={`h-3.5 w-3.5 shrink-0 ${
                globalStats.activeTasks > 0 ? 'text-accent' : 'text-fg-muted'
              }`}
              strokeWidth={1.75}
            />
            <span className="font-mono-num">
              {t('topBar.activeSyncs', { count: globalStats.activeTasks })}
            </span>
          </button>
        </div>

        {/* Pin Window Caption Button (matches Windows 11 46x38 cadence) */}
        <button
          type="button"
          onClick={onToggleAlwaysOnTop}
          aria-pressed={alwaysOnTop}
          aria-label={alwaysOnTop ? t('topBar.unpinWindow') : t('topBar.pinWindow')}
          title={alwaysOnTop ? t('topBar.unpinWindow') : t('topBar.pinWindow')}
          className={`h-full w-[46px] inline-flex items-center justify-center transition-colors ${
            alwaysOnTop
              ? 'bg-accent-soft text-accent hover:bg-accent-soft/80'
              : 'text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary'
          }`}
        >
          <Pin className="h-[14px] w-[14px]" strokeWidth={alwaysOnTop ? 2.25 : 1.75} />
        </button>

        {!isMac && (
          <>
            <button
              type="button"
              onClick={() => void getCurrentWindow().minimize()}
              aria-label="Minimize"
              title="Minimize"
              className="h-full w-[46px] inline-flex items-center justify-center text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
            >
              <Minus className="h-[14px] w-[14px]" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              onClick={() => void getCurrentWindow().toggleMaximize()}
              aria-label={isMaximized ? 'Restore' : 'Maximize'}
              title={isMaximized ? 'Restore' : 'Maximize'}
              className="h-full w-[46px] inline-flex items-center justify-center text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
            >
              {isMaximized ? (
                <Copy className="h-[12px] w-[12px]" strokeWidth={1.75} />
              ) : (
                <Square className="h-[12px] w-[12px]" strokeWidth={1.75} />
              )}
            </button>
            <button
              type="button"
              onClick={() => void getCurrentWindow().close()}
              aria-label="Close"
              title="Close"
              className="h-full w-[46px] inline-flex items-center justify-center text-fg-secondary hover:bg-[#c42b1c] hover:text-white transition-colors"
            >
              <X className="h-[15px] w-[15px]" strokeWidth={1.75} />
            </button>
          </>
        )}
      </div>
    </header>
  )
}
