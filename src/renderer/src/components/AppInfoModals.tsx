import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  FolderOpen,
  Globe,
  History,
  Info,
  Keyboard,
  Monitor,
  Moon,
  Settings,
  Sun,
  X
} from 'lucide-react'
import type { AdbSettings, AdbStatus, AppEnvInfo, AppLanguage, ThemeMode } from '@shared/types'
import { useI18n } from '../i18n'
import appIcon from '../assets/app-icon.png'

function ModalShell({
  open,
  title,
  icon,
  widthClass = 'w-[480px]',
  onClose,
  children
}: {
  open: boolean
  title: string
  icon: React.ReactNode
  widthClass?: string
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element | null {
  const { t } = useI18n()

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, onClose])

  if (!open) return null

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={`${widthClass} max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] flex flex-col rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden`}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-stroke-default shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-accent-soft text-accent border border-stroke-default">
              {icon}
            </span>
            <h2 className="text-[14px] font-semibold text-fg-primary">{title}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>

        <div className="flex items-center justify-end px-5 py-3 bg-surface-base border-t border-stroke-default shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="h-8 px-4 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[13px] font-medium text-fg-primary transition-colors"
          >
            {t('common.close')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}

export function AboutModal({
  open,
  onClose
}: {
  open: boolean
  onClose: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [envInfo, setEnvInfo] = useState<AppEnvInfo | null>(null)

  useEffect(() => {
    if (!open) return
    void window.api
      .getEnvInfo()
      .then(setEnvInfo)
      .catch(() => setEnvInfo(null))
  }, [open])

  return (
    <ModalShell
      open={open}
      title={t('about.title')}
      icon={<Info className="h-4 w-4" strokeWidth={1.75} />}
      widthClass="w-[440px]"
      onClose={onClose}
    >
      <div className="space-y-4">
        <div className="flex items-center gap-3.5">
          <img
            src={appIcon}
            alt="NexTerm"
            draggable={false}
            className="h-12 w-12 rounded-xl shadow-fluent-card shrink-0 select-none"
          />
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-[16px] font-semibold text-fg-primary">NexTerm Workbench</h3>
              <span className="px-1.5 py-0.5 rounded font-mono-num text-[11px] font-medium bg-accent-soft text-accent border border-stroke-default">
                {envInfo?.appVersion ? 'v' + envInfo.appVersion : '—'}
              </span>
            </div>
            <p className="text-[12px] text-fg-secondary mt-0.5">{t('about.subtitle')}</p>
          </div>
        </div>

        <p className="text-[12.5px] text-fg-secondary leading-relaxed">{t('about.description')}</p>

        <div className="rounded-md border border-stroke-default bg-surface-base p-3 space-y-1.5 text-[12px]">
          <div className="flex justify-between gap-2">
            <span className="text-fg-secondary">{t('about.version')}</span>
            <span className="font-mono-num text-fg-primary">
              {envInfo?.appVersion ? 'v' + envInfo.appVersion : '—'}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-fg-secondary">{t('about.platform')}</span>
            <span className="font-mono-num text-fg-primary">{envInfo?.platform ?? 'win32'}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-fg-secondary">Runtime</span>
            <span className="font-mono-num text-fg-primary">
              {envInfo?.tauriVersion ?? '—'}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-fg-secondary">Backend</span>
            <span className="font-mono-num text-fg-primary">
              {envInfo?.backendRuntime ?? '—'}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-fg-secondary">SSH Engine</span>
            <span
              className={`font-mono-num font-medium ${
                envInfo?.sshEngine ? 'text-status-success-fg' : 'text-fg-muted'
              }`}
            >
              {envInfo?.sshEngine ?? '...'}
            </span>
          </div>
        </div>
      </div>
    </ModalShell>
  )
}

export function SettingsModal({
  open,
  theme,
  onSetTheme,
  onOpenConfigDir,
  adb,
  onSetAdb,
  onDetectAdb,
  onClose
}: {
  open: boolean
  theme: ThemeMode
  onSetTheme: (theme: ThemeMode) => void
  onOpenConfigDir: () => void
  adb: AdbStatus
  onSetAdb: (settings: AdbSettings) => Promise<void>
  onDetectAdb: () => Promise<void>
  onClose: () => void
}): React.JSX.Element | null {
  const { language, setLanguage, t } = useI18n()
  const [adbPath, setAdbPath] = useState(adb.manualPath)
  const [adbBusy, setAdbBusy] = useState(false)
  useEffect(() => { if (open) setAdbPath(adb.manualPath) }, [open, adb.manualPath])

  const runAdbAction = async (action: () => Promise<void>) => {
    setAdbBusy(true)
    try { await action() } finally { setAdbBusy(false) }
  }

  return (
    <ModalShell
      open={open}
      title={t('settings.title')}
      icon={<Settings className="h-4 w-4" strokeWidth={1.75} />}
      widthClass="w-[480px]"
      onClose={onClose}
    >
      <div className="space-y-5">
        {/* Language Selector (FR-08: explicit dropdown, never cycle button) */}
        <div className="flex items-center justify-between gap-3 p-3 rounded-md border border-stroke-default bg-surface-base">
          <div className="flex items-start gap-2.5 min-w-0">
            <Globe className="h-4 w-4 text-accent shrink-0 mt-0.5" strokeWidth={1.75} />
            <div className="min-w-0">
              <label
                htmlFor="nexterm-language-select"
                className="block text-[12.5px] font-medium text-fg-primary"
              >
                {t('settings.language')}
              </label>
              <div className="text-[11.5px] text-fg-secondary">{t('settings.languageDesc')}</div>
            </div>
          </div>
          <select
            id="nexterm-language-select"
            value={language}
            onChange={(e) => void setLanguage(e.target.value as AppLanguage)}
            aria-label={t('settings.language')}
            className="h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[12.5px] font-medium text-fg-primary shrink-0 cursor-pointer"
          >
            <option value="en">{t('topBar.langEn')}</option>
            <option value="zh-CN">{t('topBar.langZh')}</option>
          </select>
        </div>

        {/* Theme */}
        <div>
          <label className="block text-[12.5px] font-medium text-fg-primary mb-1">
            {t('settings.theme')}
          </label>
          <p className="text-[11.5px] text-fg-muted mb-2">{t('settings.themeDesc')}</p>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                { id: 'system', label: t('topBar.themeSystem'), Icon: Monitor },
                { id: 'light', label: t('topBar.themeLight'), Icon: Sun },
                { id: 'dark', label: t('topBar.themeDark'), Icon: Moon }
              ] as const
            ).map(({ id, label, Icon }) => {
              const active = theme === id
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onSetTheme(id)}
                  className={`h-9 px-3 rounded-md border text-[12.5px] font-medium flex items-center justify-center gap-1.5 transition-colors ${
                    active
                      ? 'border-accent bg-accent-soft text-accent'
                      : 'border-stroke-strong bg-surface-card text-fg-secondary hover:bg-surface-card-hover hover:text-fg-primary'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>{label}</span>
                </button>
              )
            })}
          </div>
        </div>

        <fieldset className="rounded-md border border-stroke-default bg-surface-base p-3 space-y-2" disabled={adbBusy}>
          <label className="flex items-center gap-2 font-medium text-fg-primary">
            <input type="checkbox" checked={adb.enabled}
              onChange={(event) => {
                const enabled = event.target.checked
                void runAdbAction(() => onSetAdb({ enabled, manualPath: adbPath }))
              }} />
            {t('adb.enable')}
          </label>
          {adb.enabled && (
            <>
              <label className="block text-[12px] text-fg-secondary" htmlFor="adb-executable">{t('adb.path')}</label>
              <div className="flex gap-2">
                <input id="adb-executable" value={adbPath} onChange={(event) => setAdbPath(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void runAdbAction(() => onSetAdb({ enabled: true, manualPath: adbPath }))
                  }}
                  className="min-w-0 flex-1 h-8 px-2 rounded-md border border-stroke-strong bg-surface-card text-[12px]" />
                <button type="button" className="px-2 border rounded border-stroke-strong text-[12px]"
                  onClick={() => void runAdbAction(async () => {
                    const path = await window.api.pickLocalPath({ mode: 'file', title: t('adb.path') })
                    if (path) {
                      setAdbPath(path)
                      await onSetAdb({ enabled: true, manualPath: path })
                    }
                  })}>{t('common.browse')}</button>
                <button type="button" className="px-2 border rounded border-stroke-strong text-[12px]"
                  onClick={() => void runAdbAction(() => onSetAdb({ enabled: true, manualPath: adbPath }))}
                  disabled={adbPath.trim() === adb.manualPath}>{t('common.save')}</button>
              </div>
              <p className="text-[11.5px] text-fg-secondary">{t('adb.pathHelp')}</p>
              <button type="button" className="text-accent text-[12px]" onClick={() => void runAdbAction(onDetectAdb)}>
                {t('adb.detect')}
              </button>
              {adb.version && <p className="text-[12px]" title={adb.executable}>{t('adb.version')} {adb.version}</p>}
              {adb.detectionError && <p role="alert" className="text-[12px] text-status-danger-fg">{adb.detectionError}</p>}
            </>
          )}
        </fieldset>

        {/* Config Directory */}
        <div className="flex items-center justify-between gap-3 p-3 rounded-md border border-stroke-default bg-surface-base">
          <div>
            <div className="text-[12.5px] font-medium text-fg-primary">
              {t('settings.configDir')}
            </div>
            <div className="text-[11.5px] text-fg-secondary">{t('settings.configDirDesc')}</div>
          </div>
          <button
            type="button"
            onClick={onOpenConfigDir}
            className="h-8 px-3 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[12.5px] font-medium text-fg-primary inline-flex items-center gap-1.5 shrink-0 transition-colors"
          >
            <FolderOpen className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
            {t('settings.openFolder')}
          </button>
        </div>
      </div>
    </ModalShell>
  )
}

export function ShortcutsModal({
  open,
  onClose
}: {
  open: boolean
  onClose: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()

  const shortcutItems = [
    { keys: 'Ctrl + N', desc: t('shortcuts.addSync') },
    { keys: 'Ctrl + Shift + T', desc: t('shortcuts.newTerminal') },
    { keys: 'Ctrl + Shift + C', desc: t('shortcuts.copySelection') },
    { keys: 'Ctrl + Shift + V', desc: t('shortcuts.pasteTerminal') },
    { keys: 'Ctrl + L', desc: t('shortcuts.toggleLogOrClear') },
    { keys: 'Ctrl + Wheel / Ctrl + 0', desc: t('shortcuts.zoomFont') },
    { keys: 'Esc', desc: t('shortcuts.closeModal') }
  ]

  return (
    <ModalShell
      open={open}
      title={t('shortcuts.title')}
      icon={<Keyboard className="h-4 w-4" strokeWidth={1.75} />}
      widthClass="w-[500px]"
      onClose={onClose}
    >
      <div className="rounded-md border border-stroke-default overflow-hidden divide-y divide-stroke-default">
        <div className="flex items-center justify-between gap-4 px-3.5 py-2 bg-surface-base text-[11.5px] font-medium text-fg-muted">
          <span>{t('shortcuts.colAction')}</span>
          <span>{t('shortcuts.colKey')}</span>
        </div>
        {shortcutItems.map((item) => (
          <div
            key={item.keys}
            className="flex items-center justify-between gap-4 px-3.5 py-2.5 bg-surface-card"
          >
            <span className="text-[12.5px] text-fg-primary">{item.desc}</span>
            <kbd className="shrink-0 px-2 py-0.5 rounded border border-stroke-strong bg-surface-subtle font-mono-num text-[11.5px] font-medium text-fg-primary">
              {item.keys}
            </kbd>
          </div>
        ))}
      </div>
    </ModalShell>
  )
}

const CHANGELOG_VERSIONS_EN = [
  {
    version: 'v1.0.4',
    title: 'Native Local/WSL Terminals, Integrated Title Bar & Multi-Language',
    highlights: [
      'Added native Windows ConPTY (portable-pty) support for local shells (PowerShell, PowerShell 7, CMD, Git Bash) and installed WSL distributions without requiring an SSH connection.',
      'Differentiated working directory presets by environment type (folder picker for local Windows paths, Linux paths for WSL/SSH) with automatic fallback warnings.',
      'Activated built-in environment multi-select filtering and "+ ▾" menu launching, color-coded source badges, in-place process restart, and CWD-inheriting tab duplication via OSC 7 / 9;9.',
      'Unified single-row Fluent title bar, moved Quick Commands into the Terminal top bar, added target-environment group highlighting, and introduced live English / Simplified Chinese switching.'
    ]
  },
  {
    version: 'v1.0.3',
    title: 'NexTerm Rebranding & Decoupled Multi-Device Architecture',
    highlights: [
      'Upgraded to NexTerm Workbench with global menu bar (NexTerm / View / Help), live status capsule, Always on Top, and panel visibility toggles.',
      'Removed global connection lockouts and introduced a dedicated Devices view with Built-in Environments and Managed SSH Devices.',
      'Upgraded File Sync to a global filterable list with per-card controls and Terminal to a 3-layer multi-select tab workspace with background session persistence.'
    ]
  },
  {
    version: 'v1.0.2',
    title: 'Quick Commands Slide-out Panel & Terminal Context Menu',
    highlights: [
      'Added Quick Commands slide-out panel with collapsible groups, live search, line-by-line multi-line execution, and high-risk confirmation.',
      'Added group-based JSON export/import and terminal canvas context menu (Copy, Save as Quick Command, Paste, Select All, Clear, Reconnect).'
    ]
  },
  {
    version: 'v1.0.1',
    title: 'ADB Device Management, Terminals & Transfers',
    highlights: [
      'Added ADB discovery, device status, per-device terminals and Android Shell quick commands.',
      'Added one-time copies between local, SSH and ADB endpoints. ADB-to-ADB awaits two-device verification.',
      'Added LAN MAC-to-IP lookup in Server Configuration with ARP cache hit and parallel subnet scan progress.',
      'Improved parallel multi-server online status indicators and disconnect/resume experience.'
    ]
  },
  {
    version: 'v1.0.0',
    title: 'Initial Release Baseline',
    highlights: [
      'Windows 11 Fluent Light/Dark themes, primary/backup IP failover, and OS credential store password encryption.',
      'Unidirectional SFTP single & continuous sync with Mirror high-risk path hard-blocking and live log streaming.',
      'Multi-tab xterm.js SSH interactive terminal with working directory presets.'
    ]
  }
]

const CHANGELOG_VERSIONS_ZH = [
  {
    version: 'v1.0.4',
    title: '本机终端与 WSL 真实 PTY 接入、一体化标题栏与多语言',
    highlights: [
      '正式接入 Windows ConPTY（portable-pty）真实本地终端与 WSL 发行版终端，支持 PowerShell、PowerShell 7、CMD、Git Bash 及已安装的 WSL 发行版，免 SSH 连接即开即用。',
      '内置环境路径预设支持按环境类型区分输入（本机路径支持「浏览...」系统文件夹选择器，WSL 支持 Linux 路径），启动目录不存在时自动回退并提示。',
      '交互终端筛选条与「+ ▾」菜单全面激活内置环境多选筛选与直连新建；标签微标按来源区分色彩，支持右键按 OSC 7 / 9;9 实时 CWD 复制标签与一键原地重启。',
      '优化单行一体化标题栏，将快捷命令入口整合至交互终端顶部并支持适用环境自动高亮，新增 English / 简体中文热切换。'
    ]
  },
  {
    version: 'v1.0.3',
    title: 'NexTerm 品牌升级与架构解耦',
    highlights: [
      '品牌升级为 NexTerm Workbench，顶栏改造为全局菜单栏（NexTerm / View / Help）与全局状态胶囊，支持窗口置顶与面板显隐。',
      '取消左侧导航与文件同步的全局门禁锁定，新增独立「设备管理」一级视图（内置环境 + 受管 SSH 设备分层展示）。',
      '文件同步升级为全局列表 + 按设备筛选 + 单条卡片级门禁，交互终端升级为三层结构且隐藏标签后台 100% 保活。'
    ]
  },
  {
    version: 'v1.0.2',
    title: '快捷命令滑出面板与终端画布增强',
    highlights: [
      '新增「快捷命令」侧边滑出面板，支持分组折叠、实时搜索、多行命令逐行执行与高危二次确认。',
      '支持快捷命令按分组导出 / 导入格式化 JSON，新增终端画布右键菜单。'
    ]
  },
  {
    version: 'v1.0.1',
    title: 'ADB 设备管理、交互终端与文件传输',
    highlights: [
      '新增 ADB 自动检测、设备状态、按设备选择的交互终端及 Android Shell 快捷命令。',
      '新增本机、SSH、ADB 之间的单次拷贝。ADB 互传待双设备验收。',
      '服务器配置弹窗新增局域网 MAC 地址反查 IP 能力（支持 ARP 缓存与并发探测进度）。',
      '优化多服务器并行在线状态提示与断连挂起恢复体验。'
    ]
  },
  {
    version: 'v1.0.0',
    title: '初始版本基线',
    highlights: [
      'Windows 11 原生 Fluent 浅/深双主题，支持主/备 IP 3 秒容灾连接与系统凭据库密码加密。',
      '支持单次同步与持续定时同步、完全同步（镜像）高危路径硬拦截与实时日志流。',
      '基于 xterm.js 的多标签 SSH 交互终端与工作路径预设管理。'
    ]
  }
]

export function ChangelogModal({
  open,
  onClose
}: {
  open: boolean
  onClose: () => void
}): React.JSX.Element | null {
  const { language, t } = useI18n()
  const [version, setVersion] = useState('1.0.1')
  useEffect(() => {
    if (open) void window.api.getEnvInfo().then((info) => setVersion(info.appVersion)).catch(console.error)
  }, [open])
  const history = language === 'zh-CN' ? CHANGELOG_VERSIONS_ZH : CHANGELOG_VERSIONS_EN
  const versions = history.filter((entry) => entry.version.localeCompare('v' + version, undefined, { numeric: true }) <= 0)

  return (
    <ModalShell
      open={open}
      title={t('changelog.title')}
      icon={<History className="h-4 w-4" strokeWidth={1.75} />}
      widthClass="w-[540px]"
      onClose={onClose}
    >
      <div className="space-y-4">
        {versions.map((ver, idx) => (
          <div
            key={ver.version}
            className="rounded-md border border-stroke-default bg-surface-base p-3.5 space-y-2"
          >
            <div className="flex items-center gap-2">
              <span
                className={`px-1.5 py-0.5 rounded font-mono-num text-[11px] font-semibold border ${
                  idx === 0
                    ? 'bg-accent-soft text-accent border-stroke-default'
                    : 'bg-surface-subtle text-fg-secondary border-stroke-default'
                }`}
              >
                {ver.version}
              </span>
              <span className="text-[13px] font-semibold text-fg-primary">{ver.title}</span>
            </div>
            <ul className="list-disc pl-4 space-y-1 text-[12px] text-fg-secondary leading-relaxed">
              {ver.highlights.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </ModalShell>
  )
}
