import * as crypto from 'crypto'
import * as fs from 'fs'
import type * as net from 'net'
import * as path from 'path'
import {
  Server as SshServer,
  utils as sshUtils,
  type Connection,
  type ParsedKey,
  type ServerChannel,
  type SFTPWrapper
} from 'ssh2'

const { STATUS_CODE, flagsToString } = sshUtils.sftp

export interface GeneratedRsaKeyPair {
  privateKeyPem: string
  publicKeyOpenSsh: string
}

let cachedHostKeyPem: string | undefined

export function generateRsaKeyPair(): GeneratedRsaKeyPair {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  const parsed = parseSingleKey(privateKey)
  const publicKeyOpenSsh = `${parsed.type} ${parsed.getPublicSSH().toString('base64')} test@mock`
  return {
    privateKeyPem: privateKey,
    publicKeyOpenSsh
  }
}

function getSharedHostKey(): string {
  if (!cachedHostKeyPem) {
    cachedHostKeyPem = generateRsaKeyPair().privateKeyPem
  }
  return cachedHostKeyPem
}

function parseSingleKey(keyInput: string | Buffer): ParsedKey {
  const parsed = sshUtils.parseKey(keyInput)
  if (parsed instanceof Error) {
    throw parsed
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) throw new Error('Empty key')
    return parsed[0]
  }
  return parsed
}

export interface MockSshServerOptions {
  host?: string
  port?: number
  username: string
  password?: string
  authorizedPublicKey?: string | Buffer
  rejectPrivateKey?: boolean
  rootDir: string
}

interface OpenFileHandle {
  kind: 'file'
  fd: number
  fsPath: string
}

interface OpenDirHandle {
  kind: 'dir'
  fsPath: string
  entries: string[]
  read: boolean
}

type SftpHandle = OpenFileHandle | OpenDirHandle

function toSftpAttrs(stat: fs.Stats) {
  return {
    mode: stat.mode,
    uid: stat.uid || 1000,
    gid: stat.gid || 1000,
    size: stat.size,
    atime: Math.floor(stat.atimeMs / 1000),
    mtime: Math.floor(stat.mtimeMs / 1000)
  }
}

function mapFsErrorToStatus(err: unknown): number {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT') return STATUS_CODE.NO_SUCH_FILE
  if (code === 'EACCES' || code === 'EPERM') return STATUS_CODE.PERMISSION_DENIED
  return STATUS_CODE.FAILURE
}

function formatLongname(filename: string, stat: fs.Stats): string {
  const typeChar = stat.isDirectory() ? 'd' : '-'
  return `${typeChar}rwxr-xr-x 1 user group ${stat.size} Jan  1 00:00 ${filename}`
}

export class MockSshServer {
  readonly host: string
  readonly rootDir: string
  private readonly options: MockSshServerOptions
  private readonly authorizedKey?: ParsedKey
  private readonly server: SshServer
  private readonly activeConnections = new Set<Connection>()
  private readonly activeSockets = new Set<net.Socket>()
  private readonly activeChannels = new Set<ServerChannel>()
  private listeningPort = 0
  public windowResizes: Array<{ rows: number; cols: number }> = []

  constructor(options: MockSshServerOptions) {
    this.options = options
    this.host = options.host ?? '127.0.0.1'
    this.rootDir = path.resolve(options.rootDir)
    fs.mkdirSync(this.rootDir, { recursive: true })

    if (options.authorizedPublicKey) {
      this.authorizedKey = parseSingleKey(options.authorizedPublicKey)
    }

    this.server = new SshServer(
      {
        hostKeys: [getSharedHostKey()]
      },
      (client) => this.handleClient(client)
    )

    // Track underlying TCP sockets for realistic abrupt disconnect simulation
    const internalSrv = (this.server as unknown as { _srv?: net.Server })._srv
    if (internalSrv) {
      internalSrv.on('connection', (socket: net.Socket) => {
        this.activeSockets.add(socket)
        socket.on('close', () => {
          this.activeSockets.delete(socket)
        })
      })
    }
  }

