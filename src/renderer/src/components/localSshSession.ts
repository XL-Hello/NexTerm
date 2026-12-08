import type {
  LocalSshDataEvent,
  LocalSshExitedEvent,
  LocalSshSessionInfo,
  LocalSshSessionStartInput,
  NexTermApi
} from '@shared/types'

type LocalSshEventsApi = Pick<NexTermApi,
  'onLocalSshData' | 'onLocalSshExited' | 'startLocalSshSession' | 'closeLocalSshSession'>
type SessionEvent = LocalSshDataEvent | LocalSshExitedEvent

export async function startLocalSshWithEvents(
  api: LocalSshEventsApi,
  getInput: () => LocalSshSessionStartInput,
  onOutput: (data: string) => void,
  onExit: (event: LocalSshExitedEvent) => void,
  signal: AbortSignal
): Promise<LocalSshSessionInfo | undefined> {
  const pending: SessionEvent[] = []
  let sessionId: string | undefined
  const receive = (event: SessionEvent) => {
    if (signal.aborted) return
    if (!sessionId) {
      pending.push(event)
    } else if (event.sessionId === sessionId) {
      if ('data' in event) onOutput(event.data)
      else onExit(event)
    }
  }

  const unlisten: (() => void)[] = []
  const cleanup = () => {
    for (const unsubscribe of unlisten.splice(0)) unsubscribe()
    pending.length = 0
  }
  const track = async (registration: Promise<() => void>) => {
    const unsubscribe = await registration
    if (signal.aborted) unsubscribe()
    else unlisten.push(unsubscribe)
  }
  signal.addEventListener('abort', cleanup, { once: true })

  try {
    const results = await Promise.allSettled([
      track(api.onLocalSshData(receive)),
      track(api.onLocalSshExited(receive))
    ])
    if (signal.aborted) return
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
    }

    const session = await api.startLocalSshSession(getInput())
    if (signal.aborted) {
      await api.closeLocalSshSession(session.sessionId)
      return
    }
    sessionId = session.sessionId
    for (const event of pending.splice(0)) receive(event)
    return session
  } catch (error) {
    signal.removeEventListener('abort', cleanup)
    cleanup()
    throw error
  }
}
