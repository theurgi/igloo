/**
 * The broker's upstream proxy: the URL it is named by, the dialer that speaks
 * each proxy's handshake, the bridge that carries the broker's own requests,
 * and the tunnel's connections through it. Each proxy here is a small one the
 * test runs, which records what it was sent and answers as the test says.
 *
 * The upstream names used, `api.example.com` and `pkg.example.org`, are never
 * resolved here: a proxy that resolves the name maps it to a server on
 * loopback, so a connection that went around the proxy would find nothing.
 */
import { assert, describe, it, vi } from '@effect/vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect as connectTcp, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createTlsServer } from 'node:tls'
import { fileURLToPath } from 'node:url'

import * as Broker from './broker.ts'

const withDir = async <A>(use: (dir: string) => Promise<A>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), 'igloo-proxy-'))
  try {
    return await use(dir)
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}

/** A parsed line of the log as the fields it names, or none for anything that is not an object. */
const fieldsOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}

/** Each line the broker logs during `use`, parsed. */
const auditing = async <A>(
  use: (audited: ReadonlyArray<Record<string, unknown>>) => Promise<A>,
): Promise<A> => {
  const audited: Array<Record<string, unknown>> = []
  const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    if (typeof line === 'string') audited.push(fieldsOf(JSON.parse(line)))
  })
  try {
    return await use(audited)
  } finally {
    log.mockRestore()
  }
}

/**
 * A certificate and key for `names`, as PEM, made by openssl for this run. A
 * name that is an IPv4 address is written as one.
 */
const identity = (dir: string, names: readonly string[]): { cert: string; key: string } => {
  const cert = join(dir, `${names[0] ?? 'x'}.crt`)
  const key = join(dir, `${names[0] ?? 'x'}.key`)
  const made = Bun.spawnSync(
    [
      'openssl',
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-days',
      '1',
      '-subj',
      `/CN=${names[0] ?? 'x'}`,
      '-addext',
      `subjectAltName=${names.map(name => (/^[\d.]+$/.test(name) ? `IP:${name}` : `DNS:${name}`)).join(',')}`,
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stderr: 'pipe', stdout: 'ignore' },
  )
  if (made.exitCode !== 0) {
    throw new Error(`openssl exited ${String(made.exitCode)}: ${made.stderr.toString()}`)
  }
  return { cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') }
}

/**
 * Every connection a server has open, so that stopping it need not wait on
 * one a test left open: `close` alone waits for each to end.
 */
const open = new WeakMap<Server, Set<Socket>>()

const listening = async (server: Server): Promise<number> => {
  const sockets = new Set<Socket>()
  open.set(server, sockets)
  // A TLS server's `connection` is the TCP socket beneath its session.
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('not listening')
  return address.port
}

const closing = (server: Server): Promise<void> =>
  new Promise(resolve => {
    server.close(() => {
      resolve()
    })
    for (const socket of open.get(server) ?? []) socket.destroy()
  })

/**
 * Read a socket by the byte: `need(n)` answers the next `n`, or `undefined`
 * once it has closed short of them, and `rest()` what has been read past them.
 */
const reader = (socket: Socket) => {
  let buffered = Buffer.alloc(0)
  let ended = false
  let waiting: (() => void) | undefined
  const wake = (): void => {
    const woken = waiting
    waiting = undefined
    woken?.()
  }
  socket.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk])
    wake()
  })
  socket.on('close', () => {
    ended = true
    wake()
  })
  socket.on('error', () => undefined)
  return {
    need: async (bytes: number): Promise<Buffer | undefined> => {
      while (buffered.byteLength < bytes) {
        if (ended) return undefined
        await new Promise<void>(resolve => {
          waiting = resolve
        })
      }
      const taken = buffered.subarray(0, bytes)
      buffered = buffered.subarray(bytes)
      return taken
    },
    rest: (): Buffer => {
      const taken = buffered
      buffered = Buffer.alloc(0)
      return taken
    },
    until: async (marker: string): Promise<Buffer | undefined> => {
      for (;;) {
        const at = buffered.indexOf(marker)
        if (at !== -1) {
          const taken = buffered.subarray(0, at + marker.length)
          buffered = buffered.subarray(at + marker.length)
          return taken
        }
        if (ended) return undefined
        await new Promise<void>(resolve => {
          waiting = resolve
        })
      }
    },
  }
}

/** Splice `socket`, already read to `rest`, to a server on loopback at `port`. */
const spliceTo = (socket: Socket, rest: Buffer, port: number): void => {
  const onward = connectTcp(port, '127.0.0.1')
  onward.on('error', () => socket.destroy())
  socket.on('error', () => onward.destroy())
  socket.removeAllListeners('data')
  if (rest.byteLength > 0) onward.write(rest)
  socket.pipe(onward)
  onward.pipe(socket)
}

/** What an HTTP proxy's `answer` returns to answer 200 and splice the connection on. */
const splice = Symbol('splice')

/** What a fake proxy was asked: each connection's request, as the proxy read it. */
interface Asked {
  /** A CONNECT's head, or a SOCKS5 request's destination as `host:port`. */
  readonly connect: string
  readonly offered?: readonly number[]
  readonly type?: number
  readonly user?: { readonly name: string; readonly password: string }
}

/**
 * An HTTP proxy on loopback. Each `CONNECT` is answered by `answer`, given
 * its head: with text to write and close, with `splice` to answer 200 and
 * connect to the port `ports` gives the `CONNECT` host, or with `undefined`
 * never to answer at all. Over TLS with `tls`.
 */
const httpProxy = async (
  answer: (head: string) => string | typeof splice | undefined,
  ports: Readonly<Record<string, number>> = {},
  tls?: { readonly cert: string; readonly key: string },
): Promise<{
  readonly asked: Asked[]
  readonly port: number
  readonly stop: () => Promise<void>
}> => {
  const asked: Asked[] = []
  const serve = (socket: Socket): void => {
    const read = reader(socket)
    void (async () => {
      const head = await read.until('\r\n\r\n')
      if (head === undefined) return
      const text = head.toString('latin1')
      asked.push({ connect: text })
      const answered = answer(text)
      if (answered === undefined) return
      if (answered !== splice) {
        socket.end(answered)
        return
      }
      const host = /^CONNECT ([^:\s]+):\d+ /.exec(text)?.[1] ?? ''
      const port = ports[host]
      if (port === undefined) {
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        return
      }
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      spliceTo(socket, read.rest(), port)
    })()
  }
  const server = tls === undefined ? createServer(serve) : createTlsServer(tls, serve)
  return { asked, port: await listening(server), stop: () => closing(server) }
}