  get port(): number {
    return this.listeningPort
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.removeListener('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        this.server.removeListener('error', onError)
        const addr = this.server.address()
        if (addr && typeof addr === 'object') {
          this.listeningPort = addr.port
        }
        resolve()
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(this.options.port ?? 0, this.host)
    })
    return this.listeningPort
  }

  /**
   * Forcefully destroys all active TCP sockets and SSH client connections,
   * simulating an unexpected network drop / server crash.
   */
  forceDropConnections(): void {
    for (const socket of Array.from(this.activeSockets)) {
      try {
        socket.destroy()
      } catch {
        // Ignore
      }
    }
    this.activeSockets.clear()

    for (const client of Array.from(this.activeConnections)) {
      try {
        const sock = (client as unknown as { _sock?: net.Socket })._sock
        sock?.destroy()
        client.end()
      } catch {
        // Ignore
      }
    }
    this.activeConnections.clear()
  }

  async stop(): Promise<void> {
    this.forceDropConnections()
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
  }

  resolveRemotePath(remotePath: string): string {
    const trimmed = remotePath.trim().replace(/\\/g, '/')
    if (!trimmed || trimmed === '~' || trimmed === '~/' || trimmed === '.' || trimmed === '/') {
      return this.rootDir
    }
    let rel = trimmed
    if (rel.startsWith('~/')) {
      rel = rel.slice(2)
    }
    const normalized = path.posix.normalize('/' + rel).replace(/^\/+/, '')
    const resolved = path.resolve(this.rootDir, normalized)
    if (!resolved.startsWith(this.rootDir)) {
      return this.rootDir
    }
    return resolved
  }

  private handleClient(client: Connection): void {
    this.activeConnections.add(client)

    client.on('close', () => {
      this.activeConnections.delete(client)
    })
    client.on('error', () => {
      this.activeConnections.delete(client)
    })

    client.on('authentication', (ctx) => {
      if (ctx.username !== this.options.username) {
        ctx.reject()
        return
      }

      if (ctx.method === 'publickey') {
        if (this.options.rejectPrivateKey || !this.authorizedKey) {
          ctx.reject(['password'])
          return
        }
        const pubSSH = this.authorizedKey.getPublicSSH()
        if (
          ctx.key.algo === this.authorizedKey.type &&
          ctx.key.data.length === pubSSH.length &&
          crypto.timingSafeEqual(ctx.key.data, pubSSH)
        ) {
          if (ctx.signature) {
            const ok = this.authorizedKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo)
            if (ok === true) {
              ctx.accept()
            } else {
              ctx.reject(['password'])
            }
          } else {
            ctx.accept()
          }
        } else {
          ctx.reject(['password'])
        }
        return
      }

      if (ctx.method === 'password') {
        if (this.options.password !== undefined && ctx.password === this.options.password) {
          ctx.accept()
        } else {
          ctx.reject()
        }
        return
      }

      const methods: string[] = []
      if (!this.options.rejectPrivateKey && this.authorizedKey) methods.push('publickey')
      if (this.options.password !== undefined) methods.push('password')
      ctx.reject(methods.length > 0 ? methods : ['password'])
    })

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()

        session.on('pty', (acceptPty) => {
          acceptPty?.()
        })

        session.on('window-change', (acceptWin, _rejectWin, info) => {
          this.windowResizes.push({ rows: info.rows, cols: info.cols })
          acceptWin?.()
        })

        session.on('shell', (acceptShell) => {
          const stream = acceptShell()
          this.attachShell(stream)
        })

        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          this.attachSftp(sftp)
        })
      })
    })
  }

  private attachShell(stream: ServerChannel): void {
    this.activeChannels.add(stream)
    let cwd = '~'
    let buffer = ''

    stream.on('close', () => {
      this.activeChannels.delete(stream)
    })

    stream.write(`mock-ssh:${cwd}$ `)

    const executeLine = (rawLine: string): void => {
      const line = rawLine.trim()
      if (!line) {
        stream.write(`mock-ssh:${cwd}$ `)
        return
      }

      if (line === 'pwd') {
        stream.write(`${cwd}\r\n`)
        stream.write(`mock-ssh:${cwd}$ `)
        return
      }

      if (line === 'exit') {
        stream.write('logout\r\n')
        stream.exit(0)
        stream.end()
        return
      }

      if (line.startsWith('echo ')) {
        const msg = line.slice(5)
        stream.write(`${msg}\r\n`)
        stream.write(`mock-ssh:${cwd}$ `)
        return
      }

      if (line === 'cd' || line.startsWith('cd ')) {
        let target = line.slice(2).trim()
        if (
          (target.startsWith("'") && target.endsWith("'")) ||
          (target.startsWith('"') && target.endsWith('"'))
        ) {
          target = target.slice(1, -1).replace(/'\\''/g, "'")
        }
        if (!target || target === '~') {
          cwd = '~'
          stream.write(`mock-ssh:${cwd}$ `)
          return
        }
        const nextPosix = target.startsWith('/')
          ? path.posix.normalize(target)
          : cwd === '~'
            ? path.posix.normalize('/' + target)
            : path.posix.normalize(path.posix.join(cwd, target))

        const fsPath = this.resolveRemotePath(nextPosix)
        try {
          if (fs.existsSync(fsPath) && fs.statSync(fsPath).isDirectory()) {
            cwd = nextPosix
          } else {
            stream.write(`cd: ${target}: No such file or directory\r\n`)
          }
        } catch {
          stream.write(`cd: ${target}: No such file or directory\r\n`)
        }
        stream.write(`mock-ssh:${cwd}$ `)
        return
      }

      stream.write(`MOCK_OUT: ${line}\r\n`)
      stream.write(`mock-ssh:${cwd}$ `)
    }

    stream.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split(/\r\n|\n|\r/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        executeLine(line)
      }
    })
  }

  private attachSftp(sftp: SFTPWrapper): void {
    const handles = new Map<number, SftpHandle>()
    let nextHandleId = 1

    const allocHandle = (entry: SftpHandle): Buffer => {
      const id = nextHandleId++
      handles.set(id, entry)
      const buf = Buffer.alloc(4)
      buf.writeUInt32BE(id, 0)
      return buf
    }

    const readHandleId = (buf: Buffer): number => {
      if (buf.length < 4) return -1
      return buf.readUInt32BE(0)
    }

    const cleanupHandles = (): void => {
      for (const entry of handles.values()) {
        if (entry.kind === 'file') {
          try {
            fs.closeSync(entry.fd)
          } catch {
            // Ignore
          }
        }
      }
      handles.clear()
    }

    sftp.on('end', cleanupHandles)
    sftp.on('close', cleanupHandles)

    sftp.on('OPEN', (reqid, filename, flags) => {
      const fsPath = this.resolveRemotePath(filename)
      const modeStr = flagsToString(flags)
      if (!modeStr) {
        sftp.status(reqid, STATUS_CODE.FAILURE)
        return
      }
      fs.open(fsPath, modeStr, (err, fd) => {
        if (err) {
          sftp.status(reqid, mapFsErrorToStatus(err))
          return
        }
        sftp.handle(reqid, allocHandle({ kind: 'file', fd, fsPath }))
      })
    })

    sftp.on('READ', (reqid, handleBuf, offset, length) => {
      const entry = handles.get(readHandleId(handleBuf))
      if (!entry || entry.kind !== 'file') {
        sftp.status(reqid, STATUS_CODE.FAILURE)
        return
      }
      const buf = Buffer.alloc(length)
      fs.read(entry.fd, buf, 0, length, offset, (err, bytesRead) => {
        if (err) {
          sftp.status(reqid, mapFsErrorToStatus(err))
          return
        }
        if (bytesRead === 0) {
          sftp.status(reqid, STATUS_CODE.EOF)
          return
        }
        sftp.data(reqid, buf.subarray(0, bytesRead))
      })
    })

    sftp.on('WRITE', (reqid, handleBuf, offset, data) => {
      const entry = handles.get(readHandleId(handleBuf))
      if (!entry || entry.kind !== 'file') {
        sftp.status(reqid, STATUS_CODE.FAILURE)
        return
      }
      fs.write(entry.fd, data, 0, data.length, offset, (err) => {
        if (err) {
          sftp.status(reqid, mapFsErrorToStatus(err))
          return
        }
        sftp.status(reqid, STATUS_CODE.OK)
      })
    })

    sftp.on('FSTAT', (reqid, handleBuf) => {
      const entry = handles.get(readHandleId(handleBuf))
      if (!entry || entry.kind !== 'file') {
        sftp.status(reqid, STATUS_CODE.FAILURE)
        return
      }
      fs.fstat(entry.fd, (err, stats) => {
        if (err) {
          sftp.status(reqid, mapFsErrorToStatus(err))
          return
        }
        sftp.attrs(reqid, toSftpAttrs(stats))
      })
    })

    sftp.on('STAT', (reqid, reqPath) => {
      const fsPath = this.resolveRemotePath(reqPath)
      fs.stat(fsPath, (err, stats) => {
        if (err) {
          sftp.status(reqid, mapFsErrorToStatus(err))
          return
        }
        sftp.attrs(reqid, toSftpAttrs(stats))
      })
    })

    sftp.on('LSTAT', (reqid, reqPath) => {
      const fsPath = this.resolveRemotePath(reqPath)
      fs.lstat(fsPath, (err, stats) => {
        if (err) {
          sftp.status(reqid, mapFsErrorToStatus(err))
          return
        }
        sftp.attrs(reqid, toSftpAttrs(stats))
      })
    })

    sftp.on('OPENDIR', (reqid, reqPath) => {
      const fsPath = this.resolveRemotePath(reqPath)
      fs.readdir(fsPath, (err, entries) => {
        if (err) {
          sftp.status(reqid, mapFsErrorToStatus(err))
          return
        }
        sftp.handle(reqid, allocHandle({ kind: 'dir', fsPath, entries, read: false }))
      })
    })

    sftp.on('READDIR', (reqid, handleBuf) => {
      const entry = handles.get(readHandleId(handleBuf))
      if (!entry || entry.kind !== 'dir') {
        sftp.status(reqid, STATUS_CODE.FAILURE)
        return
      }
      if (entry.read) {
        sftp.status(reqid, STATUS_CODE.EOF)
        return
      }
      entry.read = true
      const list: Array<{ filename: string; longname: string; attrs: ReturnType<typeof toSftpAttrs> }> = []
      for (const name of entry.entries) {
        try {
          const st = fs.statSync(path.join(entry.fsPath, name))
          list.push({
            filename: name,
            longname: formatLongname(name, st),
            attrs: toSftpAttrs(st)
          })
        } catch {
          // Skip disappearing files
        }
      }
      if (list.length === 0) {
        sftp.status(reqid, STATUS_CODE.EOF)
        return
      }
      sftp.name(reqid, list)
    })

    sftp.on('CLOSE', (reqid, handleBuf) => {
      const id = readHandleId(handleBuf)
      const entry = handles.get(id)
      if (!entry) {
        sftp.status(reqid, STATUS_CODE.OK)
        return
      }
      handles.delete(id)
      if (entry.kind === 'file') {
        fs.close(entry.fd, (err) => {
          sftp.status(reqid, err ? mapFsErrorToStatus(err) : STATUS_CODE.OK)
        })
      } else {
        sftp.status(reqid, STATUS_CODE.OK)
      }
    })

    sftp.on('REMOVE', (reqid, reqPath) => {
      const fsPath = this.resolveRemotePath(reqPath)
      fs.unlink(fsPath, (err) => {
        sftp.status(reqid, err ? mapFsErrorToStatus(err) : STATUS_CODE.OK)
      })
    })

    sftp.on('RMDIR', (reqid, reqPath) => {
      const fsPath = this.resolveRemotePath(reqPath)
      fs.rmdir(fsPath, (err) => {
        sftp.status(reqid, err ? mapFsErrorToStatus(err) : STATUS_CODE.OK)
      })
    })

    sftp.on('MKDIR', (reqid, reqPath) => {
      const fsPath = this.resolveRemotePath(reqPath)
      fs.mkdir(fsPath, (err) => {
        sftp.status(reqid, err ? mapFsErrorToStatus(err) : STATUS_CODE.OK)
      })
    })

    sftp.on('REALPATH', (reqid, reqPath) => {
      const trimmed = reqPath.trim().replace(/\\/g, '/')
      const norm =
        !trimmed || trimmed === '.' || trimmed === '~' || trimmed === '~/'
          ? '/'
          : path.posix.normalize(trimmed.startsWith('/') ? trimmed : '/' + trimmed)
      const fsPath = this.resolveRemotePath(norm)
      fs.stat(fsPath, (err, stats) => {
        if (err) {
          sftp.status(reqid, mapFsErrorToStatus(err))
          return
        }
        sftp.name(reqid, [
          {
            filename: norm,
            longname: formatLongname(norm, stats),
            attrs: toSftpAttrs(stats)
          }
        ])
      })
    })

    sftp.on('SETSTAT', (reqid) => {
      sftp.status(reqid, STATUS_CODE.OK)
    })

    sftp.on('FSETSTAT', (reqid) => {
      sftp.status(reqid, STATUS_CODE.OK)
    })
  }
}
