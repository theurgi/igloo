import type { VmStatus } from './Vm.ts'

import { Effect, FileSystem, Option, Result, Schema } from 'effect'
import * as path from 'node:path'

import * as BootLog from './BootLog.ts'
import * as Format from './Format.ts'
import * as Project from './Project.ts'
import * as Templates from './Templates.ts'

/**
 * Every project under the directories the user layer names, stopped ones
 * included, and what the host can say of each without evaluating anything.
 *
 * Found by looking, never from a list igloo keeps: a project is a directory
 * with a marker, and a list would go on naming one that was moved or deleted.
 *
 * It writes nothing and runs no program on a project's files. Some of what it
 * reads the project's guest can write, so no link below a project's root is
 * followed to one of those, and a name is printed with nothing a terminal
 * would act on.
 */
export class ProjectsError extends Schema.TaggedError<ProjectsError>()('ProjectsError', {
  message: Schema.String,
}) {}

/** Where a user layer keeps the directories its projects are in. */
const ROOTS = 'project-roots.json'

const Roots = Schema.fromJsonString(Schema.Array(Schema.String))

/**
 * The directories the user layer says projects are in, or `undefined` where it
 * names none. A layer that names them in a way this cannot read fails, rather
 * than list fewer projects than there are.
 */
export const roots = Effect.fnUntraced(function* (userLayerDir: string | undefined) {
  if (userLayerDir === undefined) return undefined
  const fs = yield* FileSystem.FileSystem
  const file = path.join(userLayerDir, ROOTS)
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return undefined
  const named = yield* fs.readFileString(file).pipe(
    Effect.flatMap(Schema.decodeEffect(Roots)),
    Effect.mapError(
      () => new ProjectsError({ message: `${file} is not a JSON list of directories` }),
    ),
  )
  const relative = named.find(dir => !path.isAbsolute(dir))
  if (relative !== undefined) {
    return yield* new ProjectsError({
      message: `${file} names \`${relative}\`, which is not an absolute path`,
    })
  }
  return named
})

/** What `ls --all` shows of one project. */
export interface ProjectStatus {
  /** Bytes the disk takes on the host, or `undefined` for a project with none. */
  readonly diskBytes: number | undefined
  /** For display; two projects may share one. */
  readonly label: string
  readonly lastLaunch: BootLog.LastLaunch
  /** Whether it is here for its running VM alone, being under none of the roots. */
  readonly outside: boolean
  /** Why igloo would refuse to run it, for a marker it cannot use. */
  readonly problem: string | undefined
  readonly root: string
  readonly templates: Templates.Comparison
  /** Its VM, unless it is stopped. */
  readonly vm: VmStatus | undefined
}

/**
 * The bytes a file takes on the host, which for a disk is less than its size:
 * it is sparse. In `.igloo/` beside the shares, where no guest writes.
 */
const allocated = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(file).pipe(Effect.option)
  return Option.flatMap(info, found => found.blocks).pipe(
    Option.map(blocks => blocks * 512),
    Option.getOrUndefined,
  )
})

const statusOf = Effect.fnUntraced(function* (
  root: string,
  opened: Result.Result<Project.Opened | undefined, Project.ProjectError>,
  templatesDir: string | undefined,
  vm: VmStatus | undefined,
  outside: boolean,
) {
  const project = Project.forRoot(root)
  const marker = Result.isSuccess(opened) ? opened.success?.marker : undefined
  return {
    diskBytes: yield* allocated(project.diskImage),
    label: project.label,
    lastLaunch: yield* BootLog.lastLaunch(project.logDir),
    outside,
    problem: Result.isFailure(opened) ? opened.failure.message : undefined,
    root,
    templates:
      marker === undefined
        ? Templates.NOT_COMPARED
        : yield* Templates.compare(templatesDir, marker.template, root),
    vm,
  } satisfies ProjectStatus
})

/**
 * Every project directly under one of `under`, and each of `vms` whose project
 * is not, ordered by label. `unread` is the directories that could not be read,
 * each of which may hold projects this does not name.
 *
 * One that cannot be opened is listed with the reason, and the rest are listed
 * whatever becomes of it.
 */