/** How a fake SOCKS5 proxy answers. */
interface SocksScript {
  /** The method it chooses, or the first offered if unset. */
  readonly method?: number
  /** RFC 1929's status for the user name and password. */
  readonly auth?: number
  /** The whole reply to the request, or a success naming 0.0.0.0:0 if unset. */
  readonly reply?: readonly number[]
  /** Bytes sent with a successful reply, as a server that speaks first sends them. */
  readonly after?: string
  /** Where a successful request is spliced to, by its destination's host. */
  readonly ports?: Readonly<Record<string, number>>
  /** Never answer the greeting. */
  readonly silent?: boolean
  /** Write the reply a byte at a time. */
  readonly dribble?: boolean
  /** Close once the reply is written, whatever it says. */
  readonly end?: boolean
}

/** Read a SOCKS5 request's destination from what follows its type byte. */
const socksDestination = async (
  read: ReturnType<typeof reader>,
  type: number,
): Promise<string | undefined> => {
  const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? (await read.need(1))?.[0] : 0
  if (length === undefined || length === 0) return undefined
  const address = await read.need(length)
  const port = await read.need(2)
  if (address === undefined || port === undefined) return undefined
  const host =
    type === 1
      ? [...address].join('.')
      : type === 4
        ? Array.from({ length: 8 }, (_, at) => address.readUInt16BE(at * 2).toString(16)).join(':')
        : address.toString()
  return `${host}:${String(port.readUInt16BE(0))}`
}

