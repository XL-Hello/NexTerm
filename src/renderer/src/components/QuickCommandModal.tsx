import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Globe, Server, X, Zap } from 'lucide-react'
import type {
  ActionResult,
  QuickCommandEnvType,
  QuickCommandGroup,
  QuickCommandItem,
  SaveQuickCommandItemInput
} from '@shared/types'
import { DEFAULT_QUICK_COMMAND_GROUP_ID } from '@shared/quickCommandUtils'
import { useI18n } from '../i18n'

interface QuickCommandModalProps {
  open: boolean
  editingItem: QuickCommandItem | null
  groups: QuickCommandGroup[]
  defaultGroupId?: string
  initialCommand?: string
  onClose: () => void
  onSave: (input: SaveQuickCommandItemInput) => Promise<ActionResult<QuickCommandItem>>
}

export function QuickCommandModal({
  open,
  editingItem,
  groups,
  defaultGroupId,
  initialCommand,
  onClose,
  onSave
}: QuickCommandModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [groupId, setGroupId] = useState('')
  const [command, setCommand] = useState('')
  const [environment, setEnvironment] = useState<QuickCommandEnvType | ''>('')
  const [confirmBeforeRun, setConfirmBeforeRun] = useState(false)
  const [description, setDescription] = useState('')
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const globalGroups = useMemo(() => groups.filter((g) => g.scope === 'global'), [groups])
  const serverGroups = useMemo(() => groups.filter((g) => g.scope === 'server'), [groups])

  useEffect(() => {
    if (!open) return
    if (editingItem) {
      setName(editingItem.name)
      setGroupId(editingItem.groupId)
      setCommand(editingItem.command)
      setEnvironment(editingItem.envType ?? '')
      setConfirmBeforeRun(editingItem.confirmBeforeRun)
      setDescription(editingItem.description ?? '')
    } else {
      setName('')
      const fallbackGroup =
        (defaultGroupId && groups.some((g) => g.id === defaultGroupId) && defaultGroupId) ||
        groups.find((g) => g.id === DEFAULT_QUICK_COMMAND_GROUP_ID)?.id ||
        groups[0]?.id ||
        ''
      setGroupId(fallbackGroup)
      setCommand(initialCommand ?? '')
      setEnvironment('')
      setConfirmBeforeRun(false)
      setDescription('')
    }
    setErrorMsg(null)
  }, [open, editingItem, defaultGroupId, initialCommand, groups])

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

  const selectedGroup = groups.find((g) => g.id === groupId)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) {
      setErrorMsg(t('qcmdModal.errName'))
      return
    }
    if (!groupId) {
      setErrorMsg(t('qcmdModal.errGroup'))
      return
    }
    if (!command.trim()) {
      setErrorMsg(t('qcmdModal.errContent'))
      return
    }

    setSaving(true)
    setErrorMsg(null)
    try {
      const res = await onSave({
        id: editingItem?.id,
        groupId,
        name: name.trim(),
        command,
        confirmBeforeRun,
        envType: environment || null,
        description: description.trim() || undefined
      })
      if (res.ok) {
        onClose()
      } else {
        setErrorMsg(res.error || t('toast.cmdSaveFailed'))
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
        className="w-[540px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] flex flex-col rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-stroke-default shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-accent-soft text-accent border border-stroke-default">
              <Zap className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <h2 className="text-[14px] font-semibold text-fg-primary">
              {editingItem ? t('qcmdModal.editTitle') : t('qcmdModal.addTitle')}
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

        {/* Form Body */}
        <form id="quick-cmd-form" onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-5 py-4 space-y-3.5">
          {errorMsg && (
            <div className="px-3 py-2 rounded-md border border-status-danger-border bg-status-danger-bg text-[12.5px] text-status-danger-fg">
              {errorMsg}
            </div>
          )}

          <div>
            <label className="block text-[12.5px] font-medium text-fg-primary mb-1">
              {t('qcmdModal.name')} <span className="text-status-danger-fg">*</span>
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('qcmdModal.namePlaceholder')}
              autoFocus
              className="w-full h-8.5 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[13px] text-fg-primary placeholder:text-fg-muted"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[12.5px] font-medium text-fg-primary">
                {t('qcmdModal.group')} <span className="text-status-danger-fg">*</span>
              </label>
              {selectedGroup && (
                <span
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border ${
                    selectedGroup.scope === 'global'
                      ? 'bg-accent-soft text-accent border-stroke-default'
                      : 'bg-surface-subtle text-fg-secondary border-stroke-default'
                  }`}
                >
                  {selectedGroup.scope === 'global' ? (
                    <>
                      <Globe className="h-3 w-3" strokeWidth={1.75} />
                      {t('qcmdGroupModal.scopeGlobalTitle')}
                    </>
                  ) : (
                    <>
                      <Server className="h-3 w-3" strokeWidth={1.75} />
                      {t('qcmdGroupModal.scopeServerTitle')}
                    </>
                  )}
                </span>
              )}
            </div>
            <select
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              className="w-full h-8.5 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[13px] text-fg-primary"
            >
              {globalGroups.length > 0 && (
                <optgroup label={t('qcmdModal.globalGroups')}>
                  {globalGroups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {serverGroups.length > 0 && (
                <optgroup label={t('qcmdModal.serverGroups')}>
                  {serverGroups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <p className="mt-1 text-[11.5px] text-fg-muted">{t('qcmdModal.scopeHint')}</p>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[12.5px] font-medium text-fg-primary">
                {t('qcmdModal.content')} <span className="text-status-danger-fg">*</span>
              </label>
              <span className="text-[11px] text-fg-muted">{t('qcmdModal.contentHint')}</span>
            </div>
            <textarea
              rows={5}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder={'nvidia-smi\ndf -h'}
              spellCheck={false}
              className="w-full px-2.5 py-2 rounded-md border border-stroke-strong bg-surface-console font-mono-num text-[12.5px] leading-relaxed text-fg-primary placeholder:text-fg-muted resize-y"
            />
          </div>

          <label className="block text-[12.5px] text-fg-primary">
            {t('qcmdGroupModal.envType')}
            <select value={environment} onChange={(event) => setEnvironment(event.target.value as QuickCommandEnvType | '')}
              className="block w-full h-8 mt-1 px-2 rounded-md border border-stroke-strong bg-surface-card">
              <option value="">{t('qcmd.envInherit')}</option>
              <option value="all">{t('qcmd.envAll')}</option>
              <option value="adb">ADB</option>
              <option value="ssh">{t('qcmd.envSsh')}</option>
              <option value="local">{t('qcmd.envLocal')}</option>
              <option value="wsl">{t('qcmd.envWsl')}</option>
            </select>
          </label>

          <label className="flex items-start gap-2.5 p-2.5 rounded-md border border-stroke-default bg-surface-base cursor-pointer hover:bg-surface-subtle transition-colors">
            <input
              type="checkbox"
              checked={confirmBeforeRun}
              onChange={(e) => setConfirmBeforeRun(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-[var(--accent-primary)] rounded shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-fg-primary">
                <AlertTriangle
                  className="h-3.5 w-3.5 text-status-warning-fg shrink-0"
                  strokeWidth={1.75}
                />
                <span>{t('qcmdModal.confirmRun')}</span>
              </div>
              <p className="text-[11.5px] text-fg-secondary mt-0.5">
                {t('qcmdModal.confirmRunDesc')}
              </p>
            </div>
          </label>

          <div>
            <label className="block text-[12.5px] font-medium text-fg-primary mb-1">
              {t('qcmdModal.desc')}{' '}
              <span className="text-fg-muted font-normal">({t('common.optional')})</span>
            </label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('qcmdModal.descPlaceholder')}
              className="w-full h-8.5 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[12.5px] text-fg-primary placeholder:text-fg-muted"
            />
          </div>
        </form>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 bg-surface-base border-t border-stroke-default shrink-0">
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
            form="quick-cmd-form"
            disabled={saving}
            className="h-8 px-4 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[13px] font-medium transition-colors disabled:opacity-40"
          >
            {saving
              ? t('common.saving')
              : editingItem
                ? t('qcmdModal.saveChanges')
                : t('qcmdModal.addBtn')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
