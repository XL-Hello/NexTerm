import {
  FolderOpen,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Server,
  TerminalSquare
} from 'lucide-react'
import type { ActiveView } from '../hooks/useWorkbench'
import { useI18n } from '../i18n'

interface SidebarProps {
  activeView: ActiveView
  collapsed: boolean
  onlineCount: number
  totalServers: number
  interruptedCount: number
  terminalTabCount: number
  syncCount: number
  onSelectView: (view: ActiveView) => void
  onToggleCollapse: () => void
}

export function Sidebar({
  activeView,
  collapsed,
  onlineCount,
  totalServers,
  interruptedCount,
  terminalTabCount,
  syncCount,
  onSelectView,
  onToggleCollapse
}: SidebarProps): React.JSX.Element {
  const { t } = useI18n()

  return (
    <aside
      className={`shrink-0 flex flex-col justify-between bg-surface-sidebar border-r border-stroke-default transition-[width] duration-150 ${
        collapsed ? 'w-[56px]' : 'w-[188px]'
      }`}
    >
      {/* Permanently Unlocked Primary Navigation */}
      <nav aria-label={t('sidebar.aria')} className="flex-1 py-2.5 px-2 space-y-1">
        {/* 1. Devices */}
        <button
          type="button"
          onClick={() => onSelectView('devices')}
          title={t('sidebar.devices')}
          className={`relative w-full h-9 flex items-center gap-2.5 px-2.5 rounded-md text-[13px] transition-colors ${
            activeView === 'devices'
              ? 'bg-surface-card text-fg-primary font-semibold shadow-fluent-card'
              : 'text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary font-medium'
          }`}
        >
          {activeView === 'devices' && (
            <span className="absolute left-0 top-2 bottom-2 w-[3px] rounded-full bg-accent" />
          )}
          <span className="relative shrink-0">
            <Server className="h-[17px] w-[17px]" strokeWidth={1.75} />
            {interruptedCount > 0 && (
              <span
                className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-status-danger-fg ring-2 ring-surface-sidebar"
                title={t('sidebar.interruptedTooltip', { count: interruptedCount })}
              />
            )}
          </span>
          {!collapsed && (
            <>
              <span className="flex-1 text-left truncate">{t('sidebar.devices')}</span>
              <span
                className={`font-mono-num text-[11px] px-1.5 py-0.5 rounded ${
                  interruptedCount > 0
                    ? 'bg-status-danger-bg text-status-danger-fg'
                    : 'bg-surface-subtle text-fg-secondary'
                }`}
              >
                {onlineCount}/{totalServers}
              </span>
            </>
          )}
        </button>

        {/* 2. Terminal */}
        <button
          type="button"
          onClick={() => onSelectView('terminal')}
          title={t('sidebar.terminal')}
          className={`relative w-full h-9 flex items-center gap-2.5 px-2.5 rounded-md text-[13px] transition-colors ${
            activeView === 'terminal'
              ? 'bg-surface-card text-fg-primary font-semibold shadow-fluent-card'
              : 'text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary font-medium'
          }`}
        >
          {activeView === 'terminal' && (
            <span className="absolute left-0 top-2 bottom-2 w-[3px] rounded-full bg-accent" />
          )}
          <TerminalSquare className="h-[17px] w-[17px] shrink-0" strokeWidth={1.75} />
          {!collapsed && (
            <>
              <span className="flex-1 text-left truncate">{t('sidebar.terminal')}</span>
              <span className="font-mono-num text-[11px] px-1.5 py-0.5 rounded bg-surface-subtle text-fg-secondary">
                {terminalTabCount}
              </span>
            </>
          )}
        </button>

        {/* 3. File Management (active dynamic badge only when tasks are running) */}
        <button
          type="button"
          onClick={() => onSelectView('sync')}
          title={t('sidebar.sync')}
          className={`relative w-full h-9 flex items-center gap-2.5 px-2.5 rounded-md text-[13px] transition-colors ${
            activeView === 'sync'
              ? 'bg-surface-card text-fg-primary font-semibold shadow-fluent-card'
              : 'text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary font-medium'
          }`}
        >
          {activeView === 'sync' && (
            <span className="absolute left-0 top-2 bottom-2 w-[3px] rounded-full bg-accent" />
          )}
          <FolderOpen className="h-[17px] w-[17px] shrink-0" strokeWidth={1.75} />
          {!collapsed && (
            <>
              <span className="flex-1 text-left truncate">{t('sidebar.sync')}</span>
              {syncCount > 0 && (
                <span className="font-mono-num text-[11px] px-1.5 py-0.5 rounded bg-accent text-white font-semibold">
                  {syncCount}
                </span>
              )}
            </>
          )}
        </button>

        {/* Future extension placeholders */}
        <div className="pt-4 mt-3 border-t border-stroke-default">
          {!collapsed && (
            <div className="px-2.5 pb-1.5 text-[11px] font-medium text-fg-muted tracking-wide">
              {t('sidebar.extensions')}
            </div>
          )}

          <div
            className="w-full h-8 flex items-center gap-2.5 px-2.5 rounded-md text-[12.5px] text-fg-muted opacity-65 cursor-not-allowed"
            title={t('sidebar.portForwardTitle')}
          >
            <Network className="h-4 w-4 shrink-0" strokeWidth={1.75} />
            {!collapsed && (
              <>
                <span className="flex-1 truncate">{t('sidebar.portForward')}</span>
                <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-surface-subtle text-fg-muted">
                  {t('common.planned')}
                </span>
              </>
            )}
          </div>
        </div>
      </nav>

      {/* Collapse toggle */}
      <div className="p-2 border-t border-stroke-default">
        <button
          type="button"
          onClick={onToggleCollapse}
          title={collapsed ? t('sidebar.expandTitle') : t('sidebar.collapseTitle')}
          className="w-full h-8 flex items-center justify-center gap-2 rounded-md text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors text-[12px]"
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" strokeWidth={1.75} />
          ) : (
            <>
              <PanelLeftClose className="h-4 w-4" strokeWidth={1.75} />
              <span>{t('sidebar.collapse')}</span>
            </>
          )}
        </button>
      </div>
    </aside>
  )
}