/** A SOCKS5 proxy on loopback (RFC 1928, and RFC 1929's user name and password). */
const socksProxy = async (
  script: SocksScript = {},
): Promise<{
  readonly asked: Asked[]
  readonly port: number
  readonly stop: () => Promise<void>
}> => {
  const asked: Asked[] = []
  const write = async (socket: Socket, bytes: Buffer): Promise<void> => {
    if (script.dribble !== true) {
      socket.write(bytes)
      return
    }
    for (const byte of bytes) {
      socket.write(Buffer.from([byte]))
      await Bun.sleep(1)
    }
  }
  const server = createServer(socket => {
    const read = reader(socket)
    void (async () => {
      const greeting = await read.need(2)
      if (greeting === undefined) return
      const offered = [...((await read.need(greeting[1] ?? 0)) ?? [])]
      if (script.silent === true) return
      const method = script.method ?? offered[0] ?? 0
      socket.write(Buffer.from([5, method]))
      let user: Asked['user']
      if (method === 2) {
        const version = await read.need(1)
        const name = await read.need((await read.need(1))?.[0] ?? 0)
        const password = await read.need((await read.need(1))?.[0] ?? 0)
        if (version === undefined || name === undefined || password === undefined) return
        user = { name: name.toString(), password: password.toString() }
        socket.write(Buffer.from([1, script.auth ?? 0]))
        if ((script.auth ?? 0) !== 0) {
          asked.push({ connect: '', offered, user })
          socket.end()
          return
        }
      } else if (method !== 0) {
        asked.push({ connect: '', offered })
        socket.end()
        return
      }
      const head = await read.need(4)
      if (head === undefined) return
      const type = head[3] ?? 0
      const destination = (await socksDestination(read, type)) ?? ''
      asked.push({ connect: destination, offered, type, ...(user === undefined ? {} : { user }) })
      const reply = Buffer.from(script.reply ?? [5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
      await write(socket, reply)
      if (script.end === true || reply[1] !== 0) {
        socket.end()
        return
      }
      const port = script.ports?.[destination.replace(/:\d+$/, '')]
      if (script.after !== undefined) socket.write(script.after)
      if (port !== undefined) {
        spliceTo(socket, read.rest(), port)
        return
      }
      const early = read.rest()
      if (early.byteLength > 0) socket.write(early)
      socket.on('data', (chunk: Buffer) => socket.write(chunk))
    })()
  })
  return { asked, port: await listening(server), stop: () => closing(server) }
}

/** A server on loopback that writes back what it is sent, after `greeting` if it speaks first. */
const echo = async (
  greeting?: string,
): Promise<{ readonly port: number; readonly stop: () => Promise<void> }> => {
  const server = createServer(socket => {
    socket.on('error', () => undefined)
    if (greeting !== undefined) socket.write(greeting)
    socket.on('data', (chunk: Buffer) => socket.write(chunk))
  })
  return { port: await listening(server), stop: () => closing(server) }
}

const proxyAt = (
  scheme: Broker.ProxyScheme,
  port: number,
  user?: string,
): Broker.UpstreamProxy => ({
  host: '127.0.0.1',
  port,
  scheme,
  ...(user === undefined ? {} : { user }),
})

/**
 * Dial `host` on `port` through `via`, and once dialed, send `send` and wait
 * for `expect` bytes back: what came early, then what came back, or the
 * reason the dial failed.
 */
const through = async (
  via: Broker.ProxyRoute,
  host: string,
  port = 443,
  options: { readonly expect?: number; readonly send?: string; readonly signal?: AbortSignal } = {},
): Promise<{ readonly failed: string } | { readonly early: string; readonly received: string }> => {
  let received = ''
  const enough = Promise.withResolvers<void>()
  const dialed = await Broker.dial(
    host,
    port,
    via,
    {
      close() {
        enough.resolve()
      },
      data(_socket, chunk) {
        received += new TextDecoder().decode(chunk)
        if (received.length >= (options.expect ?? 0)) enough.resolve()
      },
    },
    options.signal,
  )
  if (dialed._tag === 'Failed') return { failed: dialed.reason }
  const early = new TextDecoder().decode(dialed.early)
  if (options.send !== undefined) {
    dialed.socket.write(options.send)
    await Promise.race([enough.promise, Bun.sleep(2000)])
  }
  dialed.socket.end()
  return { early, received }
}

const reasonOf = (result: Awaited<ReturnType<typeof through>>): string =>
  'failed' in result ? result.failed : 'dialed'

describe('Broker.readProxyUrl', () => {
  it('reads each scheme, its host and its port', () => {
    assert.deepStrictEqual(Broker.readProxyUrl('http://Proxy.Example:3128'), {
      host: 'proxy.example',
      port: 3128,
      scheme: 'http',
    })
    assert.deepStrictEqual(Broker.readProxyUrl('HTTPS://proxy.example:443/'), {
      host: 'proxy.example',
      port: 443,
      scheme: 'https',
    })
    assert.deepStrictEqual(Broker.readProxyUrl('socks5://10.0.0.1:1080'), {
      host: '10.0.0.1',
      port: 1080,
      scheme: 'socks5',
    })
    assert.deepStrictEqual(Broker.readProxyUrl('socks5h://[2001:DB8::1]:1080'), {
      host: '2001:db8::1',
      port: 1080,
      scheme: 'socks5h',
    })
  })

  it('refuses another scheme, credentials, a path, a missing port and a bad host, saying what to write', () => {
    const refused = (url: string): string => {
      const read = Broker.readProxyUrl(url)
      return 'message' in read ? read.message : 'read'
    }
    assert.include(
      refused('socks4://proxy.example:1080'),
      'a socks4:// proxy, which igloo does not speak',
    )
    assert.include(refused('proxy.example:3128'), "not a proxy's URL")
    assert.include(refused('http://me:secret@proxy.example:3128'), 'carries credentials in its URL')
    assert.include(refused('http://me@proxy.example:3128'), 'carries credentials in its URL')
    assert.include(refused('http://proxy.example:3128/path'), 'a path, a query or a fragment')
    assert.include(refused('http://proxy.example:3128?x=1'), 'a path, a query or a fragment')
    assert.include(refused('http://proxy.example'), 'names no port')
    assert.include(refused('socks5h://proxy.example:'), 'socks5h://proxy.example:1080')
    assert.include(refused('http://proxy.example:0'), 'not one from 1 to 65535')
    assert.include(refused('http://proxy.example:65536'), 'not one from 1 to 65535')
    assert.include(refused('http://proxy.example:31a'), 'not one from 1 to 65535')
    assert.include(refused('http://pro_xy:3128'), 'neither a host name nor an address')
    assert.include(refused('http://2001:db8::1:3128'), 'IPv6 address goes in brackets')
    assert.include(refused('http://[proxy.example]:3128'), 'neither a host name nor an address')
  })
})

describe('Broker.parseUpstreamProxy', () => {
  it('reads what the launch writes, and refuses anything else', () => {
    assert.deepStrictEqual(
      Broker.parseUpstreamProxy(
        '{"host":"proxy.example","port":1080,"scheme":"socks5","user":"me"}',
      ),
      { proxy: { host: 'proxy.example', port: 1080, scheme: 'socks5', user: 'me' } },
    )
    for (const bad of [
      'nope',
      '[]',
      '{"host":"proxy.example","port":1080,"scheme":"socks4"}',
      '{"host":"Proxy.example","port":1080,"scheme":"socks5"}',
      '{"host":"proxy.example","port":0,"scheme":"socks5"}',
      '{"host":"proxy.example","port":1080,"scheme":"socks5","user":"a:b"}',
      '{"host":"proxy.example","port":1080,"scheme":"socks5","password":"p"}',
    ]) {
      assert.property(Broker.parseUpstreamProxy(bad), 'message', bad)
    }
  })
})

describe('Broker.connectPorts, with an upstream proxy', () => {
  it("replaces 443 with the proxy's port, keeping 53 and a model server's", () => {
    const servers: readonly Broker.Grant[] = [
      { name: 'llama-swap', port: 8080, profile: 'model-server' },
    ]
    assert.deepStrictEqual(Broker.connectPorts(servers), [443, 53, 8080])
    assert.deepStrictEqual(Broker.connectPorts(servers, proxyAt('socks5h', 1080)), [1080, 53, 8080])
    assert.deepStrictEqual(Broker.connectPorts(servers, proxyAt('https', 443)), [443, 53, 8080])
  })
})

describe('Broker.dial, through an HTTP proxy', () => {
  it('sends CONNECT for the destination, and hands over the connection with what came with the answer', async () => {
    const proxy = await httpProxy(() => 'HTTP/1.1 200 Connection Established\r\n\r\nhello')
    try {
      const result = await through(
        { password: undefined, proxy: proxyAt('http', proxy.port) },
        'api.example.com',
      )
      assert.deepStrictEqual(result, { early: 'hello', received: '' })
      assert.strictEqual(
        proxy.asked[0]?.connect,
        'CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n\r\n',
      )
    } finally {
      await proxy.stop()
    }
  })

  it('carries the destination’s bytes both ways once open, and writes an IPv6 destination in brackets', async () => {
    const destination = await echo()
    const proxy = await httpProxy(() => splice, { 'pkg.example.org': destination.port })
    try {
      const via = { password: undefined, proxy: proxyAt('http', proxy.port) }
      assert.deepStrictEqual(
        await through(via, 'pkg.example.org', 443, { expect: 4, send: 'ping' }),
        {
          early: '',
          received: 'ping',
        },
      )
      // Refused by this proxy, which has nowhere to send it: what it was asked is the point.
      await through(via, '2001:db8::1')
      assert.match(
        proxy.asked[1]?.connect ?? '',
        /^CONNECT \[2001:db8::1\]:443 HTTP\/1\.1\r\nHost: \[2001:db8::1\]:443\r\n/,
      )
    } finally {
      await proxy.stop()
      await destination.stop()
    }
  })

  it('authenticates with Basic when it names a user, and says which way a 407 went', async () => {
    const proxy = await httpProxy(head =>
      head.includes(`Proxy-Authorization: Basic ${btoa('me:right')}\r\n`)
        ? 'HTTP/1.1 200 OK\r\n\r\n'
        : 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n',
    )
    try {
      const as = (password: string | undefined, user?: string) => ({
        password,
        proxy: proxyAt('http', proxy.port, user),
      })
      assert.strictEqual(reasonOf(await through(as('right', 'me'), 'api.example.com')), 'dialed')
      assert.strictEqual(
        reasonOf(await through(as('wrong', 'me'), 'api.example.com')),
        'the proxy refused its user name and password',
      )
      assert.strictEqual(
        reasonOf(await through(as(undefined), 'api.example.com')),
        'the proxy requires authentication, and `upstreamProxy` names no user',
      )
    } finally {
      await proxy.stop()
    }
  })

  it('refuses a status other than 2xx, an answer that is not HTTP, one too long, and one cut short', async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        'HTTP/1.1 403 Forbidden\r\n\r\n',
        'the proxy refused CONNECT to api.example.com:443 with status 403',
      ],
      ['HTTP/1.0 502 Bad Gateway\r\nVia: x\r\n\r\n', 'with status 502'],
      ['SSH-2.0-OpenSSH\r\n\r\n', "the proxy's answer to CONNECT is not HTTP"],
      ['HTTP/1.1 200\r\n\r\n', 'dialed'],
      ['HTTP/2 200\r\n\r\n', 'not HTTP'],
      ['HTTP/1.1 200 OK', 'the proxy closed the connection before its answer was whole'],
      [`HTTP/1.1 200 OK\r\nX: ${'a'.repeat(20 * 1024)}`, 'longer than any proxy sends'],
    ]
    for (const [answer, reason] of cases) {
      const proxy = await httpProxy(() => answer)
      try {
        const via = { password: undefined, proxy: proxyAt('http', proxy.port) }
        assert.include(reasonOf(await through(via, 'api.example.com')), reason, answer.slice(0, 40))
      } finally {
        await proxy.stop()
      }
    }
  })

  it('reads an answer that comes a byte at a time', async () => {
    const server = createServer(socket => {
      const read = reader(socket)
      void (async () => {
        await read.until('\r\n\r\n')
        for (const byte of Buffer.from('HTTP/1.1 200 OK\r\n\r\nhi')) {
          socket.write(Buffer.from([byte]))
          await Bun.sleep(1)
        }
      })()
    })
    const port = await listening(server)
    try {
      const result = await through(
        { password: undefined, proxy: proxyAt('http', port) },
        'api.example.com',
        443,
        {
          expect: 2,
          send: '',
        },
      )
      assert.strictEqual('failed' in result ? result.failed : result.early + result.received, 'hi')
    } finally {
      await closing(server)
    }
  })

  it('speaks TLS to an https:// proxy, and refuses one whose certificate it cannot check', () =>
    withDir(async dir => {
      const tls = identity(dir, ['127.0.0.1'])
      const proxy = await httpProxy(() => 'HTTP/1.1 200 OK\r\n\r\nover tls', {}, tls)
      try {
        assert.deepStrictEqual(
          await through(
            { ca: tls.cert, password: undefined, proxy: proxyAt('https', proxy.port) },
            'api.example.com',
          ),
          { early: 'over tls', received: '' },
        )
        assert.match(proxy.asked[0]?.connect ?? '', /^CONNECT api\.example\.com:443 /)
        // Without the authority, against Bun's own: the proxy is never sent the CONNECT.
        assert.strictEqual(
          reasonOf(
            await through(
              { password: undefined, proxy: proxyAt('https', proxy.port) },
              'api.example.com',
            ),
          ),
          "the proxy's certificate is not valid for 127.0.0.1",
        )
        assert.strictEqual(proxy.asked.length, 1)
      } finally {
        await proxy.stop()
      }
    }))

  it('fails a proxy that never answers once the signal aborts, and closes the connection to it', async () => {
    let closed = 0
    const server = createServer(socket => {
      // Read, and never answer: a socket nothing reads never reads the end.
      socket.resume()
      socket.on('error', () => undefined)
      socket.on('close', () => {
        closed++
      })
    })
    const port = await listening(server)
    try {
      const abort = new AbortController()
      const pending = through(
        { password: undefined, proxy: proxyAt('http', port) },
        'api.example.com',
        443,
        {
          signal: abort.signal,
        },
      )
      await Bun.sleep(100)
      abort.abort()
      assert.strictEqual(
        reasonOf(await pending),
        'the proxy did not answer for api.example.com:443',
      )
      for (let attempt = 0; attempt < 50; attempt++) {
        if (closed > 0) break
        await Bun.sleep(10)
      }
      assert.strictEqual(closed, 1)
    } finally {
      await closing(server)
    }
  })

  it('says so when nothing listens where the proxy is named', async () => {
    const server = createServer()
    const port = await listening(server)
    await closing(server)
    assert.strictEqual(
      reasonOf(
        await through({ password: undefined, proxy: proxyAt('http', port) }, 'api.example.com'),
      ),
      `the proxy at http://127.0.0.1:${String(port)} refused the connection`,
    )
  })
})

