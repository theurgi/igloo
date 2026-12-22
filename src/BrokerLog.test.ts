import { BunServices } from '@effect/platform-bun'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, FileSystem, Result, Schedule } from 'effect'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'

import * as BrokerLog from './BrokerLog.ts'

const line = (fields: Readonly<Record<string, unknown>>): string =>
  JSON.stringify({ t: '2026-01-02T03:04:05.678Z', ...fields })

const all: BrokerLog.Filter = { credentials: [], events: [], hosts: [], refused: false }

/** Lines read by one reader, as `igloo log` shows them, with the time left out. */
const shown = (
  lines: ReadonlyArray<Readonly<Record<string, unknown>>>,
  filter: Partial<BrokerLog.Filter> = {},
): readonly string[] => {
  const read = BrokerLog.reader()
  return lines
    .map(fields => read(line(fields)))
    .filter(entry => BrokerLog.matches({ ...all, ...filter }, entry))
    .map(entry => BrokerLog.render(entry, () => '-'))
}

const session = [
  { event: 'tls-listening', names: ['api.github.com', 'github.com'], socket: '/s' },
  { destinations: ['pypi.org'], event: 'tunnel-listening', socket: '/s' },
  { credentials: ['GITHUB_TOKEN'], event: 'listening', grants: [], socket: '/s' },
  { answered: true, event: 'tunnel-open', id: 1, target: 'api.github.com:443' },
  {
    credential: 'GITHUB_TOKEN',
    event: 'allow',
    host: 'api.github.com',
    id: 1,
    profile: 'github',
    rule: 'GET repos/{repo}/**',
    scope: 'you/api',
    set: 'read',
  },
  { bytes: 2048, event: 'response', id: 1, ms: 120, status: 200 },
  { event: 'deny', host: 'api.github.com', id: 2, reason: 'no grant covers it', status: 403 },
  { event: 'allow', host: 'github.com', id: 3, operation: 'fetch', scope: 'them/lib' },
  { event: 'error', id: 3, ms: 30_000, reason: 'upstream unreachable' },
  { address: '151.101.0.223', event: 'tunnel-open', id: 2, target: 'pypi.org:443' },
  {
    event: 'tunnel-deny',
    id: 3,
    reason: 'example.com is not in tunnel',
    status: 403,
    target: 'example.com:443',
  },
  {
    bytesIn: 1024,
    bytesOut: 512,
    event: 'tunnel-close',
    id: 2,
    ms: 61_000,
    reason: 'guest closed',
    target: 'pypi.org:443',
  },
]

describe('BrokerLog.EVENTS', () => {
  it('is every event the broker writes', () => {
    const source = readFileSync(new URL('broker.ts', import.meta.url), 'utf8')
    const written = [...source.matchAll(/\bevent: '([a-z-]+)'/g)].map(found => found[1] ?? '')
    assert.deepStrictEqual([...new Set(written)].toSorted(), [...BrokerLog.EVENTS].toSorted())
  })
})

describe('BrokerLog.render', () => {
  it('is a line for each event, with a refusal in capitals', () => {
    assert.deepStrictEqual(shown(session), [
      '-  answers   api.github.com, github.com',
      '-  tunnels   to pypi.org',
      '-  started   the broker, holding GITHUB_TOKEN',
      '-  opened    api.github.com:443 to the broker itself',
      '-  allowed   api.github.com GET repos/{repo}/** for you/api with GITHUB_TOKEN (set read)',
      '-  answered  api.github.com 200 2.0K in 120ms',
      '-  REFUSED   api.github.com: no grant covers it (403)',
      '-  allowed   github.com fetch for them/lib with no credential',
      '-  failed    github.com: upstream unreachable in 30000ms',
      '-  opened    pypi.org:443 at 151.101.0.223',
      '-  REFUSED   example.com:443: example.com is not in tunnel (403)',
      '-  closed    pypi.org:443: 1.0K in, 512B out, 1m, guest closed',
    ])
  })

  it('shows a line that is no event, or of a kind it does not know, as it is', () => {
    const read = BrokerLog.reader()
    for (const text of ['error: out of memory', '[1,2]', '"text"', '{"no":"event"}']) {
      assert.strictEqual(
        BrokerLog.render(read(text), () => '-'),
        text,
      )
    }
    assert.include(shown([{ event: 'later', what: 'new' }])[0], '"what":"new"')
  })

  it('prints nothing a terminal would act on, whatever the guest asked for', () => {
    const hostile = 'a\u001b]0;owned\u0007b\u001b[2J\u009b31m\r\n\u202egro.elpmaxe\u0000'
    const lines = shown([
      { event: 'tunnel-deny', id: 1, reason: `${hostile} is not listed`, target: `${hostile}:443` },
      { event: 'deny', host: hostile, id: 2, reason: hostile, status: 403 },
      { event: 'allow', host: 'h', id: 3, model: hostile, name: hostile, operation: 'chat' },
      { event: hostile },
    ])
    assert.strictEqual(lines.length, 4)
    // oxlint-disable-next-line no-control-regex -- control characters are what this looks for
    for (const text of lines) assert.isFalse(/[\u0000-\u001f\u007f-\u009f\u202e]/.test(text), text)
    const raw = BrokerLog.reader()(`panic: ${hostile}`)
    // oxlint-disable-next-line no-control-regex -- control characters are what this looks for
    assert.isFalse(/[\u0000-\u001f\u007f-\u009f\u202e]/.test(BrokerLog.render(raw)))
  })
})

