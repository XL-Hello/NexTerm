import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { FolderCog, FolderOpen, Pencil, Plus, Star, Trash2, X } from 'lucide-react'
import type { ActionResult, SaveTerminalPresetInput, TerminalPreset } from '@shared/types'
import { useI18n } from '../i18n'

export interface PresetTarget {
  id: string
  name: string
  kind: 'ssh' | 'local' | 'wsl' | 'adb'
}

interface TerminalPresetsModalProps {
  open: boolean
  targets: PresetTarget[]
  initialTargetId?: string
  allPresets: TerminalPreset[]
  onClose: () => void
  onSavePreset: (input: SaveTerminalPresetInput) => Promise<ActionResult<TerminalPreset>>
  onDeletePreset: (presetId: string) => Promise<ActionResult>
  onSetDefaultPreset: (serverId: string, presetId: string | null) => Promise<void>
}

export function TerminalPresetsModal({
  open,
  targets,
  initialTargetId,
  allPresets,
  onClose,
  onSavePreset,
  onDeletePreset,
  onSetDefaultPreset
}: TerminalPresetsModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [selectedTargetId, setSelectedTargetId] = useState('')
  const [editingId, setEditingId] = useState<string | undefined>(undefined)
  const [name, setName] = useState('')
  const [remotePath, setRemotePath] = useState('')
  const [isDefault, setIsDefault] = useState(false)
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const nextTarget =
      (initialTargetId && targets.some((t) => t.id === initialTargetId)
        ? initialTargetId
        : targets[0]?.id) ?? ''
    setSelectedTargetId(nextTarget)
    setEditingId(undefined)
    setName('')
    setRemotePath('')
    setIsDefault(false)
    setErrorMsg(null)
  }, [open, initialTargetId, targets])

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

  const selectedTarget = useMemo(
    () => targets.find((t) => t.id === selectedTargetId),
    [targets, selectedTargetId]
  )

  const presets = useMemo(
    () => allPresets.filter((p) => p.serverId === selectedTargetId),
    [allPresets, selectedTargetId]
  )

  if (!open) return null

  const startEdit = (preset: TerminalPreset) => {
    setEditingId(preset.id)
    setName(preset.name)
    setRemotePath(preset.remotePath)
    setIsDefault(preset.isDefault)
    setErrorMsg(null)
  }

  const resetForm = () => {
    setEditingId(undefined)
    setName('')
    setRemotePath('')
    setIsDefault(false)
    setErrorMsg(null)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedTargetId) {
      setErrorMsg(t('presets.noTargets'))
      return
    }
    if (!name.trim() || !remotePath.trim()) {
      setErrorMsg(t('presets.errEmpty'))
      return
    }
    setSaving(true)
    setErrorMsg(null)
    try {
      const res = await onSavePreset({
        id: editingId,
        serverId: selectedTargetId,
        name: name.trim(),
        remotePath: remotePath.trim(),
        isDefault
      })
      if (res.ok) {
        resetForm()
      } else {
        setErrorMsg(res.error || t('toast.presetSaveFailed'))
      }
    } finally {
      setSaving(false)
    }
  }

  const handleBrowseLocalDir = async () => {
    try {
      const picked = await window.api.pickLocalPath({
        mode: 'directory',
        title: t('presets.pickLocalTitle'),
        defaultPath: remotePath.trim() || undefined
      })
      if (picked) {
        setRemotePath(picked)
      }
    } catch (err) {
      console.error('Failed to pick local directory:', err)
    }
  }

  const pathLabel =
    selectedTarget?.kind === 'local'
      ? t('presets.pathLocal')
      : selectedTarget?.kind === 'wsl'
        ? t('presets.pathWsl')
        : t('presets.pathSsh')

  const pathPlaceholder =
    selectedTarget?.kind === 'local'
      ? 'D:\\workspace\\project'
      : selectedTarget?.kind === 'wsl'
        ? '/home/user/project'
        : '/home/nvidia/project'

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-[540px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] flex flex-col rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-stroke-default shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-accent-soft text-accent border border-stroke-default">
              <FolderCog className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <h2 className="text-[14px] font-semibold text-fg-primary">{t('presets.title')}</h2>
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

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* Target Selector */}
          <div>
            <label className="block text-[12px] font-medium text-fg-secondary mb-1">
              {t('presets.targetLabel')}
            </label>
            <select
              value={selectedTargetId}
              onChange={(e) => {
                setSelectedTargetId(e.target.value)
                resetForm()
              }}
              className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[13px] text-fg-primary"
            >
              {targets.length === 0 && <option value="">{t('presets.noTargets')}</option>}
              {targets.map((target) => {
                const badge =
                  target.kind === 'ssh'
                    ? `[${t('devices.sshBadge')}]`
                    : target.kind === 'wsl'
                      ? `[${t('devices.wslBadge')}]`
                      : target.kind === 'adb' ? '[ADB]' : `[${t('devices.localBadge')}]`
                return (
                  <option key={target.id} value={target.id}>
                    {badge} {target.name}
                  </option>
                )
              })}
            </select>
          </div>

          {/* Existing Presets List */}
          <div className="space-y-1.5">
            <div className="text-[12px] font-medium text-fg-secondary">
              {t('presets.savedListHint')}
            </div>
            {presets.length === 0 ? (
              <div className="py-5 px-3 rounded-md border border-dashed border-stroke-strong text-center text-[12.5px] text-fg-muted">
                {selectedTarget?.kind === 'local'
                  ? t('presets.emptyLocal')
                  : t('presets.emptyRemote')}
              </div>
            ) : (
              <div className="divide-y divide-stroke-default rounded-md border border-stroke-default overflow-hidden">
                {presets.map((preset) => (
                  <div
                    key={preset.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 bg-surface-card hover:bg-surface-card-hover transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[13px] font-medium text-fg-primary truncate">
                          {preset.name}
                        </span>
                        {preset.isDefault && (
                          <span className="px-1.5 py-0.2 rounded text-[10.5px] font-medium bg-status-warning-bg text-status-warning-fg border border-status-warning-border">
                            ★ {t('common.default')}
                          </span>
                        )}
                      </div>
                      <div className="font-mono-num text-[11.5px] text-fg-secondary truncate">
                        {preset.remotePath}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() =>
                          void onSetDefaultPreset(
                            selectedTargetId,
                            preset.isDefault ? null : preset.id
                          )
                        }
                        title={preset.isDefault ? t('presets.unsetDefault') : t('presets.setDefault')}
                        className={`inline-flex h-7 w-7 items-center justify-center rounded transition-colors ${
                          preset.isDefault
                            ? 'text-status-warning-fg bg-status-warning-bg'
                            : 'text-fg-muted hover:bg-surface-subtle hover:text-fg-primary'
                        }`}
                      >
                        <Star
                          className="h-3.5 w-3.5"
                          strokeWidth={1.75}
                          fill={preset.isDefault ? 'currentColor' : 'none'}
                        />
                      </button>
                      <button
                        type="button"
                        onClick={() => startEdit(preset)}
                        title={t('common.edit')}
                        className="inline-flex h-7 w-7 items-center justify-center rounded text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
                      >
                        <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (editingId === preset.id) resetForm()
                          void onDeletePreset(preset.id)
                        }}
                        title={t('common.delete')}
                        className="inline-flex h-7 w-7 items-center justify-center rounded text-fg-secondary hover:bg-status-danger-bg hover:text-status-danger-fg transition-colors"
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Add / Edit Form */}
          <form
            onSubmit={handleSubmit}
            className="p-3.5 rounded-md border border-stroke-default bg-surface-base space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-[12.5px] font-semibold text-fg-primary">
                {editingId ? t('presets.editPreset') : t('presets.addPreset')}
              </span>
              {editingId && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="text-[12px] text-accent hover:underline"
                >
                  {t('presets.cancelEdit')}
                </button>
              )}
            </div>

            {errorMsg && (
              <div className="px-2.5 py-1.5 rounded border border-status-danger-border bg-status-danger-bg text-[12px] text-status-danger-fg">
                {errorMsg}
              </div>
            )}

            <div className="grid grid-cols-12 gap-2.5">
              <div className="col-span-4">
                <label className="block text-[12px] text-fg-secondary mb-1">
                  {t('presets.nameLabel')}
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('presets.namePlaceholder')}
                  className="w-full h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[12.5px] text-fg-primary placeholder:text-fg-muted"
                />
              </div>
              <div className="col-span-8">
                <label className="block text-[12px] text-fg-secondary mb-1">{pathLabel}</label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={remotePath}
                    onChange={(e) => setRemotePath(e.target.value)}
                    placeholder={pathPlaceholder}
                    className="flex-1 min-w-0 h-8 px-2.5 rounded-md border border-stroke-strong bg-surface-card font-mono-num text-[12px] text-fg-primary placeholder:text-fg-muted"
                  />
                  {selectedTarget?.kind === 'local' && (
                    <button
                      type="button"
                      onClick={() => void handleBrowseLocalDir()}
                      className="h-8 px-2.5 shrink-0 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[12px] text-fg-primary inline-flex items-center gap-1 transition-colors"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                      <span>{t('common.browse')}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between">
              <label className="inline-flex items-center gap-2 text-[12px] text-fg-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={isDefault}
                  onChange={(e) => setIsDefault(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent-primary)] rounded"
                />
                <span>{t('presets.defaultCheck')}</span>
              </label>

              <button
                type="submit"
                disabled={saving || !selectedTargetId}
                className="h-7 px-3 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[12px] font-medium inline-flex items-center gap-1 transition-colors disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                {editingId ? t('presets.updateBtn') : t('presets.addBtn')}
              </button>
            </div>
          </form>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end px-5 py-3 bg-surface-base border-t border-stroke-default shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="h-8 px-4 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[13px] font-medium text-fg-primary transition-colors"
          >
            {t('common.done')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
