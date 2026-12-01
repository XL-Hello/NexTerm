import type { NexTermApi } from '@shared/types'

declare global {
  interface Window {
    api: NexTermApi
  }
}

export {}
