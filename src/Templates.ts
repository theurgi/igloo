import { Effect, FileSystem, PlatformError, Result, Schema } from 'effect'
import * as path from 'node:path'

export class TemplateError extends Schema.TaggedError<TemplateError>()('TemplateError', {
  message: Schema.String,
}) {}

/**
 * Where a new project's starting files come from: a directory of sets of
 * templates, each a directory laid out like a project root under its name, the
 * set `--template` names, and the values given as `--set`. `dir` is
 * `undefined` for a user with no user layer, and may name a directory that does
 * not exist, for one whose layer declares no templates. Without `template`, the
 * set is `default`, if there is one.
 */
export interface Source {
  readonly dir: string | undefined
  readonly set: Readonly<Record<string, string>>
  readonly template?: string
}

/** Where a user layer keeps its sets of templates, beside its two layer files. */
export const dirIn = (userLayerDir: string): string => path.join(userLayerDir, 'templates')

/** The set `init` writes when `--template` names none. */
export const DEFAULT = 'default'

/** A template read and filled in, with its path relative to the project root. */
export type Entry =
  | { readonly kind: 'file'; readonly bytes: Uint8Array; readonly path: string }
  | { readonly kind: 'link'; readonly path: string; readonly target: string }

/** No set chosen, with the names of the sets there were to choose from. */
export interface None {
  readonly kind: 'none'
  readonly sets: ReadonlyArray<string>
}

/** No set, and none to choose from. */
export const NONE: None = { kind: 'none', sets: [] }

/** The templates `init` is to write: a set's, by its name, or none. */
export type Plan =
  | { readonly kind: 'set'; readonly entries: ReadonlyArray<Entry>; readonly name: string }
  | None

/** What became of one template. */
export type Outcome =
  | { readonly kind: 'wrote'; readonly path: string }
  | { readonly kind: 'linked'; readonly path: string; readonly target: string }
  | { readonly kind: 'skipped'; readonly path: string }

/** What `init` did with a plan: what became of each of a set's templates, or nothing. */
export type Written =
  | { readonly kind: 'set'; readonly name: string; readonly outcomes: ReadonlyArray<Outcome> }
  | None

const NAME = '[A-Za-z_][A-Za-z0-9_]*'
const PLACEHOLDER = new RegExp(`@(${NAME})@`, 'g')
const KEY = new RegExp(`^${NAME}$`)

/** The values `init` gives itself, which `--set` may not. */
const RESERVED = ['at', 'project_name', 'project_root']

/**
 * The `--set` arguments as values by name. A value may be empty and may hold
 * `=`; a name has to be one a placeholder can spell.
 */
export const parseSet = (
  args: ReadonlyArray<string>,
): Result.Result<Readonly<Record<string, string>>, TemplateError> => {
  const set: Record<string, string> = {}
  for (const arg of args) {
    const cut = arg.indexOf('=')
    const key = cut === -1 ? arg : arg.slice(0, cut)
    if (cut === -1 || !KEY.test(key)) {
      return Result.fail(
        new TemplateError({
          message: `--set ${arg}: expected name=value, the name made of letters, digits and _ and not starting with a digit, as a template spells it between two @`,
        }),
      )
    }
    if (RESERVED.includes(key)) {
      return Result.fail(
        new TemplateError({
          message: `--set ${arg}: @${key}@ is a value igloo fills in itself`,
        }),
      )
    }
    set[key] = arg.slice(cut + 1)
  }
  return Result.succeed(set)
}

// `fatal` so that bytes which are not text are found out rather than replaced,
// and `ignoreBOM` so that a byte order mark stays in the text it began.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const encoder = new TextEncoder()

/**
 * Replace each `@name@` in a template with its value, reading left to right,
 * and name the placeholders that have none.
 *
 * Only text is read for placeholders: bytes that hold a NUL or are not UTF-8
 * are an image or the like, where `@x@` turns up by chance. Those come back as
 * they were, and so does text in which nothing was replaced, so a file is
 * rewritten only where a value went in.
 */
export const fillIn = (
  bytes: Uint8Array,
  values: ReadonlyMap<string, string>,
): { readonly bytes: Uint8Array; readonly missing: ReadonlyArray<string> } => {
  if (bytes.includes(0)) return { bytes, missing: [] }
  let text: string
  try {
    text = decoder.decode(bytes)
  } catch {
    return { bytes, missing: [] }
  }
  const missing = new Set<string>()
  let replaced = false
  const filled = text.replaceAll(PLACEHOLDER, (whole, name: string) => {
    const value = values.get(name)
    if (value === undefined) {
      missing.add(name)
      return whole
    }
    replaced = true
    return value
  })
  return { bytes: replaced ? encoder.encode(filled) : bytes, missing: [...missing] }
}

