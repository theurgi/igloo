import { DateTime, Effect, FileSystem, Schema } from 'effect'
import { readdir } from 'node:fs/promises'
import * as path from 'node:path'

import * as Cid from './Cid.ts'
import * as Templates from './Templates.ts'

export class ProjectError extends Schema.TaggedError<ProjectError>()('ProjectError', {
  message: Schema.String,
}) {}

/** Relative to the project root. Its presence is what makes a directory a project. */
const MARKER = '.igloo/project.json'

/**
 * Without a `name`. A project's label is its directory's basename, and nothing
 * that has to be unique is derived from it — see `forRoot`.
 */
export const Marker = Schema.Struct({
  createdAt: Schema.String,
  /**
   * The set of templates `init` wrote, by name, or `null` for none. Absent
   * from a marker older than this field. Never the values given as `--set`,
   * any of which may be private.
   */
  template: Schema.optionalKey(Schema.NullOr(Schema.String)),
  version: Schema.Literal(1),
})

const MarkerJson = Schema.fromJsonString(Marker, { space: 2 })

/**
 * A project and every path derived from it.
 *
 * Everything durable lives under `.igloo/`, inside the project, so it is unique
 * by containment rather than by a name anyone has to keep distinct. The one
 * exception is the units' working directory, which holds the vhost-user sockets
 * and belongs on a tmpfs; the caller supplies that, since it depends on the
 * process environment.
 */
export interface Project {
  /** `<root>/.igloo` — everything igloo keeps for this project. */
  readonly iglooDir: string
  /** Guest CID, a pure function of `root`. */
  readonly cid: number
  /**
   * The file that is the guest's disk, for a project whose policy gives it one.
   * Outside both shares, so the guest reaches it as a block device and never as
   * a file.
   */
  readonly diskImage: string
  /** Backs the guest's `/root`. */
  readonly homeDir: string
  /** `<label>-<cid in hex>`. Names the slice and both units. */
  readonly id: string
  /**
   * Holds a gc-root per input igloo's flake is locked to, each named for its
   * node in the lock and pinning the source the evaluation reads.
   */
  readonly inputRootsDir: string
  /** For display. Not unique; two projects may share one. */
  readonly label: string
  /**
   * What the VM that is running was launched from, a hash per input. Read to
   * tell that VM its configuration has moved on since it started.
   */
  readonly launchInputsFile: string
  readonly logDir: string
  /** Canonical root path: resolved through symlinks, no trailing slash. */
  readonly root: string
  /** Holds the generated flake that builds this project's runner. */
  readonly runnerDir: string
  /** gc-root symlink pinning this project's runner closure. */
  readonly runnerRootLink: string
  /** Holds the keypair the host connects to the guest with. */
  readonly sshDir: string
  /** Holds the broker's TLS certificate and key, and the authority the guest trusts. */
  readonly tlsDir: string
  /** Mounted into the guest at `/workspace`. */
  readonly workspaceDir: string
}

/**
 * Derive everything from a project root.
 *
 * **`root` must already be canonical.** `find` resolves it; a caller passing a
 * path with a symlink or a trailing slash in it gets a different CID and a
 * different slice for what is really the same project, which is the one failure
 * the path-as-identity choice exists to prevent.
 */
export const forRoot = (root: string, cid?: number): Project => {
  const vsockCid = cid ?? Cid.forIdentity(root)
  const label = path.basename(root)
  const iglooDir = path.join(root, '.igloo')
  return {
    iglooDir,
    cid: vsockCid,
    diskImage: path.join(iglooDir, 'disk.img'),
    homeDir: path.join(iglooDir, 'home'),
    id: `${label}-${vsockCid.toString(16)}`,
    inputRootsDir: path.join(iglooDir, 'runners', 'inputs'),
    label,
    // Not in `runner/`, which is a flake directory: this records what a VM was
    // launched from, and is not itself an input to building one.
    launchInputsFile: path.join(iglooDir, 'launched-from.json'),
    logDir: path.join(iglooDir, 'logs'),
    root,
    runnerDir: path.join(iglooDir, 'runner'),
    // Not `result`: `nh clean` deletes indirect gc-roots whose path matches
    // `.*result.*` and then collects, which takes the store paths out from
    // under a running VM. This name matches neither of its patterns, and nor
    // does `inputRootsDir`'s.
    runnerRootLink: path.join(iglooDir, 'runners', 'current'),
    sshDir: path.join(iglooDir, 'ssh'),
    tlsDir: path.join(iglooDir, 'tls'),
    workspaceDir: path.join(root, 'workspace'),
  }
}