describe('Broker.dial, through a SOCKS5 proxy', () => {
  const plain = (port: number, scheme: Broker.ProxyScheme = 'socks5h'): Broker.ProxyRoute => ({
    password: undefined,
    proxy: proxyAt(scheme, port),
  })

  it('sends a name, an IPv4 address and an IPv6 address each as its own type', async () => {
    const proxy = await socksProxy({ after: 'hello' })
    try {
      assert.deepStrictEqual(await through(plain(proxy.port), 'api.example.com'), {
        early: 'hello',
        received: '',
      })
      await through(plain(proxy.port, 'socks5'), '93.184.215.14', 8443)
      await through(plain(proxy.port, 'socks5'), '2001:db8::1')
      assert.deepStrictEqual(
        proxy.asked.map(({ connect, offered, type }) => [connect, type, offered]),
        [
          ['api.example.com:443', 3, [0]],
          ['93.184.215.14:8443', 1, [0]],
          ['2001:db8:0:0:0:0:0:1:443', 4, [0]],
        ],
      )
    } finally {
      await proxy.stop()
    }
  })

  it('carries the destination’s bytes both ways, after a reply that comes a byte at a time', async () => {
    const proxy = await socksProxy({
      dribble: true,
      reply: [5, 0, 0, 3, 4, ...Buffer.from('bind'), 0, 80],
    })
    try {
      assert.deepStrictEqual(
        await through(plain(proxy.port), 'api.example.com', 443, { expect: 4, send: 'ping' }),
        {
          early: '',
          received: 'ping',
        },
      )
    } finally {
      await proxy.stop()
    }
  })

  it('authenticates by RFC 1929 when it names a user, and says when that is refused', async () => {
    const accepting = await socksProxy({ method: 2 })
    const refusing = await socksProxy({ auth: 1, method: 2 })
    try {
      const as = (port: number) => ({ password: 'right', proxy: proxyAt('socks5h', port, 'me') })
      assert.strictEqual(reasonOf(await through(as(accepting.port), 'api.example.com')), 'dialed')
      assert.deepStrictEqual(accepting.asked[0]?.user, { name: 'me', password: 'right' })
      assert.deepStrictEqual(accepting.asked[0]?.offered, [0, 2])
      assert.strictEqual(
        reasonOf(await through(as(refusing.port), 'api.example.com')),
        'the proxy refused its user name and password',
      )
    } finally {
      await accepting.stop()
      await refusing.stop()
    }
  })

  it('names why a proxy takes no method offered, or chooses one that was not', async () => {
    const none = await socksProxy({ method: 0xff })
    const unasked = await socksProxy({ method: 2 })
    try {
      assert.strictEqual(
        reasonOf(await through(plain(none.port), 'api.example.com')),
        'the proxy requires authentication, and `upstreamProxy` names no user',
      )
      assert.strictEqual(
        reasonOf(
          await through(
            { password: 'p', proxy: proxyAt('socks5h', none.port, 'me') },
            'api.example.com',
          ),
        ),
        'the proxy takes neither no authentication nor a user name and password',
      )
      assert.strictEqual(
        reasonOf(await through(plain(unasked.port), 'api.example.com')),
        'the proxy chose authentication method 2, which was not offered',
      )
    } finally {
      await none.stop()
      await unasked.stop()
    }
  })

  it('names every reply code RFC 1928 assigns, and one it does not', async () => {
    const reasons: Readonly<Record<number, string>> = {
      1: 'the proxy failed to connect to api.example.com:443',
      2: "the proxy's rules do not allow a connection to api.example.com:443",
      3: "the proxy has no route to api.example.com:443's network",
      4: 'the proxy cannot reach api.example.com:443',
      5: "api.example.com:443 refused the proxy's connection",
      6: 'api.example.com:443 did not answer the proxy in time',
      7: 'the proxy does not take CONNECT',
      8: "the proxy does not take api.example.com:443's type of address",
      9: 'the proxy answered with SOCKS5 reply 9, which RFC 1928 does not assign',
    }
    for (const [code, reason] of Object.entries(reasons)) {
      const proxy = await socksProxy({ reply: [5, Number(code), 0, 1, 0, 0, 0, 0, 0, 0] })
      try {
        assert.strictEqual(reasonOf(await through(plain(proxy.port), 'api.example.com')), reason)
      } finally {
        await proxy.stop()
      }
    }
  })

  it('refuses a reply that is not SOCKS5, has no type of address, or is cut short', async () => {
    const cases: ReadonlyArray<readonly [readonly number[], string]> = [
      [[4, 0, 0, 1, 0, 0, 0, 0, 0, 0], "the proxy's answer to CONNECT is not SOCKS5"],
      [[5, 0, 1, 1, 0, 0, 0, 0, 0, 0], "the proxy's answer to CONNECT is not SOCKS5"],
      [[5, 0, 0, 2, 0, 0, 0, 0, 0, 0], 'has an address of no type SOCKS5 defines'],
      [[5, 0, 0, 1, 0, 0], 'the proxy closed the connection before its answer was whole'],
      [
        [5, 0, 0, 4, 0, 0, 0, 0, 0, 0],
        'the proxy closed the connection before its answer was whole',
      ],
    ]
    for (const [reply, reason] of cases) {
      const proxy = await socksProxy({ end: true, reply })
      try {
        assert.include(
          reasonOf(await through(plain(proxy.port), 'api.example.com')),
          reason,
          JSON.stringify(reply),
        )
      } finally {
        await proxy.stop()
      }
    }
    const greetingCut = createServer(socket => {
      socket.on('error', () => undefined)
      socket.end(Buffer.from([5]))
    })
    const port = await listening(greetingCut)
    try {
      assert.strictEqual(
        reasonOf(await through(plain(port), 'api.example.com')),
        'the proxy closed the connection before its answer was whole',
      )
    } finally {
      await closing(greetingCut)
    }
    const notSocks = await httpProxy(() => undefined)
    try {
      // An HTTP proxy, which reads a SOCKS greeting as no request it knows.
      const server = createServer(socket => {
        socket.on('error', () => undefined)
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      })
      const at = await listening(server)
      assert.strictEqual(
        reasonOf(await through(plain(at), 'api.example.com')),
        "the proxy's answer is not SOCKS5",
      )
      await closing(server)
    } finally {
      await notSocks.stop()
    }
  })

  it('fails a proxy that never answers once the signal aborts', async () => {
    const proxy = await socksProxy({ silent: true })
    try {
      const abort = new AbortController()
      setTimeout(() => {
        abort.abort()
      }, 100)
      assert.strictEqual(
        reasonOf(
          await through(plain(proxy.port), 'api.example.com', 443, { signal: abort.signal }),
        ),
        'the proxy did not answer for api.example.com:443',
      )
    } finally {
      await proxy.stop()
    }
  })
})

