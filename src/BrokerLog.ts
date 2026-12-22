import { DateTime, Effect, FileSystem, Option, Predicate, Schema, Stream } from 'effect'
import * as path from 'node:path'

import * as BootLog from './BootLog.ts'
import * as Format from './Format.ts'

/**
 * A project's broker log, read back: what its guest asked for, and what was
 * refused and why.
 *
 * `audit` in `broker.ts` writes the lines and says what each field means. Much
 * of what they hold the guest chose, a host it asked for or a path a reason
 * quotes, so nothing here is printed but through `Format.cell`.
 */
export class BrokerLogError extends Schema.TaggedError<BrokerLogError>()('BrokerLogError', {
  message: Schema.String,
}) {}

/** The broker's file in a boot record. */
const FILE = 'broker.log'

/** The events a line can be, in the order a reader meets them. */
export const EVENTS = [
  'listening',
  'tls-listening',
  'tunnel-listening',
  'allow',
  'deny',
  'response',
  'error',
  'tunnel-open',
  'tunnel-deny',
  'tunnel-close',
  'bridge-error',
] as const

/** The events that are the broker saying no. */
const REFUSED: readonly string[] = ['deny', 'tunnel-deny']

/** One line of the log. */
export interface Entry {
  /** When, as the log has it, or empty for a line that is no event. */
  readonly at: string
  /**
   * The credential, for a request made with one. An answer's line carries only
   * the request's number, so this and `host` are its request's.
   */
  readonly credential: string | undefined
  /** `undefined` for a line that is no event: what the broker printed as it failed, say. */
  readonly event: string | undefined
  readonly fields: Readonly<Record<string, unknown>>
  /** The host asked for, without a port. */
  readonly host: string | undefined
  readonly refused: boolean
  readonly text: string
}

const decodeLine = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))

const text = (value: unknown): string | undefined =>
  Predicate.isString(value) ? value : Predicate.isNumber(value) ? String(value) : undefined

const list = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter(Predicate.isString) : []

/** A tunnel's `host:port` without the port. */
const hostOf = (target: string): string => target.replace(/:\d+$/, '')

/**
 * Read lines in the order the broker wrote them. A reader is kept for a whole
 * log, since an answer names its request by number alone, and the numbers start
 * again with each broker.
 */
export const reader = (): ((line: string) => Entry) => {
  const asked = new Map<
    string,
    { readonly credential: string | undefined; readonly host: string | undefined }
  >()
  return line => {
    const value = Option.getOrUndefined(decodeLine(line))
    const fields = Predicate.isObject(value) && !Array.isArray(value) ? { ...value } : {}
    const event = text(Reflect.get(fields, 'event'))
    if (event === undefined) {
      return {
        at: '',
        credential: undefined,
        event,
        fields: {},
        host: undefined,
        refused: false,
        text: line,
      }
    }
    const field = (name: string): string | undefined => text(Reflect.get(fields, name))
    if (event.endsWith('listening')) asked.clear()
    const id = field('id')
    // A tunnel's numbers and a request's are counted apart.
    const key = id === undefined || event.startsWith('tunnel-') ? undefined : id
    const target = field('target')
    const own = {
      credential: field('credential'),
      host: field('host') ?? (target === undefined ? undefined : hostOf(target)),
    }
    const request = key === undefined ? undefined : asked.get(key)
    if (key !== undefined) {
      if (event === 'allow') asked.set(key, own)
      else asked.delete(key)
    }
    return {
      at: field('t') ?? '',
      credential: own.credential ?? request?.credential,
      event,
      fields,
      host: own.host ?? request?.host,
      refused: REFUSED.includes(event),
      text: line,
    }
  }
}

/** Which lines to show. A line has to meet every kind of condition given, by any one of its values. */
export interface Filter {
  readonly credentials: readonly string[]
  readonly events: readonly string[]
  /** Host names, each standing for itself and every name beneath it. */
  readonly hosts: readonly string[]
  readonly refused: boolean
}

const beneath = (host: string, name: string): boolean => {
  const [asked, wanted] = [host.toLowerCase(), name.toLowerCase()]
  return asked === wanted || asked.endsWith(`.${wanted}`)
}

export const matches = (filter: Filter, entry: Entry): boolean => {
  const { credential, event, host } = entry
  return (
    (!filter.refused || entry.refused) &&
    (filter.events.length === 0 || (event !== undefined && filter.events.includes(event))) &&
    (filter.hosts.length === 0 ||
      (host !== undefined && filter.hosts.some(name => beneath(host, name)))) &&
    (filter.credentials.length === 0 ||
      (credential !== undefined && filter.credentials.includes(credential)) ||
      list(entry.fields['credentials']).some(held => filter.credentials.includes(held)))
  )
}

const joined = (parts: ReadonlyArray<string | undefined>): string =>
  parts.filter(part => part !== undefined && part !== '').join(' ')