/**
 * Split an `id` back into the label and CID it was built from, or `undefined` if
 * it does not look like one.
 *
 * The suffix must parse as hex **and** land in the range derived CIDs occupy,
 * which is what keeps a project legitimately named `api-2c` from being read as
 * label `api` on CID 44. A hand-picked `--cid` below that floor is not
 * recognised here, and surfaces as the whole id in the label with no CID.
 */
export const parseId = (
  id: string,
): { readonly cid: number; readonly label: string } | undefined => {
  const cut = id.lastIndexOf('-')
  if (cut <= 0) return undefined
  const suffix = id.slice(cut + 1)
  if (!/^[0-9a-f]+$/.test(suffix)) return undefined
  const cid = Number.parseInt(suffix, 16)
  return cid < Cid.MIN || cid > Cid.MAX ? undefined : { cid, label: id.slice(0, cut) }
}

const readMarker = Effect.fnUntraced(function* (markerPath: string) {
  const fs = yield* FileSystem.FileSystem
  const raw = yield* fs
    .readFileString(markerPath)
    .pipe(Effect.mapError(() => new ProjectError({ message: `cannot read ${markerPath}` })))
  return yield* Schema.decodeEffect(MarkerJson)(raw).pipe(
    Effect.mapError(() => new ProjectError({ message: `${markerPath} is not a valid marker` })),
  )
})

const within = (dir: string, parent: string): boolean =>
  dir === parent || dir.startsWith(`${parent}${path.sep}`)

/**
 * Refuse a canonical root inside a directory another project's guest writes:
 * its `workspace/` or `.igloo/home/`. That guest could write the marker there
 * and the `igloo-policy.nix` beside it, and a root it made would hand the host
 * its policy, credential commands included.
 *
 * Every marker above is checked, not just the nearest, which the guest may have
 * planted too, placed so that its own workspace does not hold this root. A
 * marker's presence is enough: that is what makes a directory a project.
 */
const refuseNested = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  let previous = root
  let current = path.dirname(root)

  while (current !== previous) {
    if (yield* fs.exists(path.join(current, MARKER)).pipe(Effect.orElseSucceed(() => false))) {
      const outer = forRoot(current)
      const written = [outer.workspaceDir, outer.homeDir].find(dir => within(root, dir))
      if (written !== undefined) {
        return yield* new ProjectError({
          message: `refusing the project at ${root}: it is inside ${written}, which the VM of the project at ${outer.root} writes, so that VM could write its marker and its policy. A project cannot be inside another project's workspace or home.`,
        })
      }
    }
    previous = current
    current = path.dirname(current)
  }
})

/**
 * Refuse a project whose `workspace/` or `.igloo/home/` is a link, or lies under
 * one. Its VM writes wherever the link leads, and a project made there has no
 * marker above it whose shares hold it, so `refuseNested` would let it through.
 * Checked before a VM is launched, so no guest gets to write there.
 */
export const refuseLinkedShares = Effect.fnUntraced(function* (project: Project) {
  const fs = yield* FileSystem.FileSystem
  for (const dir of [project.workspaceDir, project.homeDir]) {
    const real = yield* fs
      .realPath(dir)
      .pipe(Effect.mapError(() => new ProjectError({ message: `cannot resolve ${dir}` })))
    if (real !== dir) {
      return yield* new ProjectError({
        message: `refusing ${dir}: it leads to ${real}. The VM writes wherever it leads, so a project made there could hand the host its policy with nothing above it to refuse it. A project's workspace and home have to be directories, not links.`,
      })
    }
  }
})

/** A host folder a guest reads, as its launch serves it: resolved through links. */
export interface View {
  readonly name: string
  readonly source: string
}

/**
 * The first project found at or below `dir`, by its marker, or `undefined`.
 *
 * No link is followed: the daemon serving a view has the view for its root, so
 * a link in it leads the guest nowhere outside it, and what the guest reads is
 * the tree beneath `dir` alone. A directory this cannot read is passed over,
 * since the daemon, running as the same user, cannot read it either. `dir`
 * itself has to be readable.
 */
