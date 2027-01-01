import { BunServices } from '@effect/platform-bun'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Result, Scope } from 'effect'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'

import * as Cid from './Cid.ts'
import * as Evaluation from './Evaluation.ts'
import * as Project from './Project.ts'
import * as Templates from './Templates.ts'

const provided = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('Project.forRoot', () => {
  it('puts everything durable under .igloo/', () => {
    const project = Project.forRoot('/home/you/projects/api')
    assert.strictEqual(project.iglooDir, '/home/you/projects/api/.igloo')
    assert.strictEqual(project.homeDir, '/home/you/projects/api/.igloo/home')
    assert.strictEqual(project.sshDir, '/home/you/projects/api/.igloo/ssh')
    assert.strictEqual(project.tlsDir, '/home/you/projects/api/.igloo/tls')
    assert.strictEqual(project.logDir, '/home/you/projects/api/.igloo/logs')
    assert.strictEqual(project.workspaceDir, '/home/you/projects/api/workspace')
  })

  it('names the gc-root so `nh clean` will not reap it', () => {
    // `nh clean` deletes indirect roots matching `.*result.*` or `.*\.direnv.*`
    // and then collects, which takes the store out from under a live VM.
    const link = Project.forRoot('/home/you/projects/api').runnerRootLink
    assert.isFalse(/result|\.direnv/.test(link))
    assert.strictEqual(link, '/home/you/projects/api/.igloo/runners/current')
  })

  it("names each input's gc-root so `nh clean` will not reap it", () => {
    // Named for the nodes of igloo's own lock, so an input added under a name
    // one of the patterns matches fails here.
    const lock = readFileSync(new URL('../flake.lock', import.meta.url), 'utf8')
    const sources = Evaluation.lockedSources(lock)
    assert.isNotEmpty(sources)
    const dir = Project.forRoot('/home/you/projects/api').inputRootsDir
    assert.strictEqual(dir, '/home/you/projects/api/.igloo/runners/inputs')
    for (const { name } of sources) assert.isFalse(/result|\.direnv/.test(`${dir}/${name}`), name)
  })

  it('derives the CID from the path, not the label', () => {
    // Two projects with the same basename must not collide, or one project's
    // `up` finds the other's VM and reports it already running.
    const a = Project.forRoot('/home/you/work/api')
    const b = Project.forRoot('/home/you/personal/api')
    assert.strictEqual(a.label, b.label)
    assert.notStrictEqual(a.cid, b.cid)
    assert.notStrictEqual(a.id, b.id)
  })

  it('is stable for a path and matches Cid.forIdentity', () => {
    const root = '/home/you/projects/api'
    assert.strictEqual(Project.forRoot(root).cid, Cid.forIdentity(root))
    assert.strictEqual(Project.forRoot(root).id, Project.forRoot(root).id)
  })

  it('carries an overridden CID into the id', () => {
    // Otherwise `--cid` would leave the slice name advertising a CID the VM does
    // not have, and `ls` reads the CID off the slice name.
    const project = Project.forRoot('/home/you/projects/api', 0x2beef)
    assert.strictEqual(project.cid, 0x2beef)
    assert.strictEqual(project.id, 'api-2beef')
  })
})

describe('Project.parseId', () => {
  it('round-trips a label and CID through an id', () => {
    const project = Project.forRoot('/home/you/projects/api')
    assert.deepStrictEqual(Project.parseId(project.id), {
      cid: project.cid,
      label: 'api',
    })
  })

  it('keeps a hyphenated label whole', () => {
    const project = Project.forRoot('/home/you/projects/igloo-next')
    assert.strictEqual(Project.parseId(project.id)?.label, 'igloo-next')
  })

  it('does not mistake a label that ends in hex for a CID', () => {
    // `api-2c` is a plausible project name; 0x2c is far below the range derived
    // CIDs occupy, which is what distinguishes the two.
    assert.isUndefined(Project.parseId('api-2c'))
    assert.isUndefined(Project.parseId('api-beef'))
    assert.isUndefined(Project.parseId('api'))
  })

  it('rejects a suffix that is not hex', () => {
    assert.isUndefined(Project.parseId('api-notahexnumber'))
  })
})