/** The values igloo fills in for the project at `root` itself. */
const ownValues = (root: string): ReadonlyArray<readonly [string, string]> => [
  ['at', '@'],
  ['project_name', path.basename(root)],
  ['project_root', root],
]

type Kind = 'directory' | 'file' | 'link' | 'missing' | 'other'

/** What is at `target` itself, a link being a link wherever it leads. */
const kindOf = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem
  if (Result.isSuccess(yield* Effect.result(fs.readLink(target)))) return 'link' satisfies Kind
  const info = yield* Effect.result(fs.stat(target))
  if (Result.isFailure(info)) return 'missing' satisfies Kind
  if (info.success.type === 'Directory') return 'directory' satisfies Kind
  return (info.success.type === 'File' ? 'file' : 'other') satisfies Kind
})

/** Whether `source` names a templates directory that is there. */
export const declared = Effect.fnUntraced(function* (source: Source) {
  return source.dir !== undefined && (yield* kindOf(source.dir)) !== 'missing'
})

/**
 * The names of the sets in `dir`, in order: each directory in it, or link to
 * one, as the user layer holds each set.
 */
const setsIn = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const names = yield* fs
    .readDirectory(dir)
    .pipe(Effect.mapError(() => new TemplateError({ message: `cannot read ${dir}` })))
  const sets: Array<string> = []
  for (const name of names.toSorted()) {
    const info = yield* Effect.result(fs.stat(path.join(dir, name)))
    if (Result.isSuccess(info) && info.success.type === 'Directory') sets.push(name)
  }
  return sets
})

const listed = (sets: ReadonlyArray<string>): string =>
  sets.length === 0 ? 'none' : sets.join(', ')

type Found =
  | { readonly kind: 'file'; readonly from: string; readonly path: string }
  | { readonly kind: 'link'; readonly path: string; readonly target: string }

/**
 * Every file and link under `dir`, each directory's in the order of their names. A link is
 * recorded and not followed, so one to a directory is a link in the project
 * too. A directory is only somewhere its files are, so an empty one yields
 * nothing.
 */
const walk: (
  dir: string,
  prefix: string,
) => Effect.Effect<Array<Found>, TemplateError, FileSystem.FileSystem> = Effect.fnUntraced(
  function* (dir, prefix) {
    const fs = yield* FileSystem.FileSystem
    const names = yield* fs
      .readDirectory(dir)
      .pipe(Effect.mapError(() => new TemplateError({ message: `cannot read ${dir}` })))
    const found: Array<Found> = []
    for (const name of names.toSorted()) {
      const from = path.join(dir, name)
      const relative = path.join(prefix, name)
      const kind = yield* kindOf(from)
      if (kind === 'link') {
        const target = yield* fs
          .readLink(from)
          .pipe(Effect.mapError(() => new TemplateError({ message: `cannot read ${from}` })))
        found.push({ kind: 'link', path: relative, target })
        continue
      }
      if (kind === 'directory') found.push(...(yield* walk(from, relative)))
      else if (kind === 'file') found.push({ kind: 'file', from, path: relative })
      else {
        return yield* new TemplateError({
          message: `the template ${from} is neither a file, a link nor a directory`,
        })
      }
    }
    return found
  },
)

/** Each directory between `root` and the template at `relative`, outermost first. */
const parents = (root: string, relative: string): ReadonlyArray<string> => {
  const dirs: Array<string> = []
  let current = path.dirname(relative)
  while (current !== '.') {
    dirs.unshift(path.join(root, current))
    current = path.dirname(current)
  }
  return dirs
}

const refusal = (relative: string, parent: string, kind: Kind): TemplateError =>
  new TemplateError({
    message:
      kind === 'link'
        ? `refusing the template ${relative}: ${parent} is a link, and a template is written into the project, not wherever a link in it leads`
        : `cannot write the template ${relative}: ${parent} is not a directory`,
  })

/**
 * Choose the set of templates, read each of them and fill it in for the project
 * that `root` is about to become, writing nothing. A set that is not there
 * fails here, before there is a project, and so do a project-relative path that
 * could not be written and a placeholder with no value: all of them at once,
 * each with the template that names it.
 *
 * With no `--template` and no set named `default`, the plan is none, naming
 * the sets there are, and `--set` fails: no template would read its values.
 */
