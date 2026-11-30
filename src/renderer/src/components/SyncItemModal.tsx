import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeftRight, FolderSync, X } from 'lucide-react'
import type { ActionResult, AdbStatus, SaveSyncItemInput, ServerProfile, SyncEndpoint, SyncItem, SyncMode } from '@shared/types'
import { getServerDisplayName, getSyncEndpoints, validateSyncItemSafety } from '@shared/pathSafety'
import { useI18n } from '../i18n'

interface SyncItemModalProps {
  open: boolean
  servers: ServerProfile[]
  adb: AdbStatus
  defaultServerId?: string
  editingItem?: SyncItem | null
  onClose: () => void
  onSave: (input: SaveSyncItemInput) => Promise<ActionResult<SyncItem>>
}

const fieldClass = 'h-8 px-2 rounded-md border border-stroke-strong bg-surface-card text-[12px] text-fg-primary'
const emptyLocal = (): SyncEndpoint => ({ kind: 'local', path: '' })

function EndpointFields({ label, endpoint, servers, adb, onChange }: {
  label: string
  endpoint: SyncEndpoint
  servers: ServerProfile[]
  adb: AdbStatus
  onChange: (endpoint: SyncEndpoint) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const deviceId = endpoint.kind === 'local' ? '' : endpoint.deviceId
  const adbIds = new Set(adb.devices.map(({ serial }) => serial))
  if (endpoint.kind === 'adb' && deviceId) adbIds.add(deviceId)
  const pick = async (mode: 'file' | 'directory') => {
    const path = await window.api.pickLocalPath({ mode, title: label, defaultPath: endpoint.path || undefined })
    if (path) onChange({ kind: 'local', path })
  }

  return (
    <fieldset className="min-w-0 rounded-md border border-stroke-default px-3 pb-3 space-y-2">
      <legend className="px-1 text-[12px] font-medium text-fg-primary">{label}</legend>
      <select aria-label={`${label} · ${t('syncModal.deviceType')}`} className={'w-full ' + fieldClass} value={endpoint.kind}
        onChange={(event) => {
          const kind = event.target.value as SyncEndpoint['kind']
          if (kind === 'local') onChange(emptyLocal())
          else if (kind === 'ssh') onChange({ kind, deviceId: servers[0]?.id ?? '', path: '' })
          else onChange({ kind, deviceId: adb.devices.find(({ state }) => state === 'device')?.serial ?? '', path: '' })
        }}>
        <option value="local">{t('sync.local')}</option>
        <option value="ssh">SSH</option>
        <option value="adb">ADB</option>
      </select>
      {endpoint.kind === 'ssh' && (
        <select aria-label={`${label} · SSH`} required className={'w-full ' + fieldClass} value={deviceId}
          onChange={(event) => onChange({ ...endpoint, deviceId: event.target.value })}>
          <option value="">{t('syncModal.selectDevice')}</option>
          {servers.map((server) => <option key={server.id} value={server.id}>{getServerDisplayName(server)}</option>)}
          {deviceId && !servers.some(({ id }) => id === deviceId) && <option value={deviceId}>{deviceId}</option>}
        </select>
      )}
      {endpoint.kind === 'adb' && (
        <select aria-label={`${label} · ADB`} required className={'w-full ' + fieldClass} value={deviceId}
          onChange={(event) => onChange({ ...endpoint, deviceId: event.target.value })}>
          <option value="">{t('syncModal.selectDevice')}</option>
          {[...adbIds].map((id) => (
            <option key={id} value={id}>
              {id} {adb.executable && adb.devices.some(({ serial, state }) => serial === id && state === 'device')
                ? '' : `(${t('adb.offline')})`}
            </option>
          ))}
        </select>
      )}
      <label className="block text-[11.5px] text-fg-secondary">
        {t(endpoint.kind === 'local' ? 'syncModal.localPath' : 'syncModal.remotePath')}
        <input value={endpoint.path} required className={'block mt-1 w-full font-mono-num ' + fieldClass}
          onChange={(event) => onChange({ ...endpoint, path: event.target.value })}
          placeholder={endpoint.kind === 'local' ? 'C:\\work\\data' : '/path/data'} />
      </label>
      {endpoint.kind === 'local' && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={fieldClass} onClick={() => void pick('file')}>{t('syncModal.pickFile')}</button>
          <button type="button" className={fieldClass} onClick={() => void pick('directory')}>{t('syncModal.pickFolder')}</button>
        </div>
      )}
    </fieldset>
  )
}