describe('Project.init and find', () => {
  it.effect('creates the skeleton and finds it from a subdirectory', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const tmp = yield* fs.makeTempDirectoryScoped()
        const root = path.join(tmp, 'api')

        const { project: created } = yield* Project.init(root)
        assert.isTrue(yield* fs.exists(path.join(root, '.igloo/project.json')))
        assert.isTrue(yield* fs.exists(created.homeDir))
        assert.isTrue(yield* fs.exists(created.workspaceDir))
        // `*`, because none of it belongs in the project's history — a keypair, a
        // gc-root, logs, and a home directory an agent writes to continuously.
        assert.strictEqual(
          (yield* fs.readFileString(path.join(created.iglooDir, '.gitignore'))).trim(),
          '*',
        )

        // Discovery works from anywhere inside, the way `git` does.
        const deep = path.join(created.workspaceDir, 'repo/src')
        yield* fs.makeDirectory(deep, { recursive: true })
        const found = yield* Project.find(deep)
        assert.strictEqual(found.root, created.root)
        assert.strictEqual(found.id, created.id)
      }),
    ),
  )

  it.effect('is idempotent and backfills a missing .gitignore', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const tmp = yield* fs.makeTempDirectoryScoped()
        const root = path.join(tmp, 'api')

        const { project: first } = yield* Project.init(root)
        const marker = path.join(root, '.igloo/project.json')
        const original = yield* fs.readFileString(marker)
        yield* fs.remove(path.join(first.iglooDir, '.gitignore'))

        yield* Project.init(root)
        // The marker is not rewritten — its createdAt is a fact about the project.
        assert.strictEqual(yield* fs.readFileString(marker), original)
        assert.isTrue(yield* fs.exists(path.join(first.iglooDir, '.gitignore')))
      }),
    ),
  )

  it.effect('fails with the path it searched when there is no project', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const tmp = yield* fs.makeTempDirectoryScoped()
        const result = yield* Project.find(tmp).pipe(Effect.result)

        assert.strictEqual(result._tag, 'Failure')
        assert.include(result._tag === 'Failure' ? result.failure.message : '', tmp)
      }),
    ),
  )

  it.effect('rejects a marker that is not valid', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const tmp = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(path.join(tmp, '.igloo'), { recursive: true })
        // Stops at the marker rather than walking past it: a corrupt marker is a
        // project to complain about, not a directory to search above.
        yield* fs.writeFileString(path.join(tmp, '.igloo/project.json'), '{"version":99}')

        const result = yield* Project.find(tmp).pipe(Effect.result)
        assert.strictEqual(result._tag, 'Failure')
        assert.include(
          result._tag === 'Failure' ? result.failure.message : '',
          'not a valid marker',
        )
      }),
    ),
  )

  describe('inside another project', () => {
    const plant = Effect.fnUntraced(function* (root: string) {
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(path.join(root, '.igloo'), { recursive: true })
      yield* fs.writeFileString(
        path.join(root, '.igloo/project.json'),
        '{"createdAt":"2026-01-01T00:00:00.000Z","version":1}\n',
      )
    })

    const refusal = <A>(result: Result.Result<A, { readonly message: string }>) =>
      Result.isFailure(result) ? result.failure.message : ''

    // The guest writes the workspace and /root, so a marker there could be its
    // own, with an igloo-policy.nix beside it that the host would then trust.
    it.effect('refuses a marker in a checkout in the workspace, naming both projects', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { project: outer } = yield* Project.init(
            path.join(yield* fs.makeTempDirectoryScoped(), 'api'),
          )
          const checkout = path.join(outer.workspaceDir, 'repo')
          yield* plant(checkout)
          yield* fs.makeDirectory(path.join(checkout, 'src'))

          const message = refusal(
            yield* Project.find(path.join(checkout, 'src')).pipe(Effect.result),
          )
          assert.include(message, `refusing the project at ${checkout}:`)
          assert.include(message, `the project at ${outer.root} writes`)
        }),
      ),
    )

    it.effect('refuses one at the workspace itself and one in the home directory', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { project: outer } = yield* Project.init(
            path.join(yield* fs.makeTempDirectoryScoped(), 'api'),
          )
          const inHome = path.join(outer.homeDir, 'src')
          yield* plant(outer.workspaceDir)
          yield* plant(inHome)

          assert.include(
            refusal(yield* Project.find(outer.workspaceDir).pipe(Effect.result)),
            `inside ${outer.workspaceDir},`,
          )
          assert.include(
            refusal(yield* Project.find(inHome).pipe(Effect.result)),
            `inside ${outer.homeDir},`,
          )
        }),
      ),
    )

    it.effect('looks past a nearer marker whose own workspace does not hold the root', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { project: outer } = yield* Project.init(
            path.join(yield* fs.makeTempDirectoryScoped(), 'api'),
          )
          const middle = path.join(outer.workspaceDir, 'repo')
          const inner = path.join(middle, 'tools')
          yield* plant(middle)
          yield* plant(inner)

          assert.include(
            refusal(yield* Project.find(inner).pipe(Effect.result)),
            `the project at ${outer.root} writes`,
          )
        }),
      ),
    )

    it.effect('allows one beside the workspace, whatever its name begins with', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { project: outer } = yield* Project.init(
            path.join(yield* fs.makeTempDirectoryScoped(), 'api'),
          )
          const beside = `${outer.workspaceDir}-old`
          yield* plant(beside)

          assert.strictEqual((yield* Project.find(beside)).root, beside)
        }),
      ),
    )

    it.effect('is refused by init, which leaves no marker', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { project: outer } = yield* Project.init(
            path.join(yield* fs.makeTempDirectoryScoped(), 'api'),
          )
          const nested = path.join(outer.workspaceDir, 'repo')

          assert.include(
            refusal(yield* Project.init(nested).pipe(Effect.result)),
            `refusing the project at ${nested}:`,
          )
          assert.isFalse(yield* fs.exists(path.join(nested, '.igloo')))
        }),
      ),
    )
  })

  // A share that is a link has its guest write where the link leads, below no
  // marker, so a project its guest made there would not be inside anything.
  describe('with a share that is a link', () => {
    const refusal = <A>(result: Result.Result<A, { readonly message: string }>) =>
      Result.isFailure(result) ? result.failure.message : ''

    it.effect('refuses a workspace that is a link, naming where it leads', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
          const { project } = yield* Project.init(path.join(dir, 'api'))
          const code = path.join(dir, 'code')
          yield* fs.makeDirectory(code)
          yield* fs.remove(project.workspaceDir, { recursive: true })
          yield* fs.symlink(code, project.workspaceDir)

          assert.include(
            refusal(yield* Project.refuseLinkedShares(project).pipe(Effect.result)),
            `refusing ${project.workspaceDir}: it leads to ${code}.`,
          )
        }),
      ),
    )

    it.effect('refuses a home under a linked .igloo', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
          const { project } = yield* Project.init(path.join(dir, 'api'))
          const elsewhere = path.join(dir, 'state')
          yield* fs.rename(project.iglooDir, elsewhere)
          yield* fs.symlink(elsewhere, project.iglooDir)

          assert.include(
            refusal(yield* Project.refuseLinkedShares(project).pipe(Effect.result)),
            `refusing ${project.homeDir}: it leads to ${path.join(elsewhere, 'home')}.`,
          )
        }),
      ),
    )

    it.effect('is refused by init, which writes no marker', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
          const root = path.join(dir, 'api')
          const code = path.join(dir, 'code')
          yield* fs.makeDirectory(root)
          yield* fs.makeDirectory(code)
          yield* fs.symlink(code, path.join(root, 'workspace'))

          assert.include(
            refusal(yield* Project.init(root).pipe(Effect.result)),
            `refusing ${path.join(root, 'workspace')}: it leads to ${code}.`,
          )
          assert.isFalse(yield* fs.exists(path.join(root, '.igloo/project.json')))
        }),
      ),
    )
  })

  describe('with templates', () => {
    const failure = <A>(result: Result.Result<A, { readonly message: string }>) =>
      Result.isFailure(result) ? result.failure.message : ''

    /**
     * A templates directory holding `files`, each by its path under it, which
     * begins with the name of its set, and a directory to make projects in.
     */
    const declared = Effect.fnUntraced(function* (files: Readonly<Record<string, string>>) {
      const fs = yield* FileSystem.FileSystem
      const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const dir = path.join(tmp, 'layer/templates')
      for (const [relative, content] of Object.entries(files)) {
        yield* fs.makeDirectory(path.join(dir, path.dirname(relative)), { recursive: true })
        yield* fs.writeFileString(path.join(dir, relative), content)
      }
      return { dir, projects: path.join(tmp, 'projects') }
    })

    it.effect('writes them into a project it creates, filled in for it', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { dir, projects } = yield* declared({
            'default/.vscode/settings.json': '{ "fmt": "@oxfmt@", "title": "@project_name@" }\n',
            'default/workspace/CLAUDE.md': '# @project_name@, at @project_root@\n',
          })
          yield* fs.symlink('CLAUDE.md', path.join(dir, 'default/workspace/AGENTS.md'))
          // Reached through a link, so the root a template is given is the
          // canonical one and not the path `init` was called with.
          yield* fs.makeDirectory(projects)
          yield* fs.symlink(projects, `${projects}-link`)

          const { created, project, templates } = yield* Project.init(`${projects}-link/atlas`, {
            dir,
            set: { oxfmt: 'node_modules/.bin/oxfmt' },
          })
          assert.isTrue(created)
          assert.strictEqual(project.root, path.join(projects, 'atlas'))
          assert.deepStrictEqual(templates, {
            kind: 'set',
            name: 'default',
            outcomes: [
              { kind: 'wrote', path: '.vscode/settings.json' },
              { kind: 'linked', path: 'workspace/AGENTS.md', target: 'CLAUDE.md' },
              { kind: 'wrote', path: 'workspace/CLAUDE.md' },
            ],
          })
          assert.strictEqual(
            yield* fs.readFileString(path.join(project.root, '.vscode/settings.json')),
            '{ "fmt": "node_modules/.bin/oxfmt", "title": "atlas" }\n',
          )
          assert.strictEqual(
            yield* fs.readFileString(path.join(project.workspaceDir, 'CLAUDE.md')),
            `# atlas, at ${project.root}\n`,
          )
          assert.strictEqual(
            yield* fs.readLink(path.join(project.workspaceDir, 'AGENTS.md')),
            'CLAUDE.md',
          )
          assert.isTrue(yield* fs.exists(path.join(project.root, '.igloo/project.json')))
        }),
      ),
    )

    it.effect('creates nothing, the directory included, when one cannot be filled in', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { dir, projects } = yield* declared({
            'default/.vscode/settings.json': '{ "fmt": "@oxfmt@" }\n',
            'default/README.md': 'filled in with nothing\n',
          })
          const absent = path.join(projects, 'atlas')
          const held = path.join(projects, 'blog')
          yield* fs.makeDirectory(held, { recursive: true })
          yield* fs.writeFileString(path.join(held, 'notes.md'), 'mine\n')

          for (const root of [absent, held]) {
            assert.include(
              failure(yield* Project.init(root, { dir, set: {} }).pipe(Effect.result)),
              '\n  .vscode/settings.json: @oxfmt@\n',
            )
          }
          assert.isFalse(yield* fs.exists(absent))
          assert.deepStrictEqual(yield* fs.readDirectory(held), ['notes.md'])
          assert.deepStrictEqual(yield* fs.readDirectory(projects), ['blog'])
        }),
      ),
    )

    it.effect('creates nothing when one would be written through a link', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { dir, projects } = yield* declared({ 'default/.vscode/settings.json': '{ }\n' })
          const root = path.join(projects, 'atlas')
          const elsewhere = path.join(projects, 'elsewhere')
          yield* fs.makeDirectory(root, { recursive: true })
          yield* fs.makeDirectory(elsewhere)
          yield* fs.symlink(elsewhere, path.join(root, '.vscode'))

          assert.include(
            failure(yield* Project.init(root, { dir, set: {} }).pipe(Effect.result)),
            `refusing the template .vscode/settings.json: ${path.join(root, '.vscode')} is a link`,
          )
          assert.deepStrictEqual(yield* fs.readDirectory(root), ['.vscode'])
          assert.deepStrictEqual(yield* fs.readDirectory(elsewhere), [])
        }),
      ),
    )

    it.effect('writes none when the skeleton fails', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { dir, projects } = yield* declared({ 'default/README.md': 'read me\n' })
          const root = path.join(projects, 'atlas')
          const code = path.join(projects, 'code')
          yield* fs.makeDirectory(root, { recursive: true })
          yield* fs.makeDirectory(code)
          yield* fs.symlink(code, path.join(root, 'workspace'))

          assert.include(
            failure(yield* Project.init(root, { dir, set: {} }).pipe(Effect.result)),
            `refusing ${path.join(root, 'workspace')}: it leads to ${code}.`,
          )
          assert.isFalse(yield* fs.exists(path.join(root, 'README.md')))
        }),
      ),
    )

    it.effect('leaves what the directory already holds, and says which it skipped', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { dir, projects } = yield* declared({
            'default/README.md': 'from the template\n',
            'default/workspace/CLAUDE.md': 'from the template\n',
          })
          const root = path.join(projects, 'atlas')
          yield* fs.makeDirectory(path.join(root, 'workspace'), { recursive: true })
          yield* fs.writeFileString(path.join(root, 'README.md'), 'mine\n')
          yield* fs.symlink('nowhere', path.join(root, 'workspace/CLAUDE.md'))

          const { templates } = yield* Project.init(root, { dir, set: {} })
          assert.deepStrictEqual(templates, {
            kind: 'set',
            name: 'default',
            outcomes: [
              { kind: 'skipped', path: 'README.md' },
              { kind: 'skipped', path: 'workspace/CLAUDE.md' },
            ],
          })
          assert.strictEqual(yield* fs.readFileString(path.join(root, 'README.md')), 'mine\n')
          assert.strictEqual(yield* fs.readLink(path.join(root, 'workspace/CLAUDE.md')), 'nowhere')
        }),
      ),
    )

    it.effect('writes none into what is already a project, and still backfills', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          // One that could not be filled in, which an existing project never
          // finds out: its templates are not read.
          const { dir, projects } = yield* declared({ 'default/README.md': '@owner@\n' })
          const root = path.join(projects, 'atlas')
          const { project } = yield* Project.init(root)
          yield* fs.remove(path.join(project.iglooDir, '.gitignore'))

          const again = yield* Project.init(root, { dir, set: {} })
          assert.isFalse(again.created)
          assert.deepStrictEqual(again.templates, Templates.NONE)
          assert.isFalse(yield* fs.exists(path.join(root, 'README.md')))
          assert.isTrue(yield* fs.exists(path.join(project.iglooDir, '.gitignore')))
        }),
      ),
    )

    it.effect('creates the skeleton alone when none are declared', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { dir, projects } = yield* declared({})
          const root = path.join(projects, 'atlas')

          const { created, templates } = yield* Project.init(root, { dir, set: {} })
          assert.isTrue(created)
          assert.deepStrictEqual(templates, Templates.NONE)
          assert.deepStrictEqual((yield* fs.readDirectory(root)).toSorted(), [
            '.igloo',
            'workspace',
          ])
        }),
      ),
    )

    it.effect('writes the set --template names, and default without it', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { dir, projects } = yield* declared({
            'default/README.md': 'default\n',
            'rust/README.md': 'rust\n',
            'rust/workspace/Cargo.toml': '[package]\nname = "@project_name@"\n',
          })
          const rust = path.join(projects, 'atlas')
          const plain = path.join(projects, 'blog')

          const written = yield* Project.init(rust, { dir, set: {}, template: 'rust' })
          assert.deepStrictEqual(written.templates, {
            kind: 'set',
            name: 'rust',
            outcomes: [
              { kind: 'wrote', path: 'README.md' },
              { kind: 'wrote', path: 'workspace/Cargo.toml' },
            ],
          })
          assert.strictEqual(yield* fs.readFileString(path.join(rust, 'README.md')), 'rust\n')
          assert.strictEqual(
            yield* fs.readFileString(path.join(rust, 'workspace/Cargo.toml')),
            '[package]\nname = "atlas"\n',
          )

          const { templates } = yield* Project.init(plain, { dir, set: {} })
          assert.deepStrictEqual(templates, {
            kind: 'set',
            name: 'default',
            outcomes: [{ kind: 'wrote', path: 'README.md' }],
          })
          assert.strictEqual(yield* fs.readFileString(path.join(plain, 'README.md')), 'default\n')
        }),
      ),
    )

    it.effect('writes none where no set is default and none is named, and names the sets', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { dir, projects } = yield* declared({
            'no-agents/igloo.nix': '{ }\n',
            'rust/README.md': 'rust\n',
          })
          const root = path.join(projects, 'atlas')

          const { created, templates } = yield* Project.init(root, { dir, set: {} })
          assert.isTrue(created)
          assert.deepStrictEqual(templates, { kind: 'none', sets: ['no-agents', 'rust'] })
          assert.deepStrictEqual((yield* fs.readDirectory(root)).toSorted(), [
            '.igloo',
            'workspace',
          ])
        }),
      ),
    )

    it.effect('creates nothing for a --template no set has, and names the sets', () =>
      provided(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { dir, projects } = yield* declared({
            'default/README.md': 'default\n',
            'rust/README.md': 'rust\n',
          })
          const absent = path.join(projects, 'atlas')
          const held = path.join(projects, 'blog')
          yield* fs.makeDirectory(held, { recursive: true })
          yield* fs.writeFileString(path.join(held, 'notes.md'), 'mine\n')

          for (const root of [absent, held]) {
            assert.include(
              failure(
                yield* Project.init(root, { dir, set: {}, template: 'python' }).pipe(Effect.result),
              ),
              '--template python: no set of templates has that name. programs.igloo.templates declares default, rust',
            )
          }
          assert.isFalse(yield* fs.exists(absent))
          assert.deepStrictEqual(yield* fs.readDirectory(held), ['notes.md'])
          assert.deepStrictEqual(yield* fs.readDirectory(projects), ['blog'])
        }),
      ),
    )
  })

  it.effect('resolves the starting path, so a symlinked route gives one identity', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const tmp = yield* fs.makeTempDirectoryScoped()
        const root = path.join(tmp, 'api')
        const { project: created } = yield* Project.init(root)

        const link = path.join(tmp, 'link-to-api')
        yield* fs.symlink(root, link)
        const viaLink = yield* Project.find(link)

        // The identity is the canonical path: reached the other way, the same
        // project must not get a second CID and a second slice.
        assert.strictEqual(viaLink.root, created.root)
        assert.strictEqual(viaLink.cid, created.cid)
      }),
    ),
  )
})