const projectBelow = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const entriesOf = (at: string) =>
    Effect.tryPromise({
      try: () => readdir(at, { withFileTypes: true }),
      catch: () => new ProjectError({ message: `cannot read ${at}` }),
    })
  const pending = [dir]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const entries =
      next === dir
        ? yield* entriesOf(next)
        : yield* entriesOf(next).pipe(Effect.orElseSucceed(() => []))
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const child = path.join(next, entry.name)
      if (
        entry.name === '.igloo' &&
        (yield* fs.exists(path.join(child, 'project.json')).pipe(Effect.orElseSucceed(() => false)))
      ) {
        return next
      }
      pending.push(child)
    }
  }
  return undefined
})

/**
 * The folders a project's policy names in `context`, resolved through links
 * and held to what a guest may read of the host. `where` is the policy file,
 * which each message names.
 *
 * Refused: a folder that does not exist or is not a directory; one in the
 * store, which the guest sees through its own share and no other; one inside a
 * project's `.igloo/`; and one holding a project. A project's `.igloo/` holds
 * the key the host reaches its guest with, and its `home/` is that guest's
 * `/root`, where its agents keep their logins. Whether a project is held is
 * decided at the launch, so one made beneath a view while its VM runs is not
 * seen here.
 */
export const resolveContext = Effect.fnUntraced(function* (
  where: string,
  views: readonly { readonly name: string; readonly path: string }[],
) {
  const fs = yield* FileSystem.FileSystem
  const resolved: Array<View> = []
  for (const view of views) {
    const setting = `${where}: \`context.${view.name}\` is ${view.path}`
    const source = yield* fs
      .realPath(view.path)
      .pipe(
        Effect.mapError(() => new ProjectError({ message: `${setting}, which does not exist.` })),
      )
    const info = yield* fs
      .stat(source)
      .pipe(Effect.mapError(() => new ProjectError({ message: `cannot read ${source}` })))
    if (info.type !== 'Directory') {
      return yield* new ProjectError({
        message: `${setting}, which is not a folder. A view is a folder; name the one that holds it.`,
      })
    }
    const leads = source === view.path ? '' : `, which leads to ${source}`
    if (within(source, '/nix/store')) {
      return yield* new ProjectError({
        message: `${setting}${leads}, in the Nix store. The guest sees the store through its own share, which holds what the VM is built from and nothing else of it.`,
      })
    }
    for (let current = source; ; current = path.dirname(current)) {
      if (yield* fs.exists(path.join(current, MARKER)).pipe(Effect.orElseSucceed(() => false))) {
        const outer = forRoot(current)
        if (within(source, outer.iglooDir)) {
          return yield* new ProjectError({
            message: `${setting}${leads}, inside ${outer.iglooDir}, which holds the key the host reaches that project's VM with, and its guest's home. Name a folder in ${outer.workspaceDir} instead.`,
          })
        }
      }
      if (current === path.dirname(current)) break
    }
    const held = yield* projectBelow(source)
    if (held !== undefined) {
      const outer = forRoot(held)
      return yield* new ProjectError({
        message: `${setting}${leads}, which holds the project at ${held}. Its ${outer.iglooDir} holds the key the host reaches its VM with, and its guest's home, where its agents keep their logins. Name ${outer.workspaceDir}, or a folder in it, instead.`,
      })
    }
    resolved.push({ name: view.name, source })
  }
  return resolved
})

/** A project, with what its marker says. */
export interface Opened {
  readonly marker: typeof Marker.Type
  readonly project: Project
}

/**
 * The project whose canonical root is `root` itself, or `undefined` for a
 * directory with no marker. Refused where igloo runs none: inside another
 * project's shares, or with a marker that is not one.
 */
export const open = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const markerPath = path.join(root, MARKER)
  if (!(yield* fs.exists(markerPath).pipe(Effect.orElseSucceed(() => false)))) return undefined
  yield* refuseNested(root)
  const opened: Opened = { marker: yield* readMarker(markerPath), project: forRoot(root) }
  return opened
})

/**
 * Walk up from `startDir` for the marker, so the commands work from any
 * subdirectory of a project the way `git` does.
 *
 * The starting point is resolved before the walk: the identity is the canonical
 * path, and a symlinked route into a project has to arrive at the same one.
 */
