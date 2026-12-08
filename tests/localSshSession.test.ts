import { describe, expect, it, vi } from 'vitest'
import type { LocalSshDataEvent, LocalSshExitedEvent } from '@shared/types'
import { startLocalSshWithEvents } from '../src/renderer/src/components/localSshSession'

type EventApi = Parameters<typeof startLocalSshWithEvents>[0]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => { resolve = complete })
  return { promise, resolve }
}

const input = { mode: 'adhoc_form', hostName: 'edge.example.test', cols: 100, rows: 30 } as const

describe('temporary SSH session events', () => {
  it('waits for both listeners, replays the first prompt and exit in order, and ignores other sessions', async () => {
    const registration = deferred<() => void>()
    const unsubscribeData = vi.fn()
    const unsubscribeExit = vi.fn()
    const received: (string | number | undefined)[] = []
    let emitData!: (event: LocalSshDataEvent) => void
    let emitExit!: (event: LocalSshExitedEvent) => void
    const api: EventApi = {
      onLocalSshData: async (handler) => {
        emitData = handler
        return unsubscribeData
      },
      onLocalSshExited: (handler) => {
        emitExit = handler
        return registration.promise
      },
      closeLocalSshSession: vi.fn(),
      startLocalSshSession: vi.fn(async () => {
        emitData({ sessionId: 'unrelated', data: 'other session' })
        emitData({ sessionId: 'temporary', data: 'Are you sure you want to continue connecting (yes/no)?' })
        emitData({ sessionId: 'temporary', data: 'Password: ' })
        emitExit({ sessionId: 'temporary', exitCode: 0 })
        expect(received).toEqual([])
        return { sessionId: 'temporary', commandDisplay: 'ssh edge.example.test' }
      })
    }
    const controller = new AbortController()
    const started = startLocalSshWithEvents(
      api, () => input, (data) => received.push(data), (event) => received.push(event.exitCode), controller.signal
    )
    await Promise.resolve()
    expect(api.startLocalSshSession).not.toHaveBeenCalled()
    registration.resolve(unsubscribeExit)
    await expect(started).resolves.toMatchObject({ sessionId: 'temporary' })
    expect(api.startLocalSshSession).toHaveBeenCalledWith(input)
    expect(received).toEqual(['Are you sure you want to continue connecting (yes/no)?', 'Password: ', 0])
    emitData({ sessionId: 'temporary', data: 'later output' })
    expect(received.at(-1)).toBe('later output')
    controller.abort()
    emitData({ sessionId: 'temporary', data: 'discarded' })
    expect(received.at(-1)).toBe('later output')
    expect(unsubscribeData).toHaveBeenCalledOnce()
    expect(unsubscribeExit).toHaveBeenCalledOnce()
  })

  it('releases a successfully registered listener when the other registration fails', async () => {
    const unsubscribe = vi.fn()
    const api: EventApi = {
      onLocalSshData: async () => unsubscribe,
      onLocalSshExited: async () => { throw new Error('listener unavailable') },
      startLocalSshSession: vi.fn(),
      closeLocalSshSession: vi.fn()
    }
    const controller = new AbortController()
    await expect(startLocalSshWithEvents(api, () => input, vi.fn(), vi.fn(), controller.signal))
      .rejects.toThrow('listener unavailable')
    expect(api.startLocalSshSession).not.toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('does not launch when unmounted during listener registration', async () => {
    const registration = deferred<() => void>()
    const unsubscribe = vi.fn()
    const api: EventApi = {
      onLocalSshData: () => registration.promise,
      onLocalSshExited: async () => () => {},
      startLocalSshSession: vi.fn(),
      closeLocalSshSession: vi.fn()
    }
    const controller = new AbortController()
    const started = startLocalSshWithEvents(api, () => input, vi.fn(), vi.fn(), controller.signal)
    controller.abort()
    registration.resolve(unsubscribe)
    await expect(started).resolves.toBeUndefined()
    expect(api.startLocalSshSession).not.toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('closes an IPC session that arrives after cancellation before settling startup', async () => {
    const invoked = deferred<void>()
    const response = deferred<{ sessionId: string; commandDisplay: string }>()
    const cleanup = deferred<void>()
    const unsubscribe = vi.fn()
    const api: EventApi = {
      onLocalSshData: async () => unsubscribe,
      onLocalSshExited: async () => unsubscribe,
      startLocalSshSession: vi.fn(() => {
        invoked.resolve()
        return response.promise
      }),
      closeLocalSshSession: vi.fn(() => cleanup.promise)
    }
    const controller = new AbortController()
    const started = startLocalSshWithEvents(api, () => input, vi.fn(), vi.fn(), controller.signal)
    const settled = vi.fn()
    void started.then(settled)
    await invoked.promise
    controller.abort()
    response.resolve({ sessionId: 'late-ssh', commandDisplay: 'ssh -F none edge.example.test' })
    await Promise.resolve()
    expect(api.closeLocalSshSession).toHaveBeenCalledExactlyOnceWith('late-ssh')
    expect(unsubscribe).toHaveBeenCalledTimes(2)
    expect(settled).not.toHaveBeenCalled()
    cleanup.resolve()
    await expect(started).resolves.toBeUndefined()
  })
})
