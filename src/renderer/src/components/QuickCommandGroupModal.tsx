import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { FolderPlus, Globe, Server, X } from 'lucide-react'
import type {
  ActionResult,
  QuickCommandEnvType,
  QuickCommandGroup,
  QuickCommandScope,
  SaveQuickCommandGroupInput
} from '@shared/types'
import { DEFAULT_QUICK_COMMAND_GROUP_ID } from '@shared/quickCommandUtils'
import { useI18n } from '../i18n'

interface QuickCommandGroupModalProps {
  open: boolean
  editingGroup: QuickCommandGroup | null
  selectedServerId?: string
  onClose: () => void
  onSave: (input: SaveQuickCommandGroupInput) => Promise<ActionResult<QuickCommandGroup>>
}

export function QuickCommandGroupModal({
  open,
  editingGroup,
  selectedServerId,
  onClose,
  onSave
}: QuickCommandGroupModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [scope, setScope] = useState<QuickCommandScope>('global')
  const [envType, setEnvType] = useState<QuickCommandEnvType>('all')
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const isDefaultGroup = editingGroup?.id === DEFAULT_QUICK_COMMAND_GROUP_ID

  useEffect(() => {
    if (!open) return
    if (editingGroup) {
      setName(editingGroup.name)
      setScope(editingGroup.scope)
      setEnvType(editingGroup.envType ?? 'all')
    } else {
      setName('')
      setScope('global')
      setEnvType('all')
    }
    setErrorMsg(null)
  }, [open, editingGroup])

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

  if (!open) return null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) {
      setErrorMsg(t('qcmdGroupModal.errName'))
      return
    }
    if (scope === 'server' && !selectedServerId && !editingGroup?.serverId) {
      setErrorMsg(t('qcmdGroupModal.errNoServer'))
      return
    }

    setSaving(true)
    setErrorMsg(null)
    try {
      const res = await onSave({
        id: editingGroup?.id,
        name: name.trim(),
        scope: isDefaultGroup ? 'global' : scope,
        serverId:
          scope === 'server' && !isDefaultGroup
            ? editingGroup?.serverId ?? selectedServerId
            : undefined,
        envType
      })
      if (res.ok) {
        onClose()
      } else {
        setErrorMsg(res.error || t('toast.groupSaveFailed'))
      }
    } finally {
      setSaving(false)
    }
  }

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
        className="w-[440px] max-w-[calc(100vw-32px)] rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-stroke-default">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-accent-soft text-accent border border-stroke-default">
              <FolderPlus className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <h2 className="text-[14px] font-semibold text-fg-primary">
              {editingGroup ? t('qcmdGroupModal.editTitle') : t('qcmdGroupModal.addTitle')}
            </h2>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors disabled:opacity-40"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Body */}
        <form id="quick-cmd-group-form" onSubmit={handleSubmit} className="px-5 py-4 space-y-4">
          {errorMsg && (
            <div className="px-3 py-2 rounded-md border border-status-danger-border bg-status-danger-bg text-[12.5px] text-status-danger-fg">
              {errorMsg}
            </div>
          )}

          <div>
            <label className="block text-[12.5px] font-medium text-fg-primary mb-1">
              {t('qcmdGroupModal.name')} <span className="text-status-danger-fg">*</span>
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('qcmdGroupModal.namePlaceholder')}
              autoFocus
              className="w-full h-8.5 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[13px] text-fg-primary placeholder:text-fg-muted"
            />
          </div>

          <div>
            <div className="text-[12.5px] font-medium text-fg-primary mb-1.5">
              {t('qcmdGroupModal.scope')}
              {isDefaultGroup && (
                <span className="ml-1.5 text-[11.5px] font-normal text-fg-muted">
                  {t('qcmdGroupModal.defaultFixed')}
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={isDefaultGroup}
                onClick={() => setScope('global')}
                className={`p-2.5 rounded-md border text-left transition-colors ${
                  scope === 'global'
                    ? 'border-accent bg-accent-soft text-fg-primary'
                    : 'border-stroke-default bg-surface-base text-fg-secondary hover:bg-surface-subtle'
                } disabled:opacity-60 disabled:cursor-not-allowed`}
              >
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                  <Globe className="h-3.5 w-3.5 text-accent" strokeWidth={1.75} />
                  <span>{t('qcmdGroupModal.scopeGlobalTitle')}</span>
                </div>
                <p className="mt-1 text-[11px] text-fg-secondary leading-snug">
                  {t('qcmdGroupModal.scopeGlobalDesc')}
                </p>
              </button>

              <button
                type="button"
                disabled={isDefaultGroup || !selectedServerId}
                onClick={() => setScope('server')}
                className={`p-2.5 rounded-md border text-left transition-colors ${
                  scope === 'server'
                    ? 'border-accent bg-accent-soft text-fg-primary'
                    : 'border-stroke-default bg-surface-base text-fg-secondary hover:bg-surface-subtle'
                } disabled:opacity-50 disabled:cursor-not-allowed`}
              >
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                  <Server className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                  <span>{t('qcmdGroupModal.scopeServerTitle')}</span>
                </div>
                <p className="mt-1 text-[11px] text-fg-secondary leading-snug">
                  {t('qcmdGroupModal.scopeServerDesc')}
                </p>
              </button>
            </div>
          </div>

          <div>
            <div className="text-[12.5px] font-medium text-fg-primary mb-1.5">
              {t('qcmdGroupModal.envType')}
            </div>
            <div className="grid grid-cols-4 gap-1 p-1 rounded-md bg-surface-base border border-stroke-default">
              {(
                [
                  { id: 'all', label: t('qcmd.envAll') },
                  { id: 'ssh', label: t('qcmd.envSsh') },
                  { id: 'local', label: t('qcmd.envLocal') },
                  { id: 'wsl', label: t('qcmd.envWsl') },
                  { id: 'adb', label: t('qcmd.envAdb') }
                ] as const
              ).map((opt) => {
                const active = envType === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setEnvType(opt.id)}
                    className={`h-7 rounded text-[12px] font-medium transition-colors ${
                      active
                        ? 'bg-accent text-accent-fg shadow-fluent-card'
                        : 'text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary'
                    }`}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
            <p className="mt-1 text-[11px] text-fg-muted">{t('qcmdGroupModal.envTypeHint')}</p>
          </div>
        </form>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 bg-surface-base border-t border-stroke-default">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="h-8 px-3.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[13px] font-medium text-fg-primary transition-colors disabled:opacity-40"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            form="quick-cmd-group-form"
            disabled={saving}
            className="h-8 px-4 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[13px] font-medium transition-colors disabled:opacity-40"
          >
            {saving
              ? t('common.saving')
              : editingGroup
                ? t('common.save')
                : t('qcmdGroupModal.createBtn')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
