import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  Info,
  KeyRound,
  Loader2,
  Lock,
  Radar,
  Search,
  Server,
  Upload,
  X
} from 'lucide-react'
import type {
  ActionResult,
  MacLookupProgress,
  MacLookupResult,
  SaveServerInput,
  SaveSshConfigEntryInput,
  ServerProfile
} from '@shared/types'
import { useI18n } from '../i18n'
import { ConfirmDialog } from './ConfirmDialog'
import { SshConfigImportModal } from './SshConfigImportModal'
import { isConcreteSshHost, isSshDestination, parseSshPort, sshErrorMessage } from './sshConfigForm'

interface ServerModalProps {
  open: boolean
  editingServer?: ServerProfile | null
  servers: ServerProfile[]
  onClose: () => void
  onSave: (input: SaveServerInput) => Promise<ActionResult<ServerProfile>>
  onImported: (servers: ServerProfile[]) => Promise<void>
  onNotify: (message: string, variant: 'success') => void
}

export function ServerModal({
  open,
  editingServer,
  servers,
  onClose,
  onSave,
  onImported,
  onNotify
}: ServerModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [primaryHost, setPrimaryHost] = useState('')
  const [backupHost, setBackupHost] = useState('')
  const [macAddress, setMacAddress] = useState('')
  const [port, setPort] = useState('22')
  const [timeoutSec, setTimeoutSec] = useState('3')
  const [username, setUsername] = useState('')
  const [privateKeyPath, setPrivateKeyPath] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [rememberPassword, setRememberPassword] = useState(true)
  const [clearSavedPassword, setClearSavedPassword] = useState(false)
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [conflict, setConflict] = useState<{ input: SaveSshConfigEntryInput; path: string; fileVersion: string } | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const errorRef = useRef<HTMLDivElement>(null)
  const busy = saving || syncing

  // LAN MAC -> IP lookup state (v1.0.1 CHG-02)
  const [macLookupRunning, setMacLookupRunning] = useState(false)
  const [macProgress, setMacProgress] = useState<MacLookupProgress | null>(null)
  const [macResult, setMacResult] = useState<MacLookupResult | null>(null)
  const [macError, setMacError] = useState<string | null>(null)
  const [copiedIp, setCopiedIp] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setErrorMsg(null)
    setShowPassword(false)
    setPassword('')
    setClearSavedPassword(false)
    setMacLookupRunning(false)
    setMacProgress(null)
    setMacResult(null)
    setMacError(null)
    setCopiedIp(null)

    if (editingServer) {
      setName(editingServer.name ?? '')
      setPrimaryHost(editingServer.primaryHost)
      setBackupHost(editingServer.backupHost ?? '')
      setMacAddress(editingServer.macAddress ?? '')
      setPort(String(editingServer.port))
      setTimeoutSec(String(editingServer.timeoutSec))
      setUsername(editingServer.username)
      setPrivateKeyPath(editingServer.privateKeyPath ?? '')
      setRememberPassword(editingServer.rememberPassword)
    } else {
      setName('')
      setPrimaryHost('')
      setBackupHost('')
      setMacAddress('')
      setPort('22')
      setTimeoutSec('3')
      setUsername('')
      setPrivateKeyPath('')
      setRememberPassword(true)
      // Auto-detect default private key for new server
      window.api
        .detectDefaultPrivateKey()
        .then((detected) => {
          if (detected) setPrivateKeyPath(detected)
        })
        .catch(() => {})
    }
  }, [open, editingServer])

  useEffect(() => {
    if (!open) return
    const unsub = window.api.onMacLookupProgress((progress) => {
      setMacProgress(progress)
    })
    return () => {
      unsub()
      window.api.cancelFindMac().catch(() => {})
    }
  }, [open])

  useEffect(() => {
    if (!open || importOpen || conflict) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, busy, conflict, importOpen, onClose])

  useEffect(() => {
    if (errorMsg && !conflict) errorRef.current?.scrollIntoView({ block: 'nearest' })
  }, [errorMsg, conflict])

  if (!open) return null

  const handleBrowseKey = async () => {
    const picked = await window.api.pickLocalPath({
      mode: 'file',
      title: t('serverModal.pickKeyTitle'),
      defaultPath: privateKeyPath || undefined
    })
    if (picked) setPrivateKeyPath(picked)
  }

  const handleMacLookup = async () => {
    if (macLookupRunning) {
      await window.api.cancelFindMac()
      setMacLookupRunning(false)
      return
    }
    const trimmedMac = macAddress.trim()
    if (!trimmedMac) {
      setMacError(t('serverModal.errMacEmpty'))
      setMacResult(null)
      return
    }
    setMacLookupRunning(true)
    setMacError(null)
    setMacResult(null)
    setCopiedIp(null)
    setMacProgress({ stage: 'cache', message: t('common.processing'), percent: 5 })
    try {
      const res = await window.api.findIpByMac(trimmedMac)
      if (res.ok && res.data) {
        setMacResult(res.data)
      } else {
        setMacError(res.error || t('serverModal.errMacNotFound'))
      }
    } catch (err) {
      setMacError(err instanceof Error ? err.message : String(err))
    } finally {
      setMacLookupRunning(false)
    }
  }

  const handleCopyIp = async (ip: string) => {
    try {
      await navigator.clipboard.writeText(ip)
      setCopiedIp(ip)
      window.setTimeout(() => {
        setCopiedIp((prev) => (prev === ip ? null : prev))
      }, 1500)
    } catch {
      // Fallback ignored if clipboard unavailable
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy) return
    const trimmedHost = primaryHost.trim()
    const trimmedUser = username.trim()
    const portNum = parseSshPort(port)
    const timeoutNum = Number(timeoutSec)

    if (!trimmedHost) {
      setErrorMsg(t('serverModal.errPrimaryHost'))
      return
    }
    if (!trimmedUser) {
      setErrorMsg(t('serverModal.errUsername'))
      return
    }
    if (portNum === undefined) {
      setErrorMsg(t('serverModal.errPort'))
      return
    }
    if (!Number.isFinite(timeoutNum) || timeoutNum < 1 || timeoutNum > 60) {
      setErrorMsg(t('serverModal.errTimeout'))
      return
    }

    setSaving(true)
    setErrorMsg(null)
    try {
      const input: SaveServerInput = {
        id: editingServer?.id,
        name: name.trim() || undefined,
        primaryHost: trimmedHost,
        backupHost: backupHost.trim() || undefined,
        macAddress: macAddress.trim() || undefined,
        port: portNum,
        timeoutSec: Math.round(timeoutNum),
        username: trimmedUser,
        privateKeyPath: privateKeyPath.trim() || undefined,
        rememberPassword,
        password: password ? password : undefined,
        clearSavedPassword: clearSavedPassword || (!rememberPassword && editingServer?.hasSavedPassword)
      }
      const res = await onSave(input)
      if (res.ok) {
        onClose()
      } else {
        setErrorMsg(res.error || t('toast.serverSaveFailed'))
      }
    } catch (err) {
      setErrorMsg(sshErrorMessage(err) || t('toast.serverSaveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const syncConfig = async (input: SaveSshConfigEntryInput) => {
    if (busy) return
    setErrorMsg(null)
    setSyncing(true)
    try {
      const result = await window.api.upsertSshConfigEntry({ ...input, preservePort: false })
      if (result.status === 'conflict') {
        setConflict({ input, path: result.effectivePath, fileVersion: result.fileVersion })
        return
      }
      setConflict(null)
      if (result.status === 'version_changed') {
        setErrorMsg(t('sshSync.configChanged'))
        return
      }
      onNotify(t('sshSync.success'), 'success')
    } catch (err) {
      setErrorMsg(t('sshSync.failed', { error: sshErrorMessage(err) }))
    } finally {
      setSyncing(false)
    }
  }

  const handleSync = () => {
    const host = name.trim()
    const hostName = primaryHost.trim()
    const user = username.trim()
    const portNum = parseSshPort(port)
    if (!isConcreteSshHost(host)) {
      setErrorMsg(t('serverModal.errHost'))
    } else if (!isSshDestination(hostName)) {
      setErrorMsg(t('serverModal.errPrimaryHost'))
    } else if (!isSshDestination(user)) {
      setErrorMsg(t('serverModal.errUsername'))
    } else if (portNum === undefined) {
      setErrorMsg(t('serverModal.errPort'))
    } else {
      void syncConfig({ host, hostName, user, port: portNum, identityFile: privateKeyPath.trim() || undefined })
    }
  }

  const formDialog = createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
      inert={importOpen || !!conflict}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy && !importOpen && !conflict) onClose()
      }}
    >
      <form
        onSubmit={handleSubmit}
        role="dialog"
        aria-modal="true"
        className="w-[540px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] flex flex-col rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-stroke-default shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-accent-soft text-accent border border-stroke-default">
              <Server className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <h2 className="text-[14px] font-semibold text-fg-primary">
              {editingServer ? t('serverModal.editTitle') : t('serverModal.addTitle')}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" disabled={busy} onClick={() => setImportOpen(true)}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-stroke-strong bg-surface-card px-2.5 text-[12.5px] font-medium text-fg-primary hover:bg-surface-card-hover disabled:opacity-50">
              <Download className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
              {t('sshSync.fromUser')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
              aria-label={t('common.close')}
            >
              <X className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {errorMsg && !conflict && (
            <div ref={errorRef} role="alert" className="px-3 py-2 rounded-md border border-status-danger-border bg-status-danger-bg text-[12.5px] text-status-danger-fg">
              {errorMsg}
            </div>
          )}

          {/* Remark Name */}
          <div>
            <div className="mb-1 flex flex-wrap items-baseline gap-x-1 text-[12.5px]">
              <label htmlFor="server-ssh-host" className="font-medium text-fg-primary">{t('serverModal.remark')}</label>
              <span id="server-ssh-host-hint" className="text-fg-muted">{t('serverModal.remarkHint')}</span>
            </div>
            <input
              id="server-ssh-host"
              aria-describedby="server-ssh-host-hint"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('serverModal.remarkPlaceholder')}
              className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[13px] text-fg-primary placeholder:text-fg-muted"
            />
          </div>

          {/* Primary + Backup Host */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="server-ssh-host-name" className="block text-[12.5px] font-medium text-fg-primary mb-1">
                {t('serverModal.primaryHost')} <span aria-hidden="true" className="text-status-danger-fg">*</span>
              </label>
              <input
                id="server-ssh-host-name"
                type="text"
                value={primaryHost}
                onChange={(e) => setPrimaryHost(e.target.value)}
                placeholder="192.168.2.68"
                required
                className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12.5px] text-fg-primary placeholder:text-fg-muted"
              />
            </div>
            <div>
              <label htmlFor="server-ssh-sub-host-name" className="block text-[12.5px] font-medium text-fg-primary mb-1">
                {t('serverModal.backupHost')}
              </label>
              <input
                id="server-ssh-sub-host-name"
                aria-describedby="server-ssh-sub-host-hint"
                type="text"
                value={backupHost}
                onChange={(e) => setBackupHost(e.target.value)}
                placeholder={t('serverModal.backupPlaceholder')}
                className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12.5px] text-fg-primary placeholder:text-fg-muted"
              />
              <p id="server-ssh-sub-host-hint" className="mt-1 text-[11.5px] text-fg-secondary">
                {t('serverModal.backupHint')}
              </p>
            </div>
          </div>

          {/* LAN MAC -> IP Lookup Helper (v1.0.1 CHG-02) */}
          <div className="rounded-md border border-stroke-default bg-surface-base/70 px-3 py-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-1.5 text-[12px] font-medium text-fg-primary">
                <Radar className="h-3.5 w-3.5 text-accent" strokeWidth={1.75} />
                {t('serverModal.macTitle')}
                <span className="text-fg-muted font-normal">{t('serverModal.macOptional')}</span>
              </label>
              <span className="text-[11px] text-fg-muted">{t('serverModal.macNoOverwrite')}</span>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={macAddress}
                onChange={(e) => {
                  setMacAddress(e.target.value)
                  if (macError) setMacError(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleMacLookup()
                  }
                }}
                placeholder={t('serverModal.macPlaceholder')}
                disabled={macLookupRunning}
                className="flex-1 h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12px] text-fg-primary placeholder:text-fg-muted disabled:opacity-60"
              />
              <button
                type="button"
                onClick={() => void handleMacLookup()}
                className={`h-8 px-3 rounded-md text-[12.5px] font-medium inline-flex items-center gap-1.5 shrink-0 transition-colors ${
                  macLookupRunning
                    ? 'border border-status-danger-border bg-status-danger-bg text-status-danger-fg hover:opacity-90'
                    : 'border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-fg-primary'
                }`}
              >
                {macLookupRunning ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
                    {t('serverModal.macCancel')}
                  </>
                ) : (
                  <>
                    <Search className="h-3.5 w-3.5 text-accent" strokeWidth={1.75} />
                    {t('serverModal.macLookup')}
                  </>
                )}
              </button>
            </div>

            {macLookupRunning && macProgress && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11.5px] text-fg-secondary">
                  <span className="truncate">{macProgress.message}</span>
                  <span className="font-mono-num shrink-0 ml-2">{macProgress.percent}%</span>
                </div>
                <div className="h-1 w-full rounded-full bg-surface-subtle overflow-hidden">
                  <div
                    className="h-full bg-accent transition-all duration-150"
                    style={{ width: `${Math.min(100, Math.max(5, macProgress.percent))}%` }}
                  />
                </div>
              </div>
            )}

            {macError && !macLookupRunning && (
              <div className="px-2.5 py-1.5 rounded border border-status-warning-border bg-status-warning-bg text-[11.5px] text-status-warning-fg leading-relaxed">
                {macError}
              </div>
            )}

            {macResult && macResult.matches.length > 0 && !macLookupRunning && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11.5px] text-status-success-fg">
                  <span>
                    {t('serverModal.macFoundSummary', {
                      count: macResult.matches.length,
                      source: macResult.fromCache
                        ? t('serverModal.macFromCache')
                        : t('serverModal.macScanned', { count: macResult.scannedHosts }),
                      sec: (macResult.elapsedMs / 1000).toFixed(2)
                    })}
                  </span>
                </div>
                <div className="space-y-1">
                  {macResult.matches.map((m) => (
                    <div
                      key={`${m.ip}-${m.interfaceIndex}`}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border border-status-success-border bg-status-success-bg/60"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <code className="font-mono-num text-[12.5px] font-semibold text-fg-primary selectable">
                          {m.ip}
                        </code>
                        <span className="text-[11px] text-fg-secondary truncate">
                          {m.interfaceAlias ? `${m.interfaceAlias} · ` : ''}
                          {t('serverModal.macInterface', { index: m.interfaceIndex })} · {m.state}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleCopyIp(m.ip)}
                        className="h-6 px-2 rounded border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[11.5px] font-medium text-fg-primary inline-flex items-center gap-1 shrink-0 transition-colors"
                      >
                        {copiedIp === m.ip ? (
                          <>
                            <Check className="h-3 w-3 text-status-success-fg" strokeWidth={2} />
                            {t('common.copied')}
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3 text-fg-secondary" strokeWidth={1.75} />
                            {t('serverModal.macCopyIp')}
                          </>
                        )}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Username + Port + Timeout */}
          <div className="grid grid-cols-12 gap-3">
            <div className="col-span-6">
              <label htmlFor="server-ssh-user" className="block text-[12.5px] font-medium text-fg-primary mb-1">
                {t('serverModal.username')} <span aria-hidden="true" className="text-status-danger-fg">*</span>
              </label>
              <input
                id="server-ssh-user"
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="nvidia"
                required
                className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12.5px] text-fg-primary placeholder:text-fg-muted"
              />
            </div>
            <div className="col-span-3">
              <label htmlFor="server-ssh-port" className="block text-[12.5px] font-medium text-fg-primary mb-1">
                {t('serverModal.port')} <span aria-hidden="true" className="text-status-danger-fg">*</span>
              </label>
              <input
                id="server-ssh-port"
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12.5px] text-fg-primary"
              />
            </div>
            <div className="col-span-3">
              <label className="block text-[12.5px] font-medium text-fg-primary mb-1">
                {t('serverModal.timeout')}
              </label>
              <input
                type="number"
                min={1}
                max={60}
                value={timeoutSec}
                onChange={(e) => setTimeoutSec(e.target.value)}
                className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12.5px] text-fg-primary"
              />
            </div>
          </div>

          {/* Strategy hint bar */}
          <div className="flex items-start gap-2 px-3 py-2 rounded-md bg-accent-soft border border-stroke-default text-[12px] text-fg-secondary leading-relaxed">
            <Info className="h-4 w-4 text-accent shrink-0 mt-0.5" strokeWidth={1.75} />
            <span>{t('serverModal.strategyHint', { sec: timeoutSec || 3 })}</span>
          </div>

          {/* Private Key Path */}
          <div>
            <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-fg-primary mb-1">
              <KeyRound className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
              <label htmlFor="server-ssh-identity-file">{t('serverModal.privateKey')}</label>
              <span id="server-ssh-identity-hint" className="text-fg-muted font-normal">{t('serverModal.privateKeyHint')}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                id="server-ssh-identity-file"
                aria-describedby="server-ssh-identity-hint"
                type="text"
                value={privateKeyPath}
                onChange={(e) => setPrivateKeyPath(e.target.value)}
                placeholder={t('serverModal.privateKeyPlaceholder')}
                className="flex-1 h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12px] text-fg-primary placeholder:text-fg-muted"
              />
              <button
                type="button"
                onClick={handleBrowseKey}
                className="h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[12.5px] text-fg-primary inline-flex items-center gap-1 shrink-0 transition-colors"
              >
                <FolderOpen className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                {t('common.browse')}
              </button>
              {privateKeyPath && (
                <button
                  type="button"
                  onClick={() => setPrivateKeyPath('')}
                  className="h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-subtle text-[12.5px] text-fg-secondary shrink-0 transition-colors"
                >
                  {t('common.clear')}
                </button>
              )}
            </div>
          </div>

          {/* Password */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="flex items-center gap-1.5 text-[12.5px] font-medium text-fg-primary">
                <Lock className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                {t('serverModal.password')}{' '}
                <span className="text-fg-muted font-normal">{t('serverModal.passwordHint')}</span>
              </label>
              {editingServer?.hasSavedPassword && !clearSavedPassword && !password && (
                <span className="text-[11.5px] text-status-success-fg">
                  {t('serverModal.passwordSavedBadge')}
                </span>
              )}
            </div>
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value)
                  if (e.target.value) setClearSavedPassword(false)
                }}
                placeholder={
                  editingServer?.hasSavedPassword && !clearSavedPassword
                    ? t('serverModal.passwordKeepPlaceholder')
                    : t('serverModal.passwordInputPlaceholder')
                }
                className="w-full h-8 pl-2.5 pr-9 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12.5px] text-fg-primary placeholder:text-fg-muted"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-6 w-6 items-center justify-center rounded text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary"
                title={showPassword ? t('serverModal.hidePassword') : t('serverModal.showPassword')}
              >
                {showPassword ? (
                  <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                ) : (
                  <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
              </button>
            </div>

            <div className="mt-2 flex items-center justify-between">
              <label className="inline-flex items-center gap-2 text-[12px] text-fg-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={rememberPassword}
                  onChange={(e) => setRememberPassword(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent-primary)] rounded"
                />
                <span>{t('serverModal.rememberPassword')}</span>
              </label>
              {editingServer?.hasSavedPassword && !clearSavedPassword && (
                <button
                  type="button"
                  onClick={() => {
                    setClearSavedPassword(true)
                    setPassword('')
                  }}
                  className="text-[12px] text-status-danger-fg hover:underline"
                >
                  {t('serverModal.clearSavedPassword')}
                </button>
              )}
              {clearSavedPassword && (
                <span className="text-[11.5px] text-status-warning-fg">
                  {t('serverModal.willClearPassword')}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 bg-surface-base border-t border-stroke-default shrink-0">
          <button type="button" disabled={busy} onClick={handleSync}
            className="mr-auto inline-flex h-8 items-center gap-1.5 rounded-md border border-stroke-strong bg-surface-card px-3 text-[13px] font-medium text-fg-primary hover:bg-surface-card-hover disabled:opacity-50">
            <Upload className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
            {t(syncing ? 'common.processing' : 'sshSync.toUser')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="h-8 px-3.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[13px] font-medium text-fg-primary transition-colors"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={busy}
            className="h-8 px-4 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[13px] font-medium transition-colors disabled:opacity-50"
          >
            {saving ? t('common.saving') : t('serverModal.saveBtn')}
          </button>
        </div>
      </form>
    </div>,
    document.body
  )

  return (
    <>
      {formDialog}
      {importOpen && (
        <SshConfigImportModal servers={servers} onClose={() => setImportOpen(false)}
          onImported={async (imported) => {
            await onImported(imported)
            setImportOpen(false)
            onClose()
          }} />
      )}
      {conflict && (
        <ConfirmDialog open busy={syncing} title={t('sshSync.overwriteTitle')}
          confirmLabel={t('sshSync.overwrite')} variant="warning"
          onConfirm={() => void syncConfig({
            ...conflict.input,
            overwriteExisting: true,
            expectedPath: conflict.path,
            expectedFileVersion: conflict.fileVersion
          })}
          onCancel={() => {
            setConflict(null)
            setErrorMsg(null)
          }}>
          <p className="break-words">
            {t('sshSync.overwriteBody', { host: conflict.input.host, path: conflict.path })}
          </p>
          {errorMsg && (
            <p role="alert" className="rounded-md border border-status-danger-border bg-status-danger-bg p-2 text-status-danger-fg">{errorMsg}</p>
          )}
        </ConfirmDialog>
      )}
    </>
  )
}