export const plan = Effect.fnUntraced(function* (
  source: Source,
  root: string,
): Effect.fn.Return<Plan, TemplateError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const given = Object.keys(source.set).length > 0
  if (source.dir === undefined || !(yield* declared(source))) {
    const absent =
      source.dir === undefined
        ? 'this igloo has no user layer. programs.igloo.templates declares them'
        : `${source.dir} does not exist`
    if (source.template !== undefined) {
      return yield* new TemplateError({
        message: `--template ${source.template}: there are no templates: ${absent}`,
      })
    }
    if (!given) return NONE
    return yield* new TemplateError({
      message: `--set gives a value to a template, and there are no templates: ${absent}`,
    })
  }

  const sets = yield* setsIn(source.dir)
  const name = source.template ?? (sets.includes(DEFAULT) ? DEFAULT : undefined)
  if (name === undefined) {
    if (!given) return { kind: 'none', sets }
    return yield* new TemplateError({
      message: `--set gives a value to a template, and no set of templates was chosen: none is named ${DEFAULT}. Choose one with --template: ${listed(sets)}`,
    })
  }
  if (!sets.includes(name)) {
    return yield* new TemplateError({
      message: `--template ${name}: no set of templates has that name. programs.igloo.templates declares ${listed(sets)}`,
    })
  }

  const chosen = path.join(source.dir, name)
  const dir = yield* fs
    .realPath(chosen)
    .pipe(Effect.mapError(() => new TemplateError({ message: `cannot resolve ${chosen}` })))
  const values = new Map([...Object.entries(source.set), ...ownValues(root)])

  const entries: Array<Entry> = []
  const unfilled: Array<string> = []
  for (const found of yield* walk(dir, '')) {
    for (const parent of parents(root, found.path)) {
      const kind = yield* kindOf(parent)
      if (kind === 'missing') break
      if (kind !== 'directory') return yield* refusal(found.path, parent, kind)
    }
    if (found.kind === 'link') {
      entries.push(found)
      continue
    }
    const raw = yield* fs
      .readFile(found.from)
      .pipe(Effect.mapError(() => new TemplateError({ message: `cannot read ${found.from}` })))
    const filled = fillIn(raw, values)
    if (filled.missing.length > 0) {
      unfilled.push(
        `  ${found.path}: ${filled.missing.map(placeholder => `@${placeholder}@`).join(', ')}`,
      )
    }
    entries.push({ kind: 'file', bytes: filled.bytes, path: found.path })
  }

  if (unfilled.length > 0) {
    return yield* new TemplateError({
      message: `nothing was created, because a template names a value that was not given:\n${unfilled.join('\n')}\nGive each as --set name=value. A literal @ is written @at@.`,
    })
  }
  return { kind: 'set', entries, name }
})

/**
 * Write planned templates under `root`, never over anything: a target that is
 * there already, a link that leads nowhere included, is left as it is. A file
 * is created with mode 0644, less what the umask takes, whatever its
 * template's, which in the store is read-only.
 */
export const write = Effect.fnUntraced(function* (
  root: string,
  planned: Plan,
): Effect.fn.Return<Written, TemplateError, FileSystem.FileSystem> {
  if (planned.kind === 'none') return planned
  const fs = yield* FileSystem.FileSystem
  const outcomes: Array<Outcome> = []
  for (const entry of planned.entries) {
    const target = path.join(root, entry.path)
    const cannot = () => new TemplateError({ message: `cannot write ${target}` })
    // One level at a time and no link followed, where a recursive make would
    // create the rest wherever a link among the parents led.
    for (const parent of parents(root, entry.path)) {
      const kind = yield* kindOf(parent)
      if (kind === 'missing') yield* fs.makeDirectory(parent).pipe(Effect.mapError(cannot))
      else if (kind !== 'directory') return yield* refusal(entry.path, parent, kind)
    }
    if ((yield* kindOf(target)) !== 'missing') {
      outcomes.push({ kind: 'skipped', path: entry.path })
    } else if (entry.kind === 'link') {
      yield* fs.symlink(entry.target, target).pipe(Effect.mapError(cannot))
      outcomes.push({ kind: 'linked', path: entry.path, target: entry.target })
    } else {
      // Exclusive, so a file that appeared since the check is not written over.
      yield* fs
        .writeFile(target, entry.bytes, { flag: 'wx', mode: 0o644 })
        .pipe(Effect.mapError(cannot))
      outcomes.push({ kind: 'wrote', path: entry.path })
    }
  }
  return { kind: 'set', name: planned.name, outcomes }
})