describe('BrokerLog.matches', () => {
  it('keeps the refusals', () => {
    assert.deepStrictEqual(shown(session, { refused: true }), [
      '-  REFUSED   api.github.com: no grant covers it (403)',
      '-  REFUSED   example.com:443: example.com is not in tunnel (403)',
    ])
  })

  it('knows an answer by its request, for its host and its credential', () => {
    assert.deepStrictEqual(
      shown(session, { credentials: ['GITHUB_TOKEN'] }).map(text => text.split(/ +/)[1]),
      ['started', 'allowed', 'answered'],
    )
    // github.com stands for api.github.com too, and a tunnel's port is no part
    // of its name.
    assert.strictEqual(shown(session, { hosts: ['GitHub.com'] }).length, 6)
    assert.strictEqual(shown(session, { hosts: ['pypi.org'] }).length, 2)
    assert.strictEqual(shown(session, { hosts: ['hub.com'] }).length, 0)
  })

  it('takes any of one kind of condition, and all of the kinds', () => {
    assert.strictEqual(shown(session, { events: ['allow', 'error'] }).length, 3)
    assert.deepStrictEqual(shown(session, { events: ['allow'], hosts: ['api.github.com'] }), [
      '-  allowed   api.github.com GET repos/{repo}/** for you/api with GITHUB_TOKEN (set read)',
    ])
  })

  it('does not take a new broker’s numbers for the last one’s', () => {
    const lines = shown([
      { credential: 'A', event: 'allow', host: 'a.example', id: 1, operation: 'x' },
      { credentials: [], event: 'listening' },
      { event: 'error', id: 1, reason: 'late' },
    ])
    assert.strictEqual(lines[2], '-  failed    late')
  })
})

describe('BrokerLog.read', () => {
  const boot = (n: number) => `2026-01-0${String(n)}T00-00-00-000Z-abcd`

  const project = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const logDir = yield* fs.makeTempDirectoryScoped()
    const write = Effect.fnUntraced(function* (n: number, text: string) {
      yield* fs.makeDirectory(path.join(logDir, boot(n)), { recursive: true })
      yield* fs.writeFileString(path.join(logDir, boot(n), 'broker.log'), text, { flag: 'a' })
    })
    return { fs, logDir, write }
  })

  it.effect('reads the newest log a broker wrote, though a later record has none', () =>
    Effect.gen(function* () {
      const { fs, logDir, write } = yield* project
      const seen: Array<string> = []
      const read = BrokerLog.read(logDir, false, text => Effect.sync(() => seen.push(text)))

      const none = yield* Effect.result(read)
      assert.isTrue(Result.isFailure(none) && none.failure.message.includes('no broker has run'))

      yield* write(1, 'old\n')
      // The last line has no end, as one a killed broker was writing has not.
      yield* write(2, 'one\n\ntwo\ncut')
      yield* fs.makeDirectory(path.join(logDir, boot(3)))
      yield* read
      assert.deepStrictEqual(seen, ['one', 'two', 'cut'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live('follows a log across a restarted broker and a new boot', () =>
    Effect.gen(function* () {
      const { logDir, write } = yield* project
      const seen: Array<string> = []
      const until = (count: number) =>
        Effect.suspend(() =>
          seen.length >= count ? Effect.void : Effect.fail('not yet' as const),
        ).pipe(Effect.retry(Schedule.spaced('50 millis')), Effect.timeout('10 seconds'))

      const following = yield* BrokerLog.read(logDir, true, text =>
        Effect.sync(() => seen.push(text)),
      ).pipe(Effect.forkScoped)
      yield* write(1, 'first\nhal')
      yield* until(1)
      // The rest of a line, split inside a character, and then the restarted
      // broker's, in the same file.
      yield* write(1, 'f é\nrestarted\n')
      yield* until(3)
      yield* write(1, 'last of the old\n')
      yield* write(2, 'new boot\n')
      yield* until(5)
      yield* write(2, 'more\n')
      yield* until(6)
      yield* Fiber.interrupt(following)
      assert.deepStrictEqual(seen, [
        'first',
        'half é',
        'restarted',
        'last of the old',
        'new boot',
        'more',
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})