export const list = Effect.fn('Projects.list')(function* (input: {
  readonly templatesDir: string | undefined
  readonly under: readonly string[]
  readonly vms: readonly VmStatus[]
}) {
  const fs = yield* FileSystem.FileSystem
  const unread: Array<string> = []
  const found = new Map<string, ProjectStatus>()
  const vmAt = new Map(
    input.vms.flatMap(vm => (vm.projectRoot === undefined ? [] : [[vm.projectRoot, vm] as const])),
  )

  for (const dir of input.under) {
    const names = yield* fs.readDirectory(dir).pipe(Effect.option)
    if (Option.isNone(names)) {
      unread.push(dir)
      continue
    }
    for (const name of names.value) {
      // Canonical, as a project's identity is, so a project that two roots
      // reach, or a link beside it, is one project.
      const root = yield* fs.realPath(path.join(dir, name)).pipe(Effect.option)
      if (Option.isNone(root) || found.has(root.value)) continue
      const opened = yield* Effect.result(Project.open(root.value))
      if (Result.isSuccess(opened) && opened.success === undefined) continue
      found.set(
        root.value,
        yield* statusOf(root.value, opened, input.templatesDir, vmAt.get(root.value), false),
      )
    }
  }

  const outside: Array<ProjectStatus> = []
  for (const vm of input.vms) {
    if (vm.projectRoot === undefined) {
      outside.push({
        diskBytes: undefined,
        label: vm.label,
        lastLaunch: { kind: 'never' },
        outside: true,
        problem: undefined,
        root: Format.missing,
        templates: Templates.NOT_COMPARED,
        vm,
      })
    } else if (!found.has(vm.projectRoot)) {
      const opened = yield* Effect.result(Project.open(vm.projectRoot))
      outside.push(yield* statusOf(vm.projectRoot, opened, input.templatesDir, vm, true))
    }
  }

  return {
    projects: [...found.values(), ...outside].toSorted(
      (a, b) => compareText(a.label, b.label) || compareText(a.root, b.root),
    ),
    unread,
  }
})

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** `now` is the time the launches are measured back from. */
export const lastLaunch = (launch: BootLog.LastLaunch, now: number): string => {
  if (launch.kind !== 'ended') return launch.kind
  const ago = `${Format.duration(now - launch.at)} ago`
  return launch.outcome === 'success' ? ago : `${ago}, ${launch.outcome}`
}

const counted = (files: readonly Templates.Compared[]): string =>
  Templates.STATUSES.flatMap(status => {
    const count = files.filter(file => file.status === status).length
    return count === 0 ? [] : [`${String(count)} ${status}`]
  }).join(', ')

/** The templates column: the project's set, with how many of its files stand each way. */
export const templates = (compared: Templates.Comparison): string => {
  if (compared.kind === 'none') return Format.missing
  if (compared.kind === 'gone') return `${compared.name}: no longer declared`
  return `${compared.name}: ${compared.files.length === 0 ? 'empty' : counted(compared.files)}`
}

/** `ls --all`'s table. */
export const table = (projects: readonly ProjectStatus[], now: number): string =>
  Format.table(
    ['NAME', 'STATUS', 'LAST LAUNCH', 'DISK', 'TEMPLATES', 'PROJECT'],
    projects.map(project => [
      Format.cell(project.label),
      project.vm?.state ?? 'stopped',
      lastLaunch(project.lastLaunch, now),
      Format.bytes(project.diskBytes),
      templates(project.templates),
      `${Format.cell(project.root)}${project.outside ? ' (outside the project roots)' : ''}`,
    ]),
  )

/** Each file of each project's set, for `ls --all --verbose`. */
export const files = (projects: readonly ProjectStatus[]): string =>
  projects
    .flatMap(project => {
      if (project.templates.kind !== 'set' || project.templates.files.length === 0) return []
      const width = Math.max(...Templates.STATUSES.map(status => status.length))
      return [
        `${Format.cell(project.root)}: templates (${project.templates.name})`,
        ...project.templates.files.map(
          file => `  ${file.status.padEnd(width)}  ${Format.cell(file.path)}`,
        ),
      ]
    })
    .join('\n')