/**
 * How a project's file stands to the template at its path now: as the template
 * would write it, not so, not there, or not known, for a template with a value
 * given as `--set`, which igloo does not keep.
 */
export const STATUSES = ['same', 'differs', 'missing', 'not checked'] as const

export interface Compared {
  readonly path: string
  readonly status: (typeof STATUSES)[number]
}

export type Comparison =
  /** It was made from no set, or there is none to compare it with. */
  | { readonly kind: 'none' }
  /** The set it was made from is not declared now. */
  | { readonly kind: 'gone'; readonly name: string }
  | { readonly kind: 'set'; readonly files: ReadonlyArray<Compared>; readonly name: string }

export const NOT_COMPARED: Comparison = { kind: 'none' }

/**
 * Whether the file at `target` holds `bytes`. Its size is looked at first, so
 * one a guest has filled is not read to find out that it differs.
 */
const holds = Effect.fnUntraced(function* (target: string, bytes: Uint8Array) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(target)
  if (Number(info.size) !== bytes.length) return false
  return Buffer.from(yield* fs.readFile(target)).equals(bytes)
})

/** How the project at `root` stands to one template, following no link in the project. */
const compareOne = Effect.fnUntraced(function* (
  found: Found,
  root: string,
  values: ReadonlyMap<string, string>,
) {
  const fs = yield* FileSystem.FileSystem
  for (const parent of parents(root, found.path)) {
    const kind = yield* kindOf(parent)
    if (kind === 'missing') return 'missing' satisfies Compared['status']
    if (kind !== 'directory') return 'differs' satisfies Compared['status']
  }
  const target = path.join(root, found.path)
  const kind = yield* kindOf(target)
  if (kind === 'missing') return 'missing' satisfies Compared['status']
  if (kind !== found.kind) return 'differs' satisfies Compared['status']
  const same = (is: Effect.Effect<boolean, PlatformError.PlatformError, FileSystem.FileSystem>) =>
    is.pipe(
      // One that cannot be read is not one that is the same.
      Effect.orElseSucceed(() => false),
      Effect.map((yes): Compared['status'] => (yes ? 'same' : 'differs')),
    )
  if (found.kind === 'link') {
    return yield* same(fs.readLink(target).pipe(Effect.map(leads => leads === found.target)))
  }
  const raw = yield* fs
    .readFile(found.from)
    .pipe(Effect.mapError(() => new TemplateError({ message: `cannot read ${found.from}` })))
  const filled = fillIn(raw, values)
  if (filled.missing.length > 0) return 'not checked' satisfies Compared['status']
  return yield* same(holds(target, filled.bytes))
})

/**
 * Compare the project at `root` with the set in `dir` it was made from, as its
 * marker records it, writing nothing. A marker with no record is from before
 * sets had names, when what `init` wrote is what `default` now names.
 */
export const compare = Effect.fnUntraced(function* (
  dir: string | undefined,
  recorded: string | null | undefined,
  root: string,
): Effect.fn.Return<Comparison, TemplateError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  if (recorded === null) return NOT_COMPARED
  const name = recorded ?? DEFAULT
  const there = dir !== undefined && (yield* kindOf(dir)) !== 'missing'
  if (!there || !(yield* setsIn(dir)).includes(name)) {
    return recorded === undefined ? NOT_COMPARED : { kind: 'gone', name }
  }
  const chosen = path.join(dir, name)
  const from = yield* fs
    .realPath(chosen)
    .pipe(Effect.mapError(() => new TemplateError({ message: `cannot resolve ${chosen}` })))
  const values = new Map(ownValues(root))
  const files: Array<Compared> = []
  for (const found of yield* walk(from, '')) {
    files.push({ path: found.path, status: yield* compareOne(found, root, values) })
  }
  return { kind: 'set', files, name }
})

/**
 * What `init` prints about its templates: a line each under the name of their
 * set, the sets there are when it chose none of them, or nothing.
 */
export const report = (written: Written): string => {
  if (written.kind === 'none') {
    return written.sets.length === 0
      ? ''
      : `igloo: no template was written, since no set of them is named ${DEFAULT}. Choose one with --template: ${listed(written.sets)}\n`
  }
  if (written.outcomes.length === 0) return ''
  const lines = written.outcomes.map(outcome => {
    if (outcome.kind === 'wrote') return `  wrote    ${outcome.path}`
    if (outcome.kind === 'linked') return `  linked   ${outcome.path} -> ${outcome.target}`
    return `  skipped  ${outcome.path} (exists)`
  })
  return `templates (${written.name})\n${lines.join('\n')}\n`
}
