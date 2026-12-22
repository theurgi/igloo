import type { VmStatus } from './Vm.ts'

import { BunServices } from '@effect/platform-bun'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, FileSystem, Result, Scope } from 'effect'
import * as path from 'node:path'

import * as BootLog from './BootLog.ts'
import * as Project from './Project.ts'
import * as Projects from './Projects.ts'
import * as Templates from './Templates.ts'

const provided = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(BunServices.layer))

const vmOf = (projectRoot: string | undefined, label = 'api'): VmStatus => ({
  broker: undefined,
  cid: 1_000_000,
  id: `${label}-f4240`,
  label,
  memoryBytes: undefined,
  projectRoot,
  slice: 'igloo-x.slice',
  state: 'running',
  uptimeMillis: 1000,
})

/** A directory of projects, and sets of templates given as files by path. */
const scratch = Effect.fnUntraced(function* (
  sets: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
) {
  const fs = yield* FileSystem.FileSystem
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const under = path.join(tmp, 'projects')
  const templatesDir = path.join(tmp, 'layer', 'templates')
  yield* fs.makeDirectory(under)
  for (const [name, files] of Object.entries(sets)) {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(templatesDir, name, file)
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.writeFileString(target, content)
    }
  }
  return { templatesDir, tmp, under }
})

/** Each file of a project's set by its status, or how the set itself stands. */
const standing = (compared: Templates.Comparison | undefined) =>
  compared?.kind === 'set'
    ? Object.fromEntries(compared.files.map(file => [file.path, file.status]))
    : compared

describe('Projects.roots', () => {
  it.effect('reads the user layer’s directories, and none where there are none', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const layer = yield* fs.makeTempDirectoryScoped()
        const file = path.join(layer, 'project-roots.json')

        assert.isUndefined(yield* Projects.roots(undefined))
        assert.isUndefined(yield* Projects.roots(layer))
        yield* fs.writeFileString(file, '["/home/you/projects","/srv"]')
        assert.deepStrictEqual(yield* Projects.roots(layer), ['/home/you/projects', '/srv'])

        for (const broken of ['["projects"]', '{ }', 'x']) {
          yield* fs.writeFileString(file, broken)
          assert.isTrue(Result.isFailure(yield* Effect.result(Projects.roots(layer))), broken)
        }
      }),
    ),
  )
})