/** Open a tunnel to `host` through the tunnel at `socketPath`: its status line, and then what `send` is answered with. */
const tunnelTo = async (
  socketPath: string,
  host: string,
  options: { readonly expect?: number; readonly send?: string } = {},
): Promise<{ readonly after: string; readonly status: string }> => {
  let received = ''
  const done = Promise.withResolvers<void>()
  const guest = await Bun.connect({
    socket: {
      close() {
        done.resolve()
      },
      data(_socket, chunk) {
        received += new TextDecoder().decode(chunk)
        const end = received.indexOf('\r\n\r\n')
        if (end !== -1 && received.length - end - 4 >= (options.expect ?? 0)) done.resolve()
      },
    },
    unix: socketPath,
  })
  guest.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`)
  if (options.send !== undefined) {
    for (let attempt = 0; attempt < 200 && !received.includes('\r\n\r\n'); attempt++)
      await Bun.sleep(10)
    guest.write(options.send)
  }
  await Promise.race([done.promise, Bun.sleep(15_000)])
  guest.end()
  const end = received.indexOf('\r\n\r\n')
  return {
    after: end === -1 ? '' : received.slice(end + 4),
    status: received.split('\r\n')[0] ?? '',
  }
}

describe('Broker.serveTunnel, through an upstream proxy', () => {
  it('under socks5://, hands the proxy the checked address, and refuses a name that resolves to a private one', () =>
    auditing(audited =>
      withDir(async dir => {
        const destination = await echo()
        const proxy = await socksProxy({ ports: { '127.0.0.1': destination.port } })
        const socketPath = join(dir, 'proxy.sock')
        // The broker resolves: this stands in for a public name's lookup, and
        // the check is the real one on a name that resolves to loopback.
        const destinations: Broker.Destinations = (host, port) =>
          host === 'pkg.example.org'
            ? Promise.resolve({ addresses: ['127.0.0.1'], port })
            : Broker.publicDestinations(host, port)
        const tunnel = Broker.serveTunnel(socketPath, 'any', destinations, undefined, undefined, {
          password: undefined,
          proxy: proxyAt('socks5', proxy.port),
        })
        try {
          assert.deepStrictEqual(
            await tunnelTo(socketPath, 'pkg.example.org', { expect: 4, send: 'ping' }),
            {
              after: 'ping',
              status: 'HTTP/1.1 200 Connection Established',
            },
          )
          assert.deepStrictEqual(
            proxy.asked.map(({ connect, type }) => [connect, type]),
            [['127.0.0.1:443', 1]],
          )
          const opened = audited.find(event => event['event'] === 'tunnel-open')
          assert.strictEqual(opened?.['address'], '127.0.0.1')
          assert.strictEqual(opened?.['proxy'], `socks5://127.0.0.1:${String(proxy.port)}`)

          const refused = await tunnelTo(socketPath, 'localhost')
          assert.strictEqual(refused.status, 'HTTP/1.1 403 Forbidden')
          assert.strictEqual(proxy.asked.length, 1)
        } finally {
          tunnel.stop(true)
          await proxy.stop()
          await destination.stop()
        }
      }),
    ))

  it('under socks5h://, hands the proxy the name unresolved, and refuses localhost', () =>
    auditing(audited =>
      withDir(async dir => {
        const destination = await echo()
        const proxy = await socksProxy({ ports: { 'pkg.example.org': destination.port } })
        const socketPath = join(dir, 'proxy.sock')
        const tunnel = Broker.serveTunnel(
          socketPath,
          ['pkg.example.org', 'localhost', 'app.localhost'],
          () => {
            throw new Error('a name the proxy resolves is not resolved here')
          },
          undefined,
          undefined,
          { password: undefined, proxy: proxyAt('socks5h', proxy.port) },
        )
        try {
          // ssh's server speaks first, and the tunnel's hello check lets a
          // session that is not TLS through.
          assert.deepStrictEqual(
            await tunnelTo(socketPath, 'pkg.example.org', { expect: 4, send: 'ping' }),
            {
              after: 'ping',
              status: 'HTTP/1.1 200 Connection Established',
            },
          )
          assert.deepStrictEqual(
            proxy.asked.map(({ connect, type }) => [connect, type]),
            [['pkg.example.org:443', 3]],
          )
          const opened = audited.find(event => event['event'] === 'tunnel-open')
          assert.isUndefined(opened?.['address'])
          assert.strictEqual(opened?.['proxy'], `socks5h://127.0.0.1:${String(proxy.port)}`)
          for (const host of ['localhost', 'app.localhost']) {
            const refused = await tunnelTo(socketPath, host)
            assert.strictEqual(refused.status, 'HTTP/1.1 403 Forbidden', host)
          }
          assert.strictEqual(proxy.asked.length, 1)
        } finally {
          tunnel.stop(true)
          await proxy.stop()
          await destination.stop()
        }
      }),
    ))

  it('passes on what a destination that speaks first sent with the proxy’s answer, after the 200', () =>
    withDir(async dir => {
      const proxy = await socksProxy({ after: 'SSH-2.0-test\r\n' })
      const socketPath = join(dir, 'proxy.sock')
      const tunnel = Broker.serveTunnel(
        socketPath,
        'any',
        Broker.publicDestinations,
        undefined,
        undefined,
        {
          password: undefined,
          proxy: proxyAt('socks5h', proxy.port),
        },
      )
      try {
        assert.deepStrictEqual(await tunnelTo(socketPath, 'ssh.example.org', { expect: 14 }), {
          after: 'SSH-2.0-test\r\n',
          status: 'HTTP/1.1 200 Connection Established',
        })
      } finally {
        tunnel.stop(true)
        await proxy.stop()
      }
    }))

  it(
    'refuses with the proxy’s reason, and ends a proxy that never answers by its deadline',
    () =>
      withDir(async dir => {
        const refusing = await httpProxy(() => 'HTTP/1.1 403 Forbidden\r\n\r\n')
        const silent = await httpProxy(() => undefined)
        const socketPath = join(dir, 'proxy.sock')
        const otherPath = join(dir, 'other.sock')
        const tunnel = Broker.serveTunnel(
          socketPath,
          'any',
          Broker.publicDestinations,
          undefined,
          undefined,
          {
            password: undefined,
            proxy: proxyAt('http', refusing.port),
          },
        )
        const stuck = Broker.serveTunnel(
          otherPath,
          'any',
          Broker.publicDestinations,
          undefined,
          undefined,
          {
            password: undefined,
            proxy: proxyAt('http', silent.port),
          },
        )
        try {
          const refused = await tunnelTo(socketPath, 'pkg.example.org')
          assert.strictEqual(refused.status, 'HTTP/1.1 502 Bad Gateway')
          const started = Date.now()
          const timedOut = await tunnelTo(otherPath, 'pkg.example.org')
          assert.strictEqual(timedOut.status, 'HTTP/1.1 504 Gateway Timeout')
          assert.isAtLeast(Date.now() - started, 9_000)
          assert.strictEqual(silent.asked.length, 1)
        } finally {
          tunnel.stop(true)
          stuck.stop(true)
          await refusing.stop()
          await silent.stop()
        }
      }),
    20_000,
  )
})

