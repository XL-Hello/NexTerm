import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  ArrowRight,
  Clock,
  Copy,
  FolderOpen,
  FolderSync,
  ShieldAlert,
  X
} from 'lucide-react'
import type {
  ActionResult,
  SaveSyncItemInput,
  ServerProfile,
  SyncDirection,
  SyncItem,
  SyncMode
} from '@shared/types'
import { getServerDisplayName, validateSyncItemSafety } from '@shared/pathSafety'
import { useI18n } from '../i18n'

interface SyncItemModalProps {
  open: boolean
  servers: ServerProfile[]
  defaultServerId?: string
  editingItem?: SyncItem | null
  onClose: () => void
  onSave: (input: SaveSyncItemInput) => Promise<ActionResult<SyncItem>>
}

export function SyncItemModal({
  open,
  servers,
  defaultServerId,
  editingItem,
  onClose,
  onSave
}: SyncItemModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [targetServerId, setTargetServerId] = useState('')
  const [name, setName] = useState('')
  const [direction, setDirection] = useState<SyncDirection>('remote-to-local')
  const [mode, setMode] = useState<SyncMode>('copy')
  const [intervalSec, setIntervalSec] = useState('30')
  const [remotePath, setRemotePath] = useState('')
  const [localPath, setLocalPath] = useState('')
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setErrorMsg(null)
    if (editingItem) {
      setTargetServerId(editingItem.serverId)
      setName(editingItem.name ?? '')
      setDirection(editingItem.direction)
      setMode(editingItem.mode)
      setIntervalSec(String(editingItem.intervalSec))
      setRemotePath(editingItem.remotePath)
      setLocalPath(editingItem.localPath)
    } else {
      const initialServer =
        (defaultServerId && servers.some((s) => s.id === defaultServerId)
          ? defaultServerId
          : servers[0]?.id) ?? ''
      setTargetServerId(initialServer)
      setName('')
      setDirection('remote-to-local')
      setMode('copy')
      setIntervalSec('30')
      setRemotePath('')
      setLocalPath('')
    }
  }, [open, editingItem, defaultServerId, servers])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, saving, onClose])

  const safetyCheck = useMemo(() => {
    if (!remotePath.trim() || !localPath.trim()) {
      return { blocked: false as const, reason: undefined }
    }
    return validateSyncItemSafety({ direction, mode, remotePath, localPath })
  }, [direction, mode, remotePath, localPath])

  if (!open) return null

  const handlePickLocal = async () => {
    const picked = await window.api.pickLocalPath({
      mode: 'directory',
      title: t('syncModal.pickLocalTitle'),
      defaultPath: localPath || undefined
    })
    if (picked) setLocalPath(picked)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmedRemote = remotePath.trim()
    const trimmedLocal = localPath.trim()
    const intervalNum = Number(intervalSec)

    if (!targetServerId) {
      setErrorMsg(t('syncModal.errSelectDevice'))
      return
    }
    if (!trimmedRemote || !trimmedLocal) {
      setErrorMsg(t('syncModal.errPathsEmpty'))
      return
    }
    if (!Number.isFinite(intervalNum) || intervalNum < 3 || intervalNum > 86400) {
      setErrorMsg(t('syncModal.errInterval'))
      return
    }
    const finalSafety = validateSyncItemSafety({
      direction,
      mode,
      remotePath: trimmedRemote,
      localPath: trimmedLocal
    })
    if (finalSafety.blocked) {
      setErrorMsg(finalSafety.reason || t('syncModal.highRiskTitle'))
      return
    }

    setSaving(true)
    setErrorMsg(null)
    try {
      const res = await onSave({
        id: editingItem?.id,
        serverId: targetServerId,
        name: name.trim() || undefined,
        remotePath: trimmedRemote,
        localPath: trimmedLocal,
        direction,
        mode,
        intervalSec: Math.round(intervalNum)
      })
      if (res.ok) {
        onClose()
      } else {
        setErrorMsg(res.error || t('toast.syncSaveFailed'))
      }
    } finally {
      setSaving(false)
    }
  }

  const intervalPresets = [
    { label: '10s', value: 10 },
    { label: '30s', value: 30 },
    { label: '60s', value: 60 },
    { label: t('syncModal.min5'), value: 300 }
  ]

  const remoteRole = direction === 'remote-to-local' ? 'SRC' : 'DST'
  const localRole = direction === 'remote-to-local' ? 'DST' : 'SRC'

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose()
      }}
    >
      <form
        onSubmit={handleSubmit}
        role="dialog"
        aria-modal="true"
        className="w-[560px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] flex flex-col rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-stroke-default shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-accent-soft text-accent border border-stroke-default">
              <FolderSync className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <h2 className="text-[14px] font-semibold text-fg-primary">
              {editingItem ? t('syncModal.editTitle') : t('syncModal.addTitle')}
            </h2>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {errorMsg && (
            <div className="px-3 py-2 rounded-md border border-status-danger-border bg-status-danger-bg text-[12.5px] text-status-danger-fg">
              {errorMsg}
            </div>
          )}

          {/* Target SSH Device */}
          <div>
            <label className="block text-[12.5px] font-medium text-fg-primary mb-1">
              {t('syncModal.targetDevice')} <span className="text-status-danger-fg">*</span>
            </label>
            <select
              value={targetServerId}
              onChange={(e) => setTargetServerId(e.target.value)}
              required
              className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[13px] text-fg-primary"
            >
              {servers.length === 0 && <option value="">{t('presets.noTargets')}</option>}
              {servers.map((srv) => (
                <option key={srv.id} value={srv.id}>
                  {getServerDisplayName(srv)} ({srv.username}@{srv.primaryHost}:{srv.port})
                </option>
              ))}
            </select>
          </div>

          {/* Name */}
          <div>
            <label className="block text-[12.5px] font-medium text-fg-primary mb-1">
              {t('syncModal.remark')}{' '}
              <span className="text-fg-muted font-normal">{t('syncModal.remarkHint')}</span>
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('syncModal.remarkPlaceholder')}
              className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[13px] text-fg-primary placeholder:text-fg-muted"
            />
          </div>

          {/* Direction */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[12.5px] font-medium text-fg-primary">
                {t('syncModal.direction')} <span className="text-status-danger-fg">*</span>
              </label>
              <span className="text-[11.5px] text-fg-muted">{t('syncModal.directionHint')}</span>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setDirection('remote-to-local')}
                className={`h-9 px-3 rounded-md border text-[13px] font-medium flex items-center justify-center gap-2 transition-colors ${
                  direction === 'remote-to-local'
                    ? 'border-accent bg-accent-soft text-accent'
                    : 'border-stroke-strong bg-surface-card text-fg-secondary hover:bg-surface-card-hover'
                }`}
              >
                <span>{t('sync.remote')}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
                <span>{t('sync.local')}</span>
              </button>
              <button
                type="button"
                onClick={() => setDirection('local-to-remote')}
                className={`h-9 px-3 rounded-md border text-[13px] font-medium flex items-center justify-center gap-2 transition-colors ${
                  direction === 'local-to-remote'
                    ? 'border-accent bg-accent-soft text-accent'
                    : 'border-stroke-strong bg-surface-card text-fg-secondary hover:bg-surface-card-hover'
                }`}
              >
                <span>{t('sync.local')}</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
                <span>{t('sync.remote')}</span>
              </button>
            </div>
          </div>

          {/* Sync Mode */}
          <div>
            <label className="block text-[12.5px] font-medium text-fg-primary mb-1.5">
              {t('syncModal.mode')} <span className="text-status-danger-fg">*</span>
            </label>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setMode('copy')}
                className={`p-3 rounded-md border text-left transition-colors ${
                  mode === 'copy'
                    ? 'border-accent bg-accent-soft'
                    : 'border-stroke-strong bg-surface-card hover:bg-surface-card-hover'
                }`}
              >
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-fg-primary">
                  <Copy className="h-3.5 w-3.5 text-accent" strokeWidth={1.75} />
                  {t('syncModal.copyCardTitle')}
                </div>
                <p className="mt-1 text-[11.5px] text-fg-secondary leading-snug">
                  {t('syncModal.copyCardDesc')}
                </p>
              </button>

              <button
                type="button"
                onClick={() => setMode('mirror')}
                className={`p-3 rounded-md border text-left transition-colors ${
                  mode === 'mirror'
                    ? 'border-status-warning-border bg-status-warning-bg'
                    : 'border-stroke-strong bg-surface-card hover:bg-surface-card-hover'
                }`}
              >
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-status-warning-fg">
                  <AlertTriangle className="h-3.5 w-3.5" strokeWidth={1.75} />
                  {t('syncModal.mirrorCardTitle')}
                </div>
                <p className="mt-1 text-[11.5px] text-fg-secondary leading-snug">
                  {t('syncModal.mirrorCardDesc')}
                </p>
              </button>
            </div>
          </div>

          {/* Continuous Polling Interval */}
          <div>
            <label className="flex items-center gap-1.5 text-[12.5px] font-medium text-fg-primary mb-1.5">
              <Clock className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
              {t('syncModal.pollingInterval')}
            </label>
            <div className="flex items-center gap-2 flex-wrap">
              {intervalPresets.map((preset) => {
                const active = Number(intervalSec) === preset.value
                return (
                  <button
                    key={preset.value}
                    type="button"
                    onClick={() => setIntervalSec(String(preset.value))}
                    className={`h-8 px-3 rounded-md border text-[12.5px] font-mono-num transition-colors ${
                      active
                        ? 'border-accent bg-accent-soft text-accent font-medium'
                        : 'border-stroke-strong bg-surface-card text-fg-secondary hover:bg-surface-card-hover'
                    }`}
                  >
                    {preset.label}
                  </button>
                )
              })}
              <div className="flex items-center gap-1.5 ml-auto">
                <span className="text-[12px] text-fg-secondary">{t('syncModal.custom')}</span>
                <input
                  type="number"
                  min={3}
                  max={86400}
                  value={intervalSec}
                  onChange={(e) => setIntervalSec(e.target.value)}
                  className="w-20 h-8 px-2 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12.5px] text-fg-primary"
                />
                <span className="text-[12px] text-fg-secondary">{t('syncModal.seconds')}</span>
              </div>
            </div>
          </div>

          {/* Remote Path */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[12.5px] font-medium text-fg-primary">
                {t('syncModal.remotePath')} <span className="text-status-danger-fg">*</span>
              </label>
              <span
                className={`px-1.5 py-0.5 rounded font-mono-num text-[10.5px] font-semibold border ${
                  remoteRole === 'SRC'
                    ? 'bg-accent-soft text-accent border-stroke-default'
                    : mode === 'mirror'
                      ? 'bg-status-warning-bg text-status-warning-fg border-status-warning-border'
                      : 'bg-surface-subtle text-fg-secondary border-stroke-default'
                }`}
              >
                {remoteRole}
              </span>
            </div>
            <input
              type="text"
              value={remotePath}
              onChange={(e) => setRemotePath(e.target.value)}
              placeholder="/home/nvidia/project/output"
              required
              className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12.5px] text-fg-primary placeholder:text-fg-muted"
            />
          </div>

          {/* Local Path */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[12.5px] font-medium text-fg-primary">
                {t('syncModal.localPath')} <span className="text-status-danger-fg">*</span>
              </label>
              <span
                className={`px-1.5 py-0.5 rounded font-mono-num text-[10.5px] font-semibold border ${
                  localRole === 'SRC'
                    ? 'bg-accent-soft text-accent border-stroke-default'
                    : mode === 'mirror'
                      ? 'bg-status-warning-bg text-status-warning-fg border-status-warning-border'
                      : 'bg-surface-subtle text-fg-secondary border-stroke-default'
                }`}
              >
                {localRole}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={localPath}
                onChange={(e) => setLocalPath(e.target.value)}
                placeholder="D:\workspace\project\output"
                required
                className="flex-1 h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12.5px] text-fg-primary placeholder:text-fg-muted"
              />
              <button
                type="button"
                onClick={handlePickLocal}
                className="h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[12.5px] text-fg-primary inline-flex items-center gap-1 shrink-0 transition-colors"
              >
                <FolderOpen className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                {t('common.browse')}
              </button>
            </div>
          </div>

          {/* Real-time High-Risk Mirror Path Hard Block */}
          {safetyCheck.blocked && (
            <div className="flex items-start gap-2.5 px-3 py-2.5 rounded-md border border-status-danger-border bg-status-danger-bg text-[12.5px] text-status-danger-fg">
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" strokeWidth={1.75} />
              <div>
                <div className="font-semibold">{t('syncModal.highRiskTitle')}</div>
                <div className="mt-0.5">{safetyCheck.reason}</div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 bg-surface-base border-t border-stroke-default shrink-0">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="h-8 px-3.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[13px] font-medium text-fg-primary transition-colors"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={saving || safetyCheck.blocked || !targetServerId}
            className="h-8 px-4 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[13px] font-medium transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {saving ? t('common.saving') : t('syncModal.saveBtn')}
          </button>
        </div>
      </form>
    </div>,
    document.body
  )
}