describe('Projects.list', () => {
  it.effect('lists the projects directly under a root, whatever state each is in', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { templatesDir, tmp, under } = yield* scratch()
        yield* Project.init(path.join(under, 'fresh'))
        yield* Project.init(path.join(under, 'group', 'deeper'))
        const ran = (yield* Project.init(path.join(under, 'ran'))).project
        const boot = yield* BootLog.open(ran.logDir)
        yield* boot.finish(Exit.fail(new BootLog.BootLogError({ message: 'no' })))
        yield* fs.writeFile(ran.diskImage, new Uint8Array(8192).fill(1))
        // Nothing in `.igloo/` but the marker, and a marker that is not one.
        for (const [name, marker] of [
          ['bare', '{"createdAt":"2026-01-01T00:00:00.000Z","version":1}'],
          ['broken', '{'],
        ] as const) {
          yield* fs.makeDirectory(path.join(under, name, '.igloo'), { recursive: true })
          yield* fs.writeFileString(path.join(under, name, '.igloo', 'project.json'), marker)
        }
        yield* fs.writeFileString(path.join(under, 'a file'), '')
        yield* fs.makeDirectory(path.join(under, 'not a project'))
        // The same project by another path is the same project.
        yield* fs.symlink(ran.root, path.join(under, 'z-link'))

        const missing = path.join(tmp, 'gone')
        const { projects, unread } = yield* Projects.list({
          templatesDir,
          under: [under, missing, under],
          vms: [vmOf(ran.root)],
        })

        assert.deepStrictEqual(unread, [missing])
        assert.deepStrictEqual(
          projects.map(project => project.label),
          ['bare', 'broken', 'fresh', 'ran'],
        )
        const [bare, broken, fresh, last] = projects
        for (const project of [bare, fresh]) {
          assert.isUndefined(project?.problem)
          assert.isUndefined(project?.vm)
          assert.isUndefined(project?.diskBytes)
          assert.strictEqual(project?.lastLaunch.kind, 'never')
        }
        assert.include(broken?.problem, 'not a valid marker')
        assert.strictEqual(last?.vm?.state, 'running')
        assert.isAtLeast(last?.diskBytes ?? 0, 8192)
        assert.isFalse(last?.outside)
        const launch = last?.lastLaunch
        assert.isTrue(launch?.kind === 'ended' && launch.outcome === 'failure')
      }),
    ),
  )

  it.effect('adds a running VM whose project is elsewhere, or gone, and says so', () =>
    provided(
      Effect.gen(function* () {
        const { templatesDir, tmp, under } = yield* scratch()
        yield* Project.init(path.join(under, 'inside'))
        const elsewhere = (yield* Project.init(path.join(tmp, 'elsewhere'))).project.root
        const { projects } = yield* Projects.list({
          templatesDir,
          under: [under],
          vms: [
            vmOf(elsewhere, 'elsewhere'),
            vmOf(path.join(tmp, 'moved'), 'moved'),
            vmOf(undefined, 'unknown'),
          ],
        })
        assert.deepStrictEqual(
          projects.map(project => [project.label, project.outside]),
          [
            ['elsewhere', true],
            ['inside', false],
            ['moved', true],
            ['unknown', true],
          ],
        )
      }),
    ),
  )

  it.effect('compares each project with the set it was made from', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { templatesDir, under } = yield* scratch({
          default: { 'name.txt': '@project_name@\n', 'workspace/notes.md': 'notes\n' },
          rust: { 'igloo.nix': '{ }\n', 'lang.txt': '@language@\n' },
        })
        const make = (name: string, template?: string) =>
          Project.init(path.join(under, name), {
            dir: templatesDir,
            set: template === 'rust' ? { language: 'en' } : {},
            ...(template === undefined ? {} : { template }),
          })
        const edited = (yield* make('edited')).project
        yield* make('kept')
        yield* make('rust', 'rust')
        yield* Project.init(path.join(under, 'without'))
        yield* fs.writeFileString(path.join(edited.workspaceDir, 'notes.md'), 'NOTES\n')
        yield* fs.remove(path.join(edited.root, 'name.txt'))

        const listed = yield* Projects.list({ templatesDir, under: [under], vms: [] })
        const of = (label: string) =>
          standing(listed.projects.find(project => project.label === label)?.templates)
        assert.deepStrictEqual(of('edited'), {
          'name.txt': 'missing',
          'workspace/notes.md': 'differs',
        })
        assert.deepStrictEqual(of('kept'), { 'name.txt': 'same', 'workspace/notes.md': 'same' })
        // The value was given to `init` and not kept.
        assert.deepStrictEqual(of('rust'), { 'igloo.nix': 'same', 'lang.txt': 'not checked' })
        assert.deepStrictEqual(of('without'), { kind: 'none' })
        assert.notInclude(
          yield* fs.readFileString(path.join(under, 'rust', '.igloo', 'project.json')),
          'language',
        )

        // A set no longer declared is said to be, not read as one with no files.
        yield* fs.remove(path.join(templatesDir, 'rust'), { recursive: true })
        const later = yield* Projects.list({ templatesDir, under: [under], vms: [] })
        assert.deepStrictEqual(
          later.projects.find(project => project.label === 'rust')?.templates,
          { kind: 'gone', name: 'rust' },
        )
      }),
    ),
  )
})