export const find = Effect.fnUntraced(function* (startDir: string) {
  const found = yield* findIfAny(startDir)
  if (found !== undefined) return found
  return yield* new ProjectError({
    message: `no igloo project at or above ${startDir} — no ${MARKER} found`,
  })
})

/**
 * `find`, with `undefined` where no directory at or above `startDir` has the
 * marker, for a command that also runs outside a project. A marker that is
 * found is refused as `find` refuses it.
 */
export const findIfAny = Effect.fnUntraced(function* (startDir: string) {
  const fs = yield* FileSystem.FileSystem
  let current = yield* fs
    .realPath(startDir)
    .pipe(Effect.orElseSucceed(() => path.resolve(startDir)))
  let previous = ''

  while (current !== previous) {
    const opened = yield* open(current)
    if (opened !== undefined) return opened.project
    previous = current
    current = path.dirname(current)
  }
  return undefined
})

/**
 * The canonical root `dir` would have as a project, with nothing created: as
 * much of it as exists resolved through symlinks, and the rest as written,
 * which is what creating it and resolving it then would give.
 */
const rootOf = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const missing: Array<string> = []
  let existing = path.resolve(dir)
  while (!(yield* fs.exists(existing).pipe(Effect.orElseSucceed(() => false)))) {
    const parent = path.dirname(existing)
    if (parent === existing) break
    missing.unshift(path.basename(existing))
    existing = parent
  }
  const real = yield* fs
    .realPath(existing)
    .pipe(Effect.mapError(() => new ProjectError({ message: `cannot resolve ${existing}` })))
  return path.join(real, ...missing)
})

/** No templates directory and no `--set`: `init` creates the skeleton alone. */
const NO_TEMPLATES: Templates.Source = { dir: undefined, set: {} }

/**
 * Create the project skeleton, and for a project this creates, its starting
 * files from a set of `templates`. Idempotent: an existing marker is left
 * alone, but a missing `.gitignore` is backfilled so a project made by an older
 * version picks it up. Refused where `find` would refuse the result.
 *
 * Templates are for a directory that was not a project. Its VM has never run,
 * so nothing a template is written beside was put there by a guest. The set is
 * chosen and its templates read and filled in before anything is created, so a
 * set that is not there, or a template that cannot be filled in, leaves `dir`
 * as it was. They are written after the skeleton, so a skeleton that fails
 * leaves none.
 *
 * `.igloo/.gitignore` is `*` because none of this belongs in the project's own
 * history — it is a keypair, a gc-root, logs, and a home directory an agent
 * writes to continuously.
 */
export const init = Effect.fnUntraced(function* (
  dir: string,
  templates: Templates.Source = NO_TEMPLATES,
) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* rootOf(dir)
  yield* refuseNested(root)
  const project = forRoot(root)
  const markerPath = path.join(root, MARKER)
  const created = !(yield* fs.exists(markerPath).pipe(Effect.orElseSucceed(() => false)))
  const planned = created ? yield* Templates.plan(templates, root) : Templates.NONE

  const make = (target: string) =>
    fs
      .makeDirectory(target, { recursive: true })
      .pipe(Effect.mapError(() => new ProjectError({ message: `cannot create ${target}` })))

  yield* make(root)
  yield* make(project.iglooDir)
  yield* make(project.homeDir)
  yield* make(project.workspaceDir)
  yield* refuseLinkedShares(project)

  const gitignore = path.join(project.iglooDir, '.gitignore')
  if (!(yield* fs.exists(gitignore).pipe(Effect.orElseSucceed(() => false)))) {
    yield* fs
      .writeFileString(gitignore, '*\n')
      .pipe(Effect.mapError(() => new ProjectError({ message: `cannot write ${gitignore}` })))
  }

  if (created) {
    const marker = yield* Schema.encodeEffect(MarkerJson)({
      createdAt: DateTime.formatIso(yield* DateTime.now),
      template: planned.kind === 'set' ? planned.name : null,
      version: 1,
    }).pipe(Effect.mapError(() => new ProjectError({ message: 'cannot encode the marker' })))
    yield* fs
      .writeFileString(markerPath, `${marker}\n`)
      .pipe(Effect.mapError(() => new ProjectError({ message: `cannot write ${markerPath}` })))
  }

  return { created, project, templates: yield* Templates.write(root, planned) }
})