export function SyncItemModal({ open, servers, adb, defaultServerId, editingItem, onClose, onSave }: SyncItemModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [source, setSource] = useState<SyncEndpoint>(emptyLocal)
  const [target, setTarget] = useState<SyncEndpoint>(emptyLocal)
  const [mode, setMode] = useState<SyncMode>('copy')
  const [interval, setInterval] = useState('30')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const defaultSshId = (defaultServerId && servers.some(({ id }) => id === defaultServerId) ? defaultServerId : servers[0]?.id)

  useEffect(() => {
    if (!open) return
    const endpoints = editingItem ? getSyncEndpoints(editingItem) : undefined
    setSource(endpoints?.source ?? (defaultSshId ? { kind: 'ssh', deviceId: defaultSshId, path: '' } : emptyLocal()))
    setTarget(endpoints?.target ?? emptyLocal())
    setName(editingItem?.name ?? '')
    setMode(editingItem?.mode ?? 'copy')
    setInterval(String(editingItem?.intervalSec ?? 30))
    setError(null)
  }, [open, editingItem, defaultSshId])

  useEffect(() => {
    if (!open) return
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', closeOnEscape, true)
    return () => window.removeEventListener('keydown', closeOnEscape, true)
  }, [open, onClose, saving])

  if (!open) return null

  const ssh = source.kind === 'ssh' && target.kind === 'local' ? source
    : target.kind === 'ssh' && source.kind === 'local' ? target : undefined
  const local = source.kind === 'local' ? source : target.kind === 'local' ? target : undefined
  const direction = source.kind === 'local' ? 'local-to-remote' : 'remote-to-local'
  const safety = ssh && local && ssh.path.trim() && local.path.trim()
    ? validateSyncItemSafety({ direction, mode, remotePath: ssh.path, localPath: local.path })
    : undefined
  const unavailable = source.kind === 'adb' && target.kind === 'adb'

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    const seconds = Number(interval)
    if (unavailable || safety?.blocked) return
    if (ssh && (!Number.isFinite(seconds) || seconds < 3 || seconds > 86400)) {
      setError(t('syncModal.errInterval'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const result = await onSave({
        id: editingItem?.id, name, endpoints: { source, target },
        serverId: ssh?.deviceId ?? '', remotePath: ssh?.path ?? '',
        localPath: local?.path ?? '', direction, mode: ssh ? mode : 'copy', intervalSec: ssh ? seconds : 30
      })
      if (result.ok) onClose()
      else setError(result.error || t('toast.syncSaveFailed'))
    } catch (failure) {
      setError(String(failure))
    } finally {
      setSaving(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose() }}>
      <form onSubmit={save} role="dialog" aria-modal="true" aria-labelledby="sync-edit-title"
        className="w-[600px] max-w-full max-h-full overflow-hidden flex flex-col rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog">
        <header className="flex justify-between items-center px-5 py-3 border-b border-stroke-default">
          <h2 id="sync-edit-title" className="flex items-center gap-2 text-[14px] font-semibold">
            <FolderSync className="h-4 w-4 text-accent" />
            {t(editingItem ? 'syncModal.editTitle' : 'syncModal.addTitle')}
          </h2>
          <button type="button" aria-label={t('common.close')} disabled={saving} onClick={onClose}><X className="h-4 w-4" /></button>
        </header>
        <div className="overflow-y-auto px-5 py-4 space-y-4">
          <label className="block text-[12px] text-fg-secondary">
            {t('syncModal.remark')} · {t('common.optional')}
            <input value={name} onChange={(event) => setName(event.target.value)} className={'mt-1 block w-full ' + fieldClass} />
          </label>
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-[13px] font-semibold">{t('syncModal.pairing')}</h3>
              <button type="button" className={'inline-flex items-center gap-1 ' + fieldClass}
                onClick={() => { setSource(target); setTarget(source); setError(null) }}>
                <ArrowLeftRight className="h-3.5 w-3.5" />{t('syncModal.swap')}
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <EndpointFields label={t('syncModal.source')} endpoint={source} servers={servers} adb={adb} onChange={setSource} />
              <EndpointFields label={t('syncModal.target')} endpoint={target} servers={servers} adb={adb} onChange={setTarget} />
            </div>
          </div>
          {ssh ? (
            <div className="grid grid-cols-2 gap-3">
              <label className="text-[12px] text-fg-secondary">{t('syncModal.mode')}
                <select value={mode} className={'mt-1 block w-full ' + fieldClass}
                  onChange={(event) => setMode(event.target.value as SyncMode)}>
                  <option value="copy">{t('syncModal.copyCardTitle')}</option>
                  <option value="mirror">{t('syncModal.mirrorCardTitle')}</option>
                </select>
                <span className="block mt-1">{t(mode === 'copy' ? 'syncModal.copyCardDesc' : 'syncModal.mirrorCardDesc')}</span>
              </label>
              <label className="text-[12px] text-fg-secondary">{t('syncModal.pollingInterval')} ({t('syncModal.seconds')})
                <input value={interval} type="number" min="3" max="86400"
                  onChange={(event) => setInterval(event.target.value)} className={'mt-1 block w-full ' + fieldClass} />
              </label>
            </div>
          ) : <p className="text-[12px] text-fg-secondary">{t('syncModal.oneTimeOnly')}</p>}
          {(unavailable || safety?.blocked || error) && (
            <p role="alert" className="rounded-md border border-status-danger-border bg-status-danger-bg p-2 text-[12px] text-status-danger-fg">
              {unavailable ? t('syncModal.adbToAdbUnavailable') : safety?.blocked ? safety.reason : error}
            </p>
          )}
        </div>
        <footer className="flex justify-end gap-2 px-5 py-3 border-t border-stroke-default bg-surface-base">
          <button type="button" className={fieldClass} disabled={saving} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" disabled={saving || unavailable || safety?.blocked}
            className="h-8 px-4 rounded-md bg-accent text-accent-fg text-[13px] disabled:opacity-50">
            {t(saving ? 'common.saving' : 'syncModal.saveBtn')}
          </button>
        </footer>
      </form>
    </div>, document.body
  )
}