describe('Project.resolveContext', () => {
  const where = '/home/you/api/igloo-policy.nix'
  const refusal = <A>(result: Result.Result<A, { readonly message: string }>) =>
    Result.isFailure(result) ? result.failure.message : ''
  /** A scratch directory, resolved, so that what the check resolves compares equal. */
  const scratch = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  })

  it.effect('serves each folder where its links lead, by name', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* scratch
        const notes = path.join(dir, 'notes')
        yield* fs.makeDirectory(path.join(notes, 'deep'), { recursive: true })
        yield* fs.symlink(notes, path.join(dir, 'link'))
        assert.deepStrictEqual(
          yield* Project.resolveContext(where, [
            { name: 'direct', path: notes },
            { name: 'linked', path: path.join(dir, 'link') },
          ]),
          [
            { name: 'direct', source: notes },
            { name: 'linked', source: notes },
          ],
        )
      }),
    ),
  )

  it.effect("serves another project's workspace, or a folder in it", () =>
    provided(
      Effect.gen(function* () {
        const dir = yield* scratch
        const { project } = yield* Project.init(path.join(dir, 'other'))
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(path.join(project.workspaceDir, 'docs'))
        const served = yield* Project.resolveContext(where, [
          { name: 'other', path: project.workspaceDir },
          { name: 'docs', path: path.join(project.workspaceDir, 'docs') },
        ])
        assert.strictEqual(served.length, 2)
      }),
    ),
  )

  it.effect('refuses a folder that is not there, or a file', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* scratch
        const file = path.join(dir, 'notes.md')
        yield* fs.writeFileString(file, '')
        assert.include(
          refusal(
            yield* Project.resolveContext(where, [
              { name: 'gone', path: path.join(dir, 'gone') },
            ]).pipe(Effect.result),
          ),
          `${where}: \`context.gone\` is ${path.join(dir, 'gone')}, which does not exist.`,
        )
        assert.include(
          refusal(
            yield* Project.resolveContext(where, [{ name: 'notes', path: file }]).pipe(
              Effect.result,
            ),
          ),
          'which is not a folder',
        )
      }),
    ),
  )

  it.effect('refuses a link that leads into the store', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* scratch
        const link = path.join(dir, 'store')
        yield* fs.symlink('/nix/store', link)
        assert.include(
          refusal(
            yield* Project.resolveContext(where, [{ name: 'store', path: link }]).pipe(
              Effect.result,
            ),
          ),
          'which leads to /nix/store, in the Nix store',
        )
      }),
    ),
  )

  it.effect("refuses a folder inside a project's .igloo/, its home among them", () =>
    provided(
      Effect.gen(function* () {
        const dir = yield* scratch
        const { project } = yield* Project.init(path.join(dir, 'other'))
        for (const folder of [project.iglooDir, project.homeDir]) {
          const message = refusal(
            yield* Project.resolveContext(where, [{ name: 'x', path: folder }]).pipe(Effect.result),
          )
          assert.include(message, `inside ${project.iglooDir}`, folder)
          assert.include(message, `Name a folder in ${project.workspaceDir} instead.`)
        }
      }),
    ),
  )

  it.effect('refuses a folder holding a project, however deep, naming its workspace', () =>
    provided(
      Effect.gen(function* () {
        const dir = yield* scratch
        const { project } = yield* Project.init(path.join(dir, 'a', 'b', 'other'))
        for (const folder of [dir, project.root]) {
          const message = refusal(
            yield* Project.resolveContext(where, [{ name: 'x', path: folder }]).pipe(Effect.result),
          )
          assert.include(message, `which holds the project at ${project.root}`, folder)
          assert.include(message, `Name ${project.workspaceDir}, or a folder in it, instead.`)
        }
      }),
    ),
  )

  it.effect('follows no link looking for a project, as the guest could not', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* scratch
        yield* Project.init(path.join(dir, 'other'))
        const notes = path.join(dir, 'notes')
        yield* fs.makeDirectory(notes)
        yield* fs.symlink(path.join(dir, 'other'), path.join(notes, 'other'))
        yield* fs.symlink(notes, path.join(notes, 'loop'))
        assert.deepStrictEqual(
          yield* Project.resolveContext(where, [{ name: 'notes', path: notes }]),
          [{ name: 'notes', source: notes }],
        )
      }),
    ),
  )
})