/** What an event says, after its time and the word for it. */
const said = (entry: Entry): readonly [word: string, rest: string] => {
  const field = (name: string) => text(entry.fields[name])
  const known = (name: string, before: string, after = '') => {
    const value = field(name)
    return value === undefined ? undefined : `${before}${value}${after}`
  }
  const number = (name: string) => {
    const value = entry.fields[name]
    return Predicate.isNumber(value) ? value : undefined
  }
  const took = number('ms') === undefined ? undefined : `in ${String(number('ms'))}ms`
  const where = field('target') ?? entry.host
  switch (entry.event) {
    case 'listening': {
      const held = list(entry.fields['credentials'])
      return [
        'started',
        joined([
          held.length === 0
            ? 'the broker, holding no credential'
            : `the broker, holding ${held.join(', ')}`,
          known('proxy', 'through '),
        ]),
      ]
    }
    case 'tls-listening':
      return ['answers', list(entry.fields['names']).join(', ')]
    case 'tunnel-listening': {
      const named = list(entry.fields['destinations'])
      return [
        'tunnels',
        field('destinations') === 'any'
          ? 'to any public name'
          : named.length === 0
            ? 'to nothing but the names the broker answers'
            : `to ${named.join(', ')}`,
      ]
    }
    case 'allow':
      return [
        'allowed',
        joined([
          where,
          field('operation'),
          known('mcp', ''),
          field('name'),
          known('rule', ''),
          known('scope', 'for '),
          known('model', 'model '),
          known('server', 'server '),
          entry.credential === undefined ? 'with no credential' : `with ${entry.credential}`,
          known('set', '(set ', ')'),
        ]),
      ]
    case 'deny':
    case 'tunnel-deny':
      return [
        'REFUSED',
        joined([
          where === undefined ? undefined : `${where}:`,
          field('reason'),
          known('status', '(', ')'),
        ]),
      ]
    case 'response':
      return ['answered', joined([where, field('status'), Format.bytes(number('bytes')), took])]
    case 'error':
    case 'bridge-error':
      return [
        'failed',
        joined([
          where === undefined ? undefined : `${where}:`,
          field('reason'),
          known('upstream', '(the upstream said ', ')'),
          took,
        ]),
      ]
    case 'tunnel-open':
      return [
        'opened',
        joined([
          where,
          entry.fields['answered'] === true ? 'to the broker itself' : known('address', 'at '),
          known('proxy', 'through '),
        ]),
      ]
    case 'tunnel-close':
      return [
        'closed',
        joined([
          where === undefined ? undefined : `${where}:`,
          `${Format.bytes(number('bytesIn'))} in, ${Format.bytes(number('bytesOut'))} out,`,
          `${Format.duration(number('ms'))},`,
          field('reason'),
        ]),
      ]
    // A line of a kind this does not know is shown as it is, not dropped.
    default:
      return [entry.event ?? '', entry.text]
  }
}

/** Made once: it takes longer than all the rest of a line does. */
const here = DateTime.zoneMakeLocal()

/** A time in the machine's own zone, to the second, or as it was written if it is none. */
export const localTime = (iso: string): string =>
  Option.match(DateTime.make(iso), {
    onNone: () => iso,
    onSome: at =>
      DateTime.formatIsoZoned(DateTime.setZone(at, here))
        .slice(0, 'YYYY-MM-DDTHH:MM:SS'.length)
        .replace('T', ' '),
  })

/** One entry as one line, a refusal's word in capitals so that it stands out in any terminal. */
export const render = (entry: Entry, time: (iso: string) => string = localTime): string => {
  if (entry.event === undefined) return Format.cell(entry.text)
  const [word, rest] = said(entry)
  return Format.cell(`${time(entry.at)}  ${word.padEnd(8)}  ${rest}`)
}

/**
 * The newest log a broker of this project's wrote, or `undefined` for none. Not
 * always the latest boot record's: an `up` that found the broker running, or an
 * `igloo fallback`, leaves a newer record with no broker in it.
 */
const newest = Effect.fnUntraced(function* (logDir: string) {
  const fs = yield* FileSystem.FileSystem
  for (const boot of (yield* BootLog.boots(logDir)).toReversed()) {
    const file = path.join(logDir, boot, FILE)
    if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) return file
  }
  return undefined
})

/**
 * Hand each line of the project's log to `each`, in order, from the newest log's
 * first.
 *
 * With `follow` it goes on: to what the broker writes next, and to the log of
 * the next boot once a broker writes one, after what was left of this one. A
 * broker started again in the same boot adds to the same file. It then never
 * returns, and a project with no log yet is waited for.
 */
export const read = Effect.fnUntraced(function* <E, R>(
  logDir: string,
  follow: boolean,
  each: (line: string) => Effect.Effect<void, E, R>,
) {
  const fs = yield* FileSystem.FileSystem
  let file: string | undefined
  let offset = 0
  let decoder = new TextDecoder()
  let partial = ''

  const drain = Effect.fnUntraced(function* (from: string) {
    yield* fs.stream(from, { offset }).pipe(
      Stream.mapError(() => new BrokerLogError({ message: `cannot read ${from}` })),
      Stream.runForEach(chunk =>
        Effect.gen(function* () {
          offset += chunk.byteLength
          const lines = `${partial}${decoder.decode(chunk, { stream: true })}`.split('\n')
          partial = lines.pop() ?? ''
          for (const line of lines) if (line !== '') yield* each(line)
        }),
      ),
    )
  })
  // A broker killed as it wrote leaves a last line with no end.
  const finish = Effect.suspend(() => {
    const last = partial
    partial = ''
    return last === '' ? Effect.void : each(last)
  })

  while (true) {
    const now = yield* newest(logDir)
    if (now === undefined && !follow) {
      return yield* new BrokerLogError({
        message: `no broker has run for this project: ${logDir} has no ${FILE}. A VM has one only when its policy brokers a credential or lets it reach the network`,
      })
    }
    if (file !== undefined && now !== file) {
      // The old record may be pruned by now, and then has nothing more to give.
      yield* drain(file).pipe(Effect.catchTag('BrokerLogError', () => Effect.void))
      yield* finish
    }
    if (now !== undefined) {
      if (now !== file) {
        file = now
        offset = 0
        decoder = new TextDecoder()
      }
      yield* drain(now)
    }
    if (!follow) return yield* finish
    yield* Effect.sleep('500 millis')
  }
})
