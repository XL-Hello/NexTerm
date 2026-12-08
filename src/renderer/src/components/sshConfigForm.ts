import type { NexTermApi, SshConfigHostEntry } from '@shared/types'

type SshImportInput = Parameters<NexTermApi['importServersFromSshConfig']>[0][number]

export function isConcreteSshHost(host: string): boolean {
  return host.length > 0 && !/[*?!\s]/u.test(host) && !/\p{Cc}/u.test(host)
}

export function isSshDestination(value: string): boolean {
  return value.length > 0 && !value.startsWith('-') && !/[@\s]/u.test(value) && !/\p{Cc}/u.test(value)
}

export function parseSshPort(value: string): number | undefined {
  const port = Number(value)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

export function getSshImportInput(entry: SshConfigHostEntry): SshImportInput | null {
  const name = entry.host.trim()
  const username = entry.user?.trim()
  if (!entry.isManagedCompatible || !isConcreteSshHost(name) || !username) return null

  return {
    name,
    primaryHost: entry.hostName?.trim() || name,
    username,
    ...(entry.port && { port: entry.port }),
    ...(entry.identityFile?.trim() && { privateKeyPath: entry.identityFile.trim() })
  }
}

export function matchesSshConfigEntry(entry: SshConfigHostEntry, normalizedQuery: string): boolean {
  return [entry.host, entry.hostName, entry.user, entry.port?.toString(), entry.identityFile]
    .some((value) => value?.toLowerCase().includes(normalizedQuery))
}

export function sshErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