/** A profile grant at `api.example.com`: reads under `v1/` with its key, as a bearer token. */
const example: Broker.ProfileGrant = {
  credential: 'EXAMPLE_KEY',
  hosts: {
    'api.example.com': {
      allow: [{ method: ['GET'], path: 'v1/**', set: 'read' }],
      deny: [],
      send: 'bearer',
    },
  },
  profile: 'example',
}

/**
 * An HTTPS server on loopback for `api.example.com`, which answers every
 * request with its path and the `Authorization` it carried.
 */
const upstreamFor = async (dir: string) => {
  const tls = identity(dir, ['api.example.com'])
  const seen: Array<{ readonly authorization: string | null; readonly path: string }> = []
  const server = Bun.serve({
    fetch(request) {
      const { pathname } = new URL(request.url)
      seen.push({ authorization: request.headers.get('Authorization'), path: pathname })
      return new Response(`upstream ${pathname}`)
    },
    hostname: '127.0.0.1',
    port: 0,
    tls,
  })
  return { ca: tls.cert, port: server.port ?? 0, seen, stop: () => server.stop(true) }
}

describe('the broker’s own requests, with an upstream proxy', () => {
  it('sends a grant’s request, an anonymous read and a tunnel through the proxy, and a model server’s request directly', () =>
    withDir(async dir => {
      const upstream = await upstreamFor(dir)
      const destination = await echo()
      const model = Bun.serve({
        fetch: () => Response.json({ data: [] }),
        hostname: '127.0.0.1',
        port: 0,
      })
      const proxy = await httpProxy(() => splice, {
        'api.example.com': upstream.port,
        'pkg.example.org': destination.port,
      })
      const via = { password: undefined, proxy: proxyAt('http', proxy.port) }
      const bridgePath = join(dir, 'bridge.sock')
      const tlsPath = join(dir, 'tls.sock')
      const proxyPath = join(dir, 'proxy.sock')
      const grants: readonly Broker.Grant[] = [
        example,
        { name: 'local', port: model.port ?? 0, profile: 'model-server' },
      ]
      const credentials = new Map([['EXAMPLE_KEY', 'k-real']])
      const send = Broker.throughBridge(bridgePath, { ca: upstream.ca })
      const bridge = Broker.serveBridge(bridgePath, Broker.tlsNames(grants), via)
      const listener = identity(dir, ['api.example.com'])
      const plain = Broker.serveRequests(join(dir, 'http.sock'), grants, credentials, send)
      const tls = Broker.serveTls(tlsPath, grants, credentials, listener, ['api.example.com'], send)
      const tunnel = Broker.serveTunnel(
        proxyPath,
        ['pkg.example.org'],
        Broker.publicDestinations,
        { names: Broker.tlsNames(grants), socket: tlsPath },
        undefined,
        via,
      )
      try {
        const granted = await fetch('https://api.example.com/v1/items', {
          tls: { ca: listener.cert },
          unix: tlsPath,
        })
        assert.strictEqual(await granted.text(), 'upstream /v1/items')
        const anonymous = await fetch('https://api.example.com/docs', {
          tls: { ca: listener.cert },
          unix: tlsPath,
        })
        assert.strictEqual(await anonymous.text(), 'upstream /docs')
        assert.deepStrictEqual(upstream.seen, [
          { authorization: 'Bearer k-real', path: '/v1/items' },
          { authorization: null, path: '/docs' },
        ])

        const listed = await plain.fetch(new Request('http://127.0.0.1:3128/local/local/v1/models'))
        assert.strictEqual(listed.status, 200)

        assert.deepStrictEqual(
          await tunnelTo(proxyPath, 'pkg.example.org', { expect: 4, send: 'ping' }),
          {
            after: 'ping',
            status: 'HTTP/1.1 200 Connection Established',
          },
        )

        // `fetch` keeps the first connection alive for the second request, so
        // the proxy was asked once for the upstream, once for the tunnel, and
        // never for the model server.
        assert.deepStrictEqual(
          proxy.asked.map(({ connect }) => connect.split('\r\n')[0]),
          ['CONNECT api.example.com:443 HTTP/1.1', 'CONNECT pkg.example.org:443 HTTP/1.1'],
        )
      } finally {
        tunnel.stop(true)
        await tls.stop(true)
        await plain.stop(true)
        bridge.stop(true)
        await proxy.stop()
        await model.stop(true)
        await destination.stop()
        await upstream.stop()
      }
    }))

  it('carries nothing for a name no grant reaches, nor anything that is not TLS', () =>
    auditing(audited =>
      withDir(async dir => {
        const proxy = await httpProxy(() => 'HTTP/1.1 200 OK\r\n\r\n')
        const bridgePath = join(dir, 'bridge.sock')
        const bridge = Broker.serveBridge(bridgePath, ['api.example.com'], {
          password: undefined,
          proxy: proxyAt('http', proxy.port),
        })
        try {
          const elsewhere = await fetch('https://elsewhere.example/', { unix: bridgePath }).then(
            () => 'answered',
            () => 'failed',
          )
          assert.strictEqual(elsewhere, 'failed')
          const plaintext = await fetch('http://api.example.com/', { unix: bridgePath }).then(
            () => 'answered',
            () => 'failed',
          )
          assert.strictEqual(plaintext, 'failed')
          assert.strictEqual(proxy.asked.length, 0)
          assert.deepStrictEqual(
            audited
              .filter(event => event['event'] === 'bridge-error')
              .map(event => event['reason']),
            [
              'the TLS ClientHello names a host no grant reaches',
              'what arrived is not a TLS ClientHello',
            ],
          )
        } finally {
          bridge.stop(true)
          await proxy.stop()
        }
      }),
    ))

  it('ends a request whose proxy fails, naming the reason in the log', () =>
    auditing(audited =>
      withDir(async dir => {
        const proxy = await socksProxy({ reply: [5, 2, 0, 1, 0, 0, 0, 0, 0, 0] })
        const bridgePath = join(dir, 'bridge.sock')
        const bridge = Broker.serveBridge(bridgePath, ['api.example.com'], {
          password: undefined,
          proxy: proxyAt('socks5h', proxy.port),
        })
        try {
          const outcome = await fetch('https://api.example.com/', { unix: bridgePath }).then(
            () => 'answered',
            () => 'failed',
          )
          assert.strictEqual(outcome, 'failed')
          assert.deepStrictEqual(
            audited
              .filter(event => event['event'] === 'bridge-error')
              .map(({ host, reason }) => ({ host, reason })),
            [
              {
                host: 'api.example.com',
                reason: "the proxy's rules do not allow a connection to api.example.com:443",
              },
            ],
          )
        } finally {
          bridge.stop(true)
          await proxy.stop()
        }
      }),
    ))

  it('sends no CONNECT of its own down the bridge, with HTTPS_PROXY set in its environment', () =>
    withDir(async dir => {
      // In a process of its own, since Bun reads the proxy variables from the
      // environment it starts with. `trap` is where they point; nothing should
      // reach it, and the bridge refuses any session that is not TLS.
      const upstream = await upstreamFor(dir)
      const proxy = await httpProxy(() => splice, { 'api.example.com': upstream.port })
      let trapped = 0
      const trap = createServer(socket => {
        trapped++
        socket.destroy()
      })
      const trapPort = await listening(trap)
      const script = join(dir, 'bridged.ts')
      writeFileSync(
        script,
        [
          `import * as Broker from ${JSON.stringify(fileURLToPath(new URL('broker.ts', import.meta.url)))}`,
          `const [bridgePath, port, ca] = [process.argv[2] ?? '', Number(process.argv[3]), process.argv[4] ?? '']`,
          `const bridge = Broker.serveBridge(bridgePath, ['api.example.com'], { password: undefined, proxy: { host: '127.0.0.1', port, scheme: 'http' } })`,
          `const response = await Broker.throughBridge(bridgePath, { ca })('https://api.example.com/v1/items', { method: 'GET' })`,
          `process.stdout.write(String(response.status) + ' ' + (await response.text()))`,
          `bridge.stop(true)`,
        ].join('\n'),
      )
      try {
        const child = Bun.spawn(
          [process.execPath, script, join(dir, 'bridge.sock'), String(proxy.port), upstream.ca],
          {
            env: {
              HTTPS_PROXY: `http://127.0.0.1:${String(trapPort)}`,
              HTTP_PROXY: `http://127.0.0.1:${String(trapPort)}`,
              PATH: process.env['PATH'] ?? '',
              https_proxy: `http://127.0.0.1:${String(trapPort)}`,
            },
            stderr: 'pipe',
            stdout: 'pipe',
          },
        )
        const [code, out, err] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        assert.strictEqual(code, 0, err)
        assert.strictEqual(out, '200 upstream /v1/items')
        assert.strictEqual(trapped, 0)
        assert.strictEqual(proxy.asked.length, 1)
      } finally {
        await closing(trap)
        await proxy.stop()
        await upstream.stop()
      }
    }))
})