describe('Templates.compare', () => {
  it.effect('reads a marker older than named sets as default, if there is one', () =>
    provided(
      Effect.gen(function* () {
        const { templatesDir, under } = yield* scratch({ default: { a: 'a' } })
        assert.deepStrictEqual(standing(yield* Templates.compare(templatesDir, undefined, under)), {
          a: 'missing',
        })
        for (const dir of [undefined, path.join(under, 'none')]) {
          assert.deepStrictEqual(yield* Templates.compare(dir, undefined, under), { kind: 'none' })
        }
      }),
    ),
  )

  it.effect('follows no link a guest planted, at a file or above it', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { templatesDir, tmp, under } = yield* scratch({
          default: { 'workspace/deep/b': 'same bytes', 'workspace/a': 'same bytes' },
        })
        // What each link leads to is just what the template would write, so
        // only a link that was followed would make either one the same.
        const outside = path.join(tmp, 'outside')
        yield* fs.makeDirectory(outside)
        yield* fs.writeFileString(path.join(outside, 'b'), 'same bytes')
        const root = path.join(under, 'p')
        yield* fs.makeDirectory(path.join(root, 'workspace'), { recursive: true })
        yield* fs.symlink(path.join(outside, 'b'), path.join(root, 'workspace', 'a'))
        yield* fs.symlink(outside, path.join(root, 'workspace', 'deep'))

        assert.deepStrictEqual(standing(yield* Templates.compare(templatesDir, 'default', root)), {
          'workspace/a': 'differs',
          'workspace/deep/b': 'differs',
        })
      }),
    ),
  )

  it.effect('compares a link by where it leads', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { templatesDir, under } = yield* scratch({ default: { a: 'a' } })
        yield* fs.symlink('a', path.join(templatesDir, 'default', 'b'))
        const root = path.join(under, 'p')
        yield* fs.makeDirectory(root)
        yield* fs.symlink('a', path.join(root, 'b'))
        const compared = Effect.map(Templates.compare(templatesDir, 'default', root), standing)
        assert.deepStrictEqual(yield* compared, { a: 'missing', b: 'same' })
        yield* fs.remove(path.join(root, 'b'))
        yield* fs.symlink('elsewhere', path.join(root, 'b'))
        assert.deepStrictEqual(yield* compared, { a: 'missing', b: 'differs' })
      }),
    ),
  )
})

describe('Projects.table', () => {
  const project: Projects.ProjectStatus = {
    diskBytes: undefined,
    label: 'api',
    lastLaunch: { kind: 'never' },
    outside: false,
    problem: undefined,
    root: '/p/api',
    templates: { kind: 'none' },
    vm: undefined,
  }
  const now = 10 * 60_000

  it('is a row for each project, with what is not known as a dash', () => {
    const files = [
      { path: 'a', status: 'same' },
      { path: 'b', status: 'same' },
      { path: 'c', status: 'not checked' },
    ] as const
    assert.strictEqual(
      Projects.table(
        [
          project,
          {
            ...project,
            diskBytes: 2048,
            lastLaunch: { at: 0, kind: 'ended', outcome: 'failure' },
            outside: true,
            root: '/q/api',
            templates: { files, kind: 'set', name: 'rust' },
            vm: vmOf('/q/api'),
          },
        ],
        now,
      ),
      [
        'NAME  STATUS   LAST LAUNCH       DISK  TEMPLATES                    PROJECT',
        'api   stopped  never             -     -                            /p/api',
        'api   running  10m ago, failure  2.0K  rust: 2 same, 1 not checked  /q/api (outside the project roots)',
      ].join('\n'),
    )
  })

  it('prints a name with nothing a terminal would act on', () => {
    const shown = Projects.table(
      [{ ...project, label: 'a\u001b]0;x\u0007b\nc', root: '/p/\u009b2Jd' }],
      now,
    )
    // oxlint-disable-next-line no-control-regex -- control characters are what this looks for
    assert.isFalse(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(shown))
    assert.strictEqual(shown.split('\n').length, 2)
  })

  it('lists each file of each set that has any', () => {
    assert.strictEqual(
      Projects.files([
        project,
        {
          ...project,
          templates: {
            files: [
              { path: 'igloo.nix', status: 'differs' },
              { path: 'lang.txt', status: 'not checked' },
            ],
            kind: 'set',
            name: 'default',
          },
        },
      ]),
      '/p/api: templates (default)\n  differs      igloo.nix\n  not checked  lang.txt',
    )
  })
})
