/**
 * Named lists of sites: a name for hostnames that go together, such as a
 * registry's index and the host its downloads come from, which `network`
 * names as `@name`.
 *
 * Three places define them, as they define profiles: igloo's own, read from
 * the JSON its package carries; the user layer's, which may replace one of
 * igloo's; and a project's, for that project alone. Which may define what is
 * `Config.compose`'s. Defining a list lets nothing through: a VM reaches its
 * hosts only where a layer's `network` names it.
 *
 * A list may name other lists. Expanding one leaves hostnames alone, so the
 * broker is sent hostnames and never a list's name.
 */

import { Effect, FileSystem, Predicate, Result, Schema } from 'effect'

import { isHostname } from './broker.ts'

export class SitesError extends Schema.TaggedError<SitesError>()('SitesError', {
  message: Schema.String,
}) {}

/** Lists by name, each entry a hostname or another list's `@name`. */
export type Lists = ReadonlyMap<string, readonly string[]>

/**
 * What a list may be called. The `@` that names one is never part of a
 * hostname, so no list's name can be mistaken for a site.
 */
export const isName = (value: string): boolean => /^[a-z0-9][a-z0-9-]*$/.test(value)

/**
 * Why `entry` of `key` cannot be read, or `undefined` for a hostname or a
 * list's `@name`.
 *
 * A hostname is checked by exactly the rule the broker applies, imported
 * rather than restated: a drift between the two would present as a site
 * accepted here and refused at the moment it is used. No scheme, no port and
 * no wildcard: a site is a host, and a registry's downloads usually come from
 * a different name than its index, so both are listed.
 */
export const entryProblem = (where: string, key: string, entry: string): string | undefined => {
  if (entry.startsWith('@')) {
    return isName(entry.slice(1))
      ? undefined
      : `${where}: \`${entry}\` in \`${key}\` is not a list's name. After the \`@\`, use lowercase letters, digits and \`-\`, starting with a letter or digit.`
  }
  return isHostname(entry.toLowerCase())
    ? undefined
    : `${where}: \`${entry}\` in \`${key}\` is not a hostname. Write the host alone — no scheme, no port, no wildcard — as in "files.pythonhosted.org", or a list of them by its name, as in "@pypi". Only port 443 is tunnelled, and a name matches exactly, so a registry's download host has to be listed beside its index.`
}

/** `raw` as a list of hostnames and `@name`s, or why it is not one. */
export const readEntries = (
  where: string,
  key: string,
  raw: unknown,
): Result.Result<readonly string[], string> => {
  if (!Array.isArray(raw) || !raw.every(item => typeof item === 'string' && item !== '')) {
    return Result.fail(
      `${where}: \`${key}\` must be a list of sites, each a hostname or a list's \`@name\`, not ${JSON.stringify(raw)}.`,
    )
  }
  const entries = raw as readonly string[]
  for (const entry of entries) {
    const problem = entryProblem(where, key, entry)
    if (problem !== undefined) return Result.fail(problem)
  }
  return Result.succeed(entries)
}

/** One layer's `sites`, by name. `where` is the file that holds them, for a message. */
export const read = (where: string, raw: unknown): Result.Result<Lists, string> =>
  Result.gen(function* () {
    if (!Predicate.isObject(raw) || Array.isArray(raw)) {
      return yield* Result.fail(
        `${where}: \`sites\` names lists of sites, so it is an attribute set — \`sites.NAME = [ "example.com" ];\`.`,
      )
    }
    const lists = new Map<string, readonly string[]>()
    for (const [name, entries] of Object.entries(raw)) {
      if (!isName(name)) {
        return yield* Result.fail(
          `${where}: \`${name}\` is not a usable name for a list of sites. Use lowercase letters, digits and \`-\`, starting with a letter or digit.`,
        )
      }
      lists.set(name, yield* readEntries(where, `sites.${name}`, entries))
    }
    return lists
  })

/** The names in `lists`, as `network` writes them, for a message. */
const known = (lists: Lists): string =>
  lists.size === 0
    ? 'There are none.'
    : `The lists are ${[...lists.keys()]
        .toSorted()
        .map(name => `@${name}`)
        .join(', ')}.`

/**
 * `entries` with each `@name` replaced by the hostnames of the list in
 * `lists` it names, and those of any list that one names, each host once
 * and in the order first written. A name no list has is refused, saying
 * where it was written, `key` for `entries` themselves; so is a list that
 * contains itself.
 */
export const expand = (
  where: string,
  key: string,
  entries: readonly string[],
  lists: Lists,
): Result.Result<readonly string[], string> => {
  const hosts = new Set<string>()
  const walk = (from: readonly string[], path: readonly string[]): string | undefined => {
    for (const entry of from) {
      if (!entry.startsWith('@')) {
        hosts.add(entry)
        continue
      }
      const name = entry.slice(1)
      if (path.includes(name)) {
        const loop = [...path.slice(path.indexOf(name)), name].map(each => `\`@${each}\``)
        return `${where}: ${loop.join(', which names ')}: a list cannot contain itself.`
      }
      const list = lists.get(name)
      if (list === undefined) {
        const holder = path.length === 0 ? key : `sites.${path.at(-1)}`
        return `${where}: \`${entry}\` in \`${holder}\` names no list of sites. ${known(lists)} Define one with \`sites.${name} = [ "example.com" ];\`.`
      }
      const problem = walk(list, [...path, name])
      if (problem !== undefined) return problem
    }
    return undefined
  }
  const problem = walk(entries, [])
  return problem === undefined ? Result.succeed([...hosts]) : Result.fail(problem)
}

/**
 * The lists igloo ships, from the JSON its package carries at `file`:
 * `IGLOO_SITES`, which the package's wrapper and the devshell set.
 */
export const shipped = Effect.fn('Sites.shipped')(function* (file: string | undefined) {
  if (file === undefined || file === '') {
    return yield* new SitesError({
      message:
        'IGLOO_SITES is not set, so the lists of sites igloo ships cannot be read. Run the `igloo` its package installs, or run a checkout from `nix develop`, which set it.',
    })
  }
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs
    .readFileString(file)
    .pipe(
      Effect.mapError(
        () => new SitesError({ message: `cannot read igloo's lists of sites at ${file}` }),
      ),
    )
  const raw = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
    Effect.mapError(() => new SitesError({ message: `${file} is not JSON` })),
  )
  return yield* Result.match(read(file, raw), {
    onFailure: message => Effect.fail(new SitesError({ message })),
    onSuccess: Effect.succeed,
  })
})