describe('Broker, run as a program, with an upstream proxy', () => {
  const program = fileURLToPath(new URL('broker.ts', import.meta.url))

  /** Start the broker the way its unit does, with these credentials loaded. */
  const start = (
    dir: string,
    args: readonly string[],
    credentials: Record<string, string> = {},
  ) => {
    const loaded = mkdtempSync(join(dir, 'credentials-'))
    for (const [name, value] of Object.entries(credentials)) {
      writeFileSync(join(loaded, name), value)
    }
    return Bun.spawn([process.execPath, program, ...args], {
      env: { CREDENTIALS_DIRECTORY: loaded },
      stderr: 'pipe',
      stdout: 'pipe',
    })
  }
  const proxy = JSON.stringify({ host: 'proxy.example', port: 1080, scheme: 'socks5h', user: 'me' })

  it('refuses a proxy without a bridge or the reverse, one it cannot read, and a user without a password', () =>
    withDir(async dir => {
      const socket = join(dir, 'http.sock')
      const bridge = join(dir, 'bridge.sock')
      for (const [args, credentials, code, says] of [
        [[socket, '--upstream-proxy', proxy], {}, 64, 'go together'],
        [[socket, '--bridge', bridge], {}, 64, 'go together'],
        [[socket, '--upstream-proxy', '{"scheme":"socks4"}', '--bridge', bridge], {}, 78, 'socks4'],
        [
          [socket, '--upstream-proxy', proxy, '--bridge', bridge],
          {},
          78,
          'upstream-proxy.password was not loaded',
        ],
        [
          [socket, '--upstream-proxy', proxy, '--bridge', bridge],
          { 'upstream-proxy.password': 'p'.repeat(256) },
          78,
          'upstream-proxy.password must be 1 to 255 bytes',
        ],
      ] as const) {
        const broker = start(dir, args, credentials)
        assert.strictEqual(await broker.exited, code, JSON.stringify(args))
        assert.include(await new Response(broker.stderr).text(), says)
      }
    }))

  it('serves the bridge, and names the proxy and its user but never the password', () =>
    withDir(async dir => {
      const socket = join(dir, 'http.sock')
      const bridge = join(dir, 'bridge.sock')
      const broker = start(dir, [socket, '--upstream-proxy', proxy, '--bridge', bridge], {
        'upstream-proxy.password': 'hunter2',
      })
      try {
        const out = broker.stdout.getReader()
        const { value } = await out.read()
        const line = new TextDecoder().decode(value)
        const ready = fieldsOf(JSON.parse(line.split('\n')[0] ?? ''))
        assert.strictEqual(ready['event'], 'listening')
        assert.strictEqual(ready['proxy'], 'socks5h://proxy.example:1080')
        assert.strictEqual(ready['proxyUser'], 'me')
        assert.deepStrictEqual(ready['credentials'], [])
        assert.notInclude(line, 'hunter2')
        assert.isTrue(existsSync(bridge))
        out.releaseLock()
      } finally {
        broker.kill()
        await broker.exited
      }
    }))
})
