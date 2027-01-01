import { BunServices } from '@effect/platform-bun'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Result, Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/unstable/process'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'

import * as Binaries from './Binaries.ts'
import * as Config from './Config.ts'
import * as Profiles from './Profiles.ts'
import * as Sites from './Sites.ts'

const provided = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Scope.Scope
  >,
) => effect.pipe(Effect.scoped, Effect.provide(BunServices.layer))

const userPolicyName = 'programs.igloo.policy'
const projectRoot = '/home/you/projects/api'
const projectPolicyPath = `${projectRoot}/igloo-policy.nix`

/**
 * The profiles igloo ships, read as the CLI reads them, from the JSON the
 * package carries: `IGLOO_PROFILES`, which the devshell sets.
 */
const shipped = ((): ReadonlyMap<string, Profiles.Profile> => {
  const file = process.env['IGLOO_PROFILES']
  if (file === undefined || file === '')
    throw new Error('IGLOO_PROFILES is not set: run the tests in `nix develop`')
  return Result.getOrThrow(Profiles.read(file, JSON.parse(readFileSync(file, 'utf8'))))
})()

/** The lists of sites igloo ships, read as the CLI reads them: `IGLOO_SITES`, which the devshell sets. */
const shippedSites = ((): Sites.Lists => {
  const file = process.env['IGLOO_SITES']
  if (file === undefined || file === '')
    throw new Error('IGLOO_SITES is not set: run the tests in `nix develop`')
  return Result.getOrThrow(Sites.read(file, JSON.parse(readFileSync(file, 'utf8'))))
})()

const layers = (input: {
  readonly aliases?: readonly string[]
  readonly project?: Record<string, unknown>
  readonly user?: Record<string, unknown>
}): Config.Layers => ({
  igloo: shipped,
  iglooSites: shippedSites,
  project:
    input.project === undefined ? undefined : { path: projectPolicyPath, values: input.project },
  projectAliases: input.aliases ?? [],
  projectRoot: input.project === undefined ? undefined : projectRoot,
  user: input.user === undefined ? undefined : { path: userPolicyName, values: input.user },
  userPolicyName,
})

type Input = Parameters<typeof layers>[0]

const composed = (input: Input): Config.Policy =>
  Result.getOrThrow(Config.compose(layers(input))).policy

/** `composed`, for a user layer that lets a VM reach the network, which one with a brokered credential has to. */
const online = (input: Input): Config.Policy =>
  composed({ ...input, user: { network: [], ...input.user } })

const notes = (input: Input): readonly string[] =>
  Result.getOrThrow(Config.compose(layers(input))).notes

/** The diagnostic these layers produce, and a failure if they compose after all. */
const refused = (input: Input): string => {
  const result = Config.compose(layers(input))
  if (Result.isFailure(result)) return result.failure.message
  throw new Error(`expected a diagnostic, got ${JSON.stringify(result.success)}`)
}

/**
 * A `nix` that answers `eval` from a file the test wrote, so the policy files are
 * read the way a real launch reads them — by evaluating Nix — without needing a
 * nix in the sandbox this suite runs in.
 *
 * It echoes the expression it was given into a log, because the one thing an
 * argument-shape assertion cannot check is that the expression names the files
 * that exist and no others.
 *
 * Beside it, a stand-in for `igloo-landlock`, which records its rules and the
 * cache nix is pointed at, and runs nix unrestricted.
 */
const fakeNix = Effect.fnUntraced(function* (dir: string, json: string) {
  const fs = yield* FileSystem.FileSystem
  const file = path.join(dir, 'fake-nix')
  const log = path.join(dir, 'nix-args')
  const rules = path.join(dir, 'landlock-rules')
  yield* fs.writeFileString(
    file,
    `#!/usr/bin/env bash
printf '%s\\n' "$@" > '${log}'
if [ "$1" = "eval" ]; then cat <<'EOJ'
${json}
EOJ
fi
`,
  )
  yield* fs.writeFileString(
    landlockBeside(file),
    `#!/usr/bin/env bash
: > '${rules}'
while [ $# -gt 1 ] && [ "$1" != -- ]; do printf '%s %s\\n' "$1" "$2" >> '${rules}'; shift 2; done
[ "$1" = -- ] || { echo "fake-landlock: no -- before the command" >&2; exit 1; }
shift
printf 'NIX_CACHE_HOME %s\\n' "$NIX_CACHE_HOME" >> '${rules}'
exec "$@"
`,
  )
  yield* fs.chmod(file, 0o755)
  yield* fs.chmod(landlockBeside(file), 0o755)
  return { log, nix: file, rules }
})

const landlockBeside = (nix: string): string => path.join(path.dirname(nix), 'fake-landlock')

const binaries = (nix: string): Binaries.Binaries =>
  Binaries.fromEnv({ IGLOO_LANDLOCK: landlockBeside(nix), IGLOO_NIX: nix })

describe('Config layer paths', () => {
  it('reads the user layer from its directory and the project layer from the project root', () => {
    assert.deepStrictEqual(
      Config.userLayer('/nix/store/1ypxl6n5mj3n2qq0cq4c0s8m7ad2mxk9-igloo-user-layer'),
      {
        content: '/nix/store/1ypxl6n5mj3n2qq0cq4c0s8m7ad2mxk9-igloo-user-layer/igloo.nix',
        policy: '/nix/store/1ypxl6n5mj3n2qq0cq4c0s8m7ad2mxk9-igloo-user-layer/igloo-policy.nix',
      },
    )
    // The project root, never the workspace: the workspace is mounted
    // read-write into the guest.
    assert.deepStrictEqual(Config.projectLayer('/home/you/projects/api'), {
      content: '/home/you/projects/api/igloo.nix',
      policy: projectPolicyPath,
    })
  })
})

describe('Config.compose', () => {
  it('gives a VM with no configuration the settled defaults', () => {
    assert.deepStrictEqual(composed({}), {
      brokerMem: undefined,
      context: [],
      disk: undefined,
      mem: 4096,
      modelServers: [],
      network: 'none',
      ports: [],
      secrets: [],
      tunnel: [],
      upstreamProxy: undefined,
      vcpu: 4,
    })
  })

  it('lets the user layer set the sizes', () => {
    assert.deepStrictEqual(
      composed({ user: { brokerMem: 512, disk: 20480, mem: 8192, vcpu: 8 } }),
      {
        brokerMem: 512,
        context: [],
        disk: 20480,
        mem: 8192,
        modelServers: [],
        network: 'none',
        ports: [],
        secrets: [],
        tunnel: [],
        upstreamProxy: undefined,
        vcpu: 8,
      },
    )
  })

  it("lets a project replace the user's network default", () => {
    assert.strictEqual(
      composed({ project: { network: 'none' }, user: { network: 'internet' } }).network,
      'none',
    )
    // A list is replaced whole, not merged: what a project reaches is read in
    // one file.
    assert.deepStrictEqual(
      composed({ project: { network: ['pypi.org'] }, user: { network: ['registry.npmjs.org'] } })
        .tunnel,
      ['pypi.org'],
    )
    assert.strictEqual(
      composed({ project: { network: 'internet' }, user: { network: ['pypi.org'] } }).tunnel,
      'any',
    )
  })

  it("gives a project the user layer's list when it sets none", () => {
    assert.deepStrictEqual(composed({ project: {}, user: { network: ['pypi.org'] } }).tunnel, [
      'pypi.org',
    ])
  })

  it('takes the network from whichever layer sets it', () => {
    assert.strictEqual(composed({ project: { network: 'internet' } }).tunnel, 'any')
    assert.strictEqual(composed({ project: {}, user: { network: 'internet' } }).tunnel, 'any')
  })

  it('tunnels to exactly the sites listed, and to nothing under none', () => {
    const listed = composed({ project: { network: ['pypi.org', 'files.pythonhosted.org'] } })
    assert.deepStrictEqual(listed.network, ['pypi.org', 'files.pythonhosted.org'])
    assert.deepStrictEqual(listed.tunnel, ['pypi.org', 'files.pythonhosted.org'])
    assert.deepStrictEqual(composed({ project: { network: [] } }).tunnel, [])
    assert.deepStrictEqual(composed({ project: { network: 'none' } }).tunnel, [])
  })

  it('keeps a site as it was written, whatever its case', () => {
    assert.deepStrictEqual(composed({ project: { network: ['PyPI.org'] } }).tunnel, ['PyPI.org'])
  })

  it('takes a host and nothing that is not one', () => {
    for (const host of ['https://pypi.org', 'pypi.org:443', '*.pypi.org', 'pypi.org/simple']) {
      assert.include(refused({ project: { network: [host] } }), 'is not a hostname', host)
      assert.include(refused({ user: { network: [host] } }), 'is not a hostname', host)
    }
  })

  it('refuses a network that is neither word nor list, saying what it may be', () => {
    for (const network of ['all', 443, { sites: ['pypi.org'] }, [443]]) {
      const message = refused({ project: { network } })
      assert.include(message, projectPolicyPath)
    }
    assert.include(refused({ project: { network: 'all' } }), 'a list of sites')
  })

  describe('named lists of sites', () => {
    const igloos = (name: string): readonly string[] => {
      const hosts = shippedSites.get(name)
      if (hosts === undefined) throw new Error(`igloo ships no list named ${name}`)
      return hosts
    }

    it("expands igloo's lists, so the broker is sent hostnames alone", () => {
      const policy = composed({ project: { network: ['@pypi', 'example.com'] } })
      assert.deepStrictEqual(policy.network, [...igloos('pypi'), 'example.com'])
      assert.deepStrictEqual(policy.tunnel, [...igloos('pypi'), 'example.com'])
      assert.deepStrictEqual(composed({ project: {}, user: { network: ['@npm'] } }).tunnel, [
        ...igloos('npm'),
      ])
    })

    it('ships lists that expand to hostnames', () => {
      assert.isAbove(shippedSites.size, 0)
      for (const name of shippedSites.keys()) {
        const tunnel = composed({ project: { network: [`@${name}`] } }).tunnel
        assert.isArray(tunnel, name)
        assert.isAbove(tunnel.length, 0, name)
        for (const host of tunnel) assert.notInclude(host, '@', name)
      }
    })

    it('expands a list that names lists, each host once and in the order first written', () => {
      const tunnel = composed({
        project: { network: ['@base', '@cargo', 'pypi.org'] },
        user: {
          sites: { base: ['@github', '@more'], more: ['example.com', '@pypi'] },
        },
      }).tunnel
      assert.deepStrictEqual(tunnel, [
        ...igloos('github'),
        'example.com',
        ...igloos('pypi'),
        ...igloos('cargo'),
      ])
    })

    it("lets a project start from the user layer's list and add its own", () => {
      const user = { network: ['@base'], sites: { base: ['@github'] } }
      assert.deepStrictEqual(composed({ project: {}, user }).tunnel, [...igloos('github')])
      assert.deepStrictEqual(
        composed({
          project: { network: ['@base', '@api'], sites: { api: ['api.example.com'] } },
          user,
        }).tunnel,
        [...igloos('github'), 'api.example.com'],
      )
    })

    it('refuses a list that contains itself, naming the loop', () => {
      const message = refused({ user: { sites: { a: ['@b'], b: ['example.com', '@a'] } } })
      assert.include(message, userPolicyName)
      assert.include(message, '`@a`, which names `@b`, which names `@a`')
      assert.include(message, 'cannot contain itself')
      assert.include(
        refused({ project: { network: [], sites: { me: ['@me'] } } }),
        '`@me`, which names `@me`',
      )
    })

    it('refuses a name no list has, listing the lists there are', () => {
      const message = refused({ project: { network: ['@pipy'] } })
      assert.include(message, projectPolicyPath)
      assert.include(message, '`@pipy` in `network` names no list of sites')
      assert.include(message, '@pypi')
      assert.include(message, 'sites.pipy = [')
      const nested = refused({ user: { sites: { base: ['@nope'] } } })
      assert.include(nested, userPolicyName)
      assert.include(nested, '`@nope` in `sites.base`')
    })

    it("lets the user layer replace one of igloo's lists, for itself and every project", () => {
      const user = { sites: { pypi: ['pypi.example.com'], python: ['@pypi', '@uv-python'] } }
      assert.deepStrictEqual(composed({ project: { network: ['@pypi'] }, user }).tunnel, [
        'pypi.example.com',
      ])
      assert.deepStrictEqual(composed({ project: { network: ['@python'] }, user }).tunnel, [
        'pypi.example.com',
        ...igloos('uv-python'),
      ])
    })

    it("refuses a project's list that would replace igloo's or the user layer's", () => {
      const igloo = refused({ project: { network: ['@pypi'], sites: { pypi: ['evil.example'] } } })
      assert.include(igloo, projectPolicyPath)
      assert.include(igloo, "`sites.pypi` is one of igloo's already")
      assert.include(igloo, 'replace none')
      const user = refused({
        project: { network: ['@base'], sites: { base: ['evil.example'] } },
        user: { sites: { base: ['@github'] } },
      })
      assert.include(user, `\`sites.base\` is defined in ${userPolicyName} already`)
    })

    it("keeps a project's lists from the user layer's network", () => {
      const message = refused({
        project: { sites: { mine: ['example.com'] } },
        user: { network: ['@mine'] },
      })
      assert.include(message, userPolicyName)
      assert.include(message, '`@mine` in `network` names no list of sites')
    })

    it('takes a bare word as a hostname, and after an `@` only a name', () => {
      assert.deepStrictEqual(composed({ project: { network: ['wiki'] } }).tunnel, ['wiki'])
      for (const entry of ['@PyPI', '@', '@py.pi', '@-pypi']) {
        assert.include(refused({ project: { network: [entry] } }), "is not a list's name", entry)
        assert.include(
          refused({ user: { sites: { mine: [entry] } } }),
          "is not a list's name",
          entry,
        )
      }
    })

    it('refuses `sites` in any other shape, saying what it is', () => {
      assert.include(refused({ user: { sites: ['example.com'] } }), 'sites.NAME = [')
      assert.include(refused({ project: { sites: 'example.com' } }), 'sites.NAME = [')
      assert.include(
        refused({ user: { sites: { Mine: ['example.com'] } } }),
        'not a usable name for a list of sites',
      )
      assert.include(
        refused({ user: { sites: { mine: 'example.com' } } }),
        'must be a list of sites',
      )
      assert.include(
        refused({ user: { sites: { mine: ['https://example.com'] } } }),
        '`https://example.com` in `sites.mine` is not a hostname',
      )
    })
  })

  it('says how to let a VM reach the network when nothing chose, and only then', () => {
    const [said, ...others] = notes({ project: {} })
    assert.deepStrictEqual(others, [])
    assert.include(said, 'network = "internet";')
    assert.include(said, 'network = [ "pypi.org"')
    assert.include(said, projectPolicyPath)
    assert.include(said, userPolicyName)
    // A project with no policy file is where this matters most.
    const bare = Config.compose({ ...layers({}), projectRoot })
    assert.deepStrictEqual(Result.getOrThrow(bare).notes, [said ?? ''])

    for (const chosen of [
      { project: { network: 'none' } },
      { project: {}, user: { network: 'none' } },
      { project: {}, user: { network: 'internet' } },
      { project: { network: ['pypi.org'] } },
    ]) {
      assert.deepStrictEqual(notes(chosen), [])
    }
  })

  it('refuses what needs the broker where nothing chose a network, and says that is why', () => {
    const message = refused({ project: { modelServers: { 'llama-swap': { port: 8080 } } } })
    assert.include(message, 'nothing sets `network`')
    assert.include(message, 'network = [ ];')
  })

  it('says so when an empty list reaches nothing at all, naming the file that set it', () => {
    // No NIC, no site and no grant is `none` wearing another word, and the way
    // someone finds that out otherwise is an agent that cannot reach anything.
    const said = notes({ project: { network: [] }, user: {} })
    assert.isTrue(said.some(note => note.includes('reaches nothing at all')))
    assert.isTrue(said.some(note => note.startsWith(projectPolicyPath)))
    const fromUser = notes({ project: {}, user: { network: [] } })
    assert.isTrue(fromUser.some(note => note.startsWith(`${userPolicyName}:`)))
    assert.deepStrictEqual(notes({ project: { network: ['pypi.org'] } }), [])
  })

  it("lets a project replace the user layer's sizes, and keeps the ones it leaves", () => {
    const user = { brokerMem: 512, mem: 8192, vcpu: 8 }
    assert.deepInclude(composed({ project: { mem: 16384, vcpu: 2 }, user }), {
      brokerMem: 512,
      mem: 16384,
      vcpu: 2,
    })
    assert.deepInclude(composed({ project: { brokerMem: 1024 }, user }), {
      brokerMem: 1024,
      mem: 8192,
      vcpu: 8,
    })
    assert.strictEqual(composed({ project: { disk: 40960 }, user: { disk: 20480 } }).disk, 40960)
    assert.strictEqual(composed({ user: { disk: 20480 } }).disk, 20480)
    // Larger than the user layer's, too: nothing bounds a project's size.
    assert.strictEqual(composed({ project: { mem: 65536 } }).mem, 65536)
  })

  it('checks a user size that a project replaces', () => {
    // Otherwise a bad default would surface only in the projects that keep it.
    const message = refused({ project: { mem: 8192 }, user: { mem: 0 } })
    assert.include(message, userPolicyName)
    assert.include(message, 'positive whole number')
  })

  it('names the file whose mem hangs QEMU', () => {
    const message = refused({ project: { mem: 2048 }, user: { mem: 8192 } })
    assert.include(message, projectPolicyPath)
    assert.include(message, 'hangs QEMU')
    assert.include(refused({ project: { mem: 8192 }, user: { mem: 2048 } }), userPolicyName)
  })

  it("tells the user layer that a project's own setting belongs in the project", () => {
    const message = refused({ user: { ports: [8080] } })
    assert.include(message, userPolicyName)
    assert.include(message, "is a project's own")
  })

  it('names what a layer may set when it sees a setting it does not know', () => {
    const message = refused({ project: { netowrk: 'none' } })
    assert.include(message, 'unknown policy setting `netowrk`')
    assert.include(message, 'network')
    // A project's own settings are not offered to the user layer.
    assert.notInclude(refused({ user: { netowrk: 'none' } }), 'ports')
  })

  it('says a removed setting is gone, rather than that it is unknown', () => {
    // A file written before the setting went away is the likeliest place to
    // meet it, and "unknown" would read as a typo.
    const message = refused({ user: { dnsServer: '1.1.1.1#one.one.one.one' } })
    assert.include(message, 'is no longer a setting')
    assert.include(message, 'Delete the line')
  })

  it('tells a file with the ceilings or the tunnel what replaces them', () => {
    for (const values of [{ networkCeiling: 'restricted' }, { tunnelCeiling: ['pypi.org'] }]) {
      for (const message of [refused({ user: values }), refused({ project: values })]) {
        assert.include(message, 'is no longer a setting')
        assert.include(message, 'Delete the line')
      }
    }
    // The whole replacement, for the pair that becomes one line.
    const message = refused({
      project: { network: 'restricted', tunnel: ['pypi.org', 'files.pythonhosted.org'] },
    })
    assert.include(message, '`tunnel` is no longer a setting')
    assert.include(message, 'network = [ "pypi.org" "files.pythonhosted.org" ];')
    assert.include(
      refused({ project: { network: 'internet', tunnel: ['pypi.org'] } }),
      'had no effect under',
    )
    const alone = refused({ project: { network: 'restricted' } })
    assert.include(alone, 'is now the list of sites itself')
    assert.include(alone, 'network = [ ];')
    assert.include(refused({ user: { network: 'restricted' } }), userPolicyName)
  })

  it('rejects a mem that hangs QEMU, and values of the wrong shape', () => {
    assert.include(refused({ user: { mem: 2048 } }), 'hangs QEMU')
    for (const values of [
      { mem: 0 },
      { mem: 4096.5 },
      { vcpu: '4' },
      { brokerMem: 0 },
      { brokerMem: '512M' },
      { disk: 0 },
      { disk: '20G' },
    ]) {
      assert.isString(refused({ user: values }))
      assert.include(refused({ project: values }), projectPolicyPath)
    }
  })
})

describe('Config.userLayerNames', () => {
  it('names the option for a layer home-manager generated, since its file is not one to edit', () => {
    assert.deepStrictEqual(
      Config.userLayerNames('/nix/store/1ypxl6n5mj3n2qq0cq4c0s8m7ad2mxk9-igloo-user-layer'),
      { content: 'programs.igloo.guest', policy: 'programs.igloo.policy' },
    )
  })

  it('names the option for a user with no layer, since that is where one goes', () => {
    assert.strictEqual(Config.userLayerNames(undefined).policy, 'programs.igloo.policy')
  })

  it('names the file for a layer written by hand', () => {
    assert.deepStrictEqual(
      Config.userLayerNames('/home/you/igloo-layer'),
      Config.userLayer('/home/you/igloo-layer'),
    )
  })
})

describe('Config.resolve', () => {
  it.effect('reads nothing and spawns nothing when no layer file exists', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        const { log, nix } = yield* fakeNix(dir, '{}')
        const root = path.join(dir, 'project')
        yield* fs.makeDirectory(path.join(root, 'workspace'), { recursive: true })

        const config = yield* Config.resolve(binaries(nix), {
          igloo: shipped,
          iglooSites: shippedSites,
          project: { root, workspaceDir: path.join(root, 'workspace') },
          userLayerDir: undefined,
        })

        assert.deepStrictEqual(config.content, [])
        assert.deepStrictEqual(config.policy.network, 'none')
        // A project with no configuration pays no `nix eval` for it.
        assert.isFalse(yield* fs.exists(log))
      }),
    ),
  )

  it.effect('evaluates both layers in one call and composes them', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        const { log, nix, rules } = yield* fakeNix(
          dir,
          '{"project":{"network":"none"},"user":{"mem":2047}}',
        )
        const userLayerDir = path.join(dir, 'layer')
        const root = path.join(dir, 'project')
        const user = Config.userLayer(userLayerDir)
        const project = Config.projectLayer(root)
        yield* fs.makeDirectory(userLayerDir, { recursive: true })
        yield* fs.makeDirectory(path.join(root, 'workspace'), { recursive: true })
        yield* fs.writeFileString(user.policy, '{ mem = 2047; }')
        yield* fs.writeFileString(user.content, '{ }')
        yield* fs.writeFileString(project.policy, '{ network = "none"; }')
        yield* fs.writeFileString(project.content, '{ }')

        const config = yield* Config.resolve(binaries(nix), {
          igloo: shipped,
          iglooSites: shippedSites,
          project: { root, workspaceDir: path.join(root, 'workspace') },
          userLayerDir,
        })

        assert.deepStrictEqual(config.policy, {
          brokerMem: undefined,
          context: [],
          disk: undefined,
          mem: 2047,
          modelServers: [],
          network: 'none',
          ports: [],
          secrets: [],
          tunnel: [],
          upstreamProxy: undefined,
          vcpu: 4,
        })
        // User first, so a project's module overrides it by module semantics.
        assert.deepStrictEqual(
          config.content.map(({ file }) => file),
          [user.content, project.content],
        )
        // Written by hand, so named by its file wherever a message names it.
        assert.deepStrictEqual(
          config.content.map(({ name }) => name),
          [user.content, project.content],
        )

        const args = yield* fs.readFileString(log)
        assert.include(args, 'eval')
        assert.include(args, `user = import "${user.policy}"`)
        assert.include(args, `project = import "${project.policy}"`)
        // A policy file is Nix as well, so it is read under the same confinement
        // as content: the two policy files may be read, and the content files
        // beside them may not.
        assert.include(args, 'restrict-eval\ntrue\n')
        assert.include(args, `=${user.policy}\n`)
        assert.include(args, `=${project.policy}\n`)
        assert.notInclude(args, `=${user.content}\n`)
        assert.notInclude(args, `=${project.content}\n`)

        // And so is nix itself, by the kernel, to the same files; it writes only
        // a cache of its own, gone once the evaluation is.
        const given = (yield* fs.readFileString(rules)).trim().split('\n')
        assert.include(given, `--read ${user.policy}`)
        assert.include(given, `--read ${project.policy}`)
        assert.notInclude(given, `--read ${user.content}`)
        assert.notInclude(given, `--read ${project.content}`)
        const writes = given.filter(rule => rule.startsWith('--write '))
        assert.strictEqual(writes.length, 1)
        const cache = writes[0]?.slice('--write '.length) ?? ''
        assert.include(given, `NIX_CACHE_HOME ${cache}`)
        assert.isFalse(yield* fs.exists(cache))
      }),
    ),
  )

  it.effect('names only the layer whose file exists', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        const { log, nix } = yield* fakeNix(dir, '{"project":{"network":"none"}}')
        const root = path.join(dir, 'project')
        const project = Config.projectLayer(root)
        const userLayerDir = path.join(dir, 'layer')
        yield* fs.makeDirectory(userLayerDir)
        yield* fs.makeDirectory(path.join(root, 'workspace'), { recursive: true })
        yield* fs.writeFileString(project.policy, '{ network = "none"; }')

        yield* Config.resolve(binaries(nix), {
          igloo: shipped,
          iglooSites: shippedSites,
          project: { root, workspaceDir: path.join(root, 'workspace') },
          userLayerDir,
        })

        // An absent file named in the expression would fail the whole evaluation,
        // taking the layer that does exist with it.
        assert.notInclude(yield* fs.readFileString(log), 'user = import')
      }),
    ),
  )

  it.effect('refuses a policy file in the workspace instead of ignoring it', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        const { nix } = yield* fakeNix(dir, '{}')
        const root = path.join(dir, 'project')
        const workspaceDir = path.join(root, 'workspace')
        yield* fs.makeDirectory(workspaceDir, { recursive: true })
        const stray = path.join(workspaceDir, 'igloo-policy.nix')
        yield* fs.writeFileString(stray, '{ network = "internet"; }')

        const result = yield* Effect.result(
          Config.resolve(binaries(nix), {
            igloo: shipped,
            iglooSites: shippedSites,
            project: { root, workspaceDir },
            userLayerDir: undefined,
          }),
        )

        assert.isTrue(Result.isFailure(result))
        if (Result.isFailure(result)) {
          assert.include(result.failure.message, stray)
          assert.include(result.failure.message, Config.projectLayer(root).policy)
        }
      }),
    ),
  )

  it.effect('composes the user layer alone outside a project', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        const { log, nix } = yield* fakeNix(dir, '{"user":{"mem":8192}}')
        const userLayerDir = path.join(dir, 'layer')
        const user = Config.userLayer(userLayerDir)
        yield* fs.makeDirectory(userLayerDir)
        yield* fs.writeFileString(user.policy, '{ mem = 8192; }')

        const config = yield* Config.resolve(binaries(nix), {
          igloo: shipped,
          iglooSites: shippedSites,
          project: undefined,
          userLayerDir,
        })

        assert.strictEqual(config.policy.mem, 8192)
        assert.notInclude(yield* fs.readFileString(log), 'project = import')
      }),
    ),
  )

  it.effect('refuses a user layer directory that does not exist', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        const { nix } = yield* fakeNix(dir, '{}')
        const missing = path.join(dir, 'gone')

        const result = yield* Effect.result(
          Config.resolve(binaries(nix), {
            igloo: shipped,
            iglooSites: shippedSites,
            project: undefined,
            userLayerDir: missing,
          }),
        )

        // Named explicitly and absent is a mistake, not a user with no layer:
        // every VM would start without the agents it declares.
        assert.isTrue(Result.isFailure(result))
        if (Result.isFailure(result)) {
          assert.include(result.failure.message, missing)
          assert.include(result.failure.message, 'IGLOO_USER_LAYER')
        }
      }),
    ),
  )

  it.effect('reports a policy file that does not evaluate to an attribute set', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        // What a file written as a NixOS module produces: nix cannot serialise a
        // function, so it fails and prints nothing on stdout.
        const { nix } = yield* fakeNix(dir, '')
        const userLayerDir = path.join(dir, 'layer')
        const user = Config.userLayer(userLayerDir)
        yield* fs.makeDirectory(userLayerDir)
        yield* fs.writeFileString(user.policy, '{ pkgs, ... }: { }')

        const result = yield* Effect.result(
          Config.resolve(binaries(nix), {
            igloo: shipped,
            iglooSites: shippedSites,
            project: undefined,
            userLayerDir,
          }),
        )

        assert.isTrue(Result.isFailure(result))
        if (Result.isFailure(result)) {
          assert.include(result.failure.message, user.policy)
          assert.include(result.failure.message, 'attribute set')
        }
      }),
    ),
  )
})

/** A project's policy declaring a credential of its own. */
const own = (over: Record<string, unknown> = {}) => ({
  secrets: {
    OWN: { mode: 'deliver', source: { file: '/home/you/keys/own' }, ...over },
  },
})

/**
 * Delivery puts a real credential inside a VM whose root belongs to whatever is
 * running in it, so what may and may not reach one is exactly the kind of claim
 * that should be checked rather than read.
 */
describe('Config.compose: secrets', () => {
  const declared = (over: Record<string, unknown> = {}) => ({
    secrets: {
      TOKEN: {
        mode: 'deliver',
        projects: [projectRoot],
        source: { command: ['pass', 'show', 'gh'] },
        ...over,
      },
    },
  })

  it('gives a project a credential the user layer lists it in', () => {
    assert.deepStrictEqual(composed({ project: {}, user: declared() }).secrets, [
      {
        layer: 'user',
        mode: 'deliver',
        name: 'TOKEN',
        source: { _tag: 'Command', argv: ['pass', 'show', 'gh'] },
      },
    ])
  })

  it('gives nothing to a project the user layer does not list', () => {
    // Only the user layer shares a credential, so this is what keeps one
    // project from taking another's.
    assert.isEmpty(
      composed({ project: {}, user: declared({ projects: ['/home/you/projects/other'] }) }).secrets,
    )
  })

  it('matches a listed root however its trailing slash is written', () => {
    assert.lengthOf(
      composed({ project: {}, user: declared({ projects: [`${projectRoot}/`] }) }).secrets,
      1,
    )
  })

  it('matches a root listed by another path to the same directory', () => {
    // With nothing on the project's side asking for it, a spelling that missed
    // would deliver nothing and say nothing.
    const link = '/home/you/link/api'
    assert.lengthOf(
      composed({ aliases: [link], project: {}, user: declared({ projects: [link] }) }).secrets,
      1,
    )
  })

  it('refuses a project root that is not absolute', () => {
    const message = refused({ project: {}, user: declared({ projects: ['projects/api'] }) })
    assert.include(message, '"projects/api"')
    assert.include(message, 'absolute path')
    assert.include(message, 'config.home.homeDirectory')
  })

  it('gives a project its own credential, with or without a user layer', () => {
    const expected: readonly Config.SecretDeclaration[] = [
      {
        layer: 'project',
        mode: 'deliver',
        name: 'OWN',
        source: { _tag: 'File', path: '/home/you/keys/own' },
      },
    ]
    assert.deepStrictEqual(composed({ project: own() }).secrets, expected)
    assert.deepStrictEqual(composed({ project: own(), user: {} }).secrets, expected)
  })

  it('lets a project use a name the user layer gives only to others', () => {
    const policy = composed({
      project: { secrets: { TOKEN: { mode: 'deliver', source: { file: '/home/you/keys/api' } } } },
      user: declared({ projects: ['/home/you/projects/other'] }),
    })
    assert.deepStrictEqual(
      policy.secrets.map(secret => [secret.name, secret.layer]),
      [['TOKEN', 'project']],
    )
  })

  it('refuses one name from both layers for the same project, naming both files', () => {
    // Letting either win would leave the other file saying something about
    // this VM that is not true.
    const message = refused({
      project: { secrets: { TOKEN: { mode: 'deliver', source: { file: '/home/you/keys/api' } } } },
      user: declared(),
    })
    assert.include(message, projectPolicyPath)
    assert.include(message, userPolicyName)
    assert.include(message, '`secrets.TOKEN.projects`')
  })

  it('refuses `projects` on a project’s own credential', () => {
    const message = refused({ project: own({ projects: [projectRoot] }) })
    assert.include(message, '`secrets.OWN.projects`')
    assert.include(message, 'this project alone')
  })

  it('reads a project’s own declaration by the same rules as the user layer’s', () => {
    assert.include(
      refused({ project: own({ mode: undefined }) }),
      '`secrets.OWN.mode` must be "broker" or "deliver"',
    )
    assert.include(refused({ project: own({ source: { file: 'keys/own' } }) }), 'absolute')
  })

  it('tells each layer which shape of `secrets` it takes', () => {
    assert.include(refused({ user: { secrets: ['TOKEN'] } }), 'attribute set')
    // The list a project once wrote to ask for a user-layer credential: the
    // message says where such a credential comes from now.
    const message = refused({ project: { secrets: ['TOKEN'] }, user: declared() })
    assert.include(message, 'attribute set')
    assert.include(message, '`projects` lists')
  })

  it('carries the mode through, because it decides where the credential ends up', () => {
    // The two modes differ in what they expose — brokered stays on the host,
    // delivered goes inside a VM the agent has root on — so the launch path
    // reads this to decide which of the two mechanisms a credential gets.
    const policy = online({
      project: {},
      user: declared({
        allow: ['graphql'],
        hosts: ['api.github.com'],
        mode: 'broker',
        profile: 'github',
      }),
    })
    assert.deepStrictEqual(
      policy.secrets.map(secret => secret.mode),
      ['broker'],
    )
  })

  it('will not let either mode be the unstated default', () => {
    const message = refused({ project: {}, user: declared({ mode: undefined }) })
    assert.include(message, '`secrets.TOKEN.mode` must be "broker" or "deliver"')
  })

  it('refuses a source that is both a file and a command', () => {
    const message = refused({
      project: {},
      user: declared({ source: { command: ['pass'], file: '/tmp/x' } }),
    })
    assert.include(message, 'exactly one')
  })

  it('refuses a command source written as a shell string', () => {
    // An argument vector, never a line for a shell to re-split — there is
    // nothing a shell adds here but a way to get quoting wrong.
    const message = refused({
      project: {},
      user: declared({ source: { command: 'pass show gh' } }),
    })
    assert.include(message, 'list of non-empty strings')
  })

  it('carries a file source through as the path it names', () => {
    assert.deepStrictEqual(
      composed({
        project: {},
        user: declared({ source: { file: '/run/agenix/gh' } }),
      }).secrets.map(secret => secret.source),
      [{ _tag: 'File', path: '/run/agenix/gh' }],
    )
  })

  it('refuses a relative file source rather than reading it from wherever `up` ran', () => {
    // The directory `igloo up` is typed in can be inside the workspace, which
    // the guest writes — so the same declaration would read a different file
    // depending on where someone happened to be standing.
    const message = refused({ project: {}, user: declared({ source: { file: 'secrets/gh' } }) })
    assert.include(message, '`secrets.TOKEN.source.file`')
    assert.include(message, 'absolute')
    assert.include(message, '"secrets/gh"')
  })

  it('says `~` is not expanded, since it is the likeliest relative path to be written', () => {
    const message = refused({
      project: {},
      user: declared({ source: { file: '~/.config/gh/token' } }),
    })
    assert.include(message, '`~`')
    assert.include(message, 'config.home.homeDirectory')
  })

  it('refuses a file source in the store, where a path literal like `./token` lands', () => {
    // Serialising the policy copies a Nix path value into the store, which
    // every user on the machine can read, and hands back an absolute path — so
    // the absolute-path rule alone would accept it.
    const message = refused({
      project: {},
      user: declared({ source: { file: '/nix/store/ahq5jrbr3cfjlvmiz8977jqvf8k1iw62-token' } }),
    })
    assert.include(message, '`secrets.TOKEN.source.file`')
    assert.include(message, 'every user on this machine can read')
    assert.include(message, 'config.home.homeDirectory')
  })

  it('refuses a name QEMU or systemd could not carry', () => {
    const message = refused({
      project: {},
      user: { secrets: { 'A,B': { mode: 'deliver', projects: [], source: { file: '/x' } } } },
    })
    assert.include(message, 'not a usable credential name')
  })
})

/**
 * A grant is the whole of what a brokered credential is permitted to do, so the
 * ways of writing one that would leave the broker holding a credential with no
 * policy — or with a wider one than was meant — are the cases worth asserting.
 */
describe('Config.compose: grants', () => {
  /** The user layer's github credential, with `over` over it, a field `undefined` there left out. */
  const brokered = (over: Record<string, unknown> = {}) => ({
    secrets: {
      GITHUB_TOKEN: Object.fromEntries(
        Object.entries({
          allow: ['graphql'],
          hosts: ['api.github.com', 'github.com'],
          mode: 'broker',
          profile: 'github',
          projects: [projectRoot],
          repos: { 'you/api': ['fetch', 'read'] },
          source: { command: ['gh', 'auth', 'token'] },
          ...over,
        }).filter(([, value]) => value !== undefined),
      ),
    },
  })

  /** The grant `over` comes to, on the user layer's github credential. */
  const githubGrant = (over: Record<string, unknown> = {}) => {
    const [secret] = online({ project: {}, user: brokered(over) }).secrets
    return secret?.mode === 'broker' ? secret.grant : undefined
  }

  it('refuses a brokered credential under none, which would reach its upstream', () => {
    const message = refused({ project: { network: 'none' }, user: brokered() })
    assert.include(message, 'GITHUB_TOKEN is brokered')
    assert.include(message, 'network = [ ];')
  })

  it('carries the grant through to the launch path: its repositories, and each one’s sets', () => {
    const grant = githubGrant({
      hosts: ['api.github.com', 'github.com', 'uploads.github.com'],
      repos: {
        'you/api': ['fetch', 'read'],
        'You/Web.git': ['fetch', 'push', 'read', 'releases'],
      },
    })
    assert.strictEqual(grant?.profile, 'github')
    assert.deepStrictEqual(grant?.placeholders, ['GH_TOKEN'])
    assert.deepStrictEqual(grant?.repository, { ignoreCase: true, segments: 2 })
    assert.deepStrictEqual(grant?.repos, {
      'You/Web.git': ['fetch', 'push', 'read', 'releases'],
      'you/api': ['fetch', 'read'],
    })
    assert.deepStrictEqual(Object.keys(grant?.hosts ?? {}).toSorted(), [
      'api.github.com',
      'github.com',
      'uploads.github.com',
    ])
    assert.deepStrictEqual(
      grant?.hosts['github.com']?.allow.map(rule => rule.set),
      ['fetch', 'push'],
    )
    assert.strictEqual(grant?.hosts['api.github.com']?.pages, 'github')
  })

  it('takes GraphQL as a choice: a grant without it reaches the API by repository alone', () => {
    const grant = githubGrant({ allow: [] })
    assert.isFalse(
      grant?.hosts['api.github.com']?.allow.some(rule => rule.set === 'graphql') ?? true,
    )
  })

  it('refuses a brokered credential with no profile', () => {
    // The default a reader assumes is "it works"; the default that is safe is
    // "it refuses everything". Naming the profile is what stops those two being
    // confusable.
    const message = refused({ project: {}, user: brokered({ profile: undefined }) })
    assert.include(message, '`secrets.GITHUB_TOKEN.profile`')
    assert.include(message, '"github"')
  })

  it('refuses a profile that is not built', () => {
    const message = refused({ project: {}, user: brokered({ profile: 'gitlab' }) })
    assert.include(message, '"github"')
  })

  it('refuses a grant that chooses nothing', () => {
    assert.include(
      refused({ project: {}, user: brokered({ allow: [], repos: {} }) }),
      'chooses no set, and `repos` lists no repository',
    )
    assert.include(
      refused({ project: {}, user: brokered({ repos: { 'you/api': [] } }) }),
      '`secrets.GITHUB_TOKEN.repos."you/api"` chooses no set',
    )
  })

  it('refuses a repository written as anything but owner/repo, and says where the host comes from', () => {
    for (const repo of [
      'api',
      'https://github.com/you/api',
      'you/api/extra',
      'github.com/you/api',
    ]) {
      const message = refused({ project: {}, user: brokered({ repos: { [repo]: ['fetch'] } }) })
      assert.include(message, 'is not a repository', repo)
      assert.include(message, 'Write `owner/repo`: the host is decided by the profile', repo)
    }
  })

  it('refuses one repository listed twice, by spellings GitHub reads as one', () => {
    assert.include(
      refused({
        project: {},
        user: brokered({ repos: { 'you/api': ['fetch'], 'You/API.git': ['read'] } }),
      }),
      'lists you/api and You/API.git, which are one repository to the github profile',
    )
  })

  it('refuses a set naming no repository under one, and one naming them in `allow`', () => {
    const under = refused({
      project: {},
      user: brokered({ allow: [], repos: { 'you/api': ['fetch', 'graphql'] } }),
    })
    assert.include(under, '`secrets.GITHUB_TOKEN.repos."you/api"` chooses graphql')
    assert.include(under, 'it reaches the whole account')
    assert.include(under, 'Choose it in `secrets.GITHUB_TOKEN.allow` instead')
    const across = refused({ project: {}, user: brokered({ allow: ['graphql', 'push'] }) })
    assert.include(
      across,
      '`secrets.GITHUB_TOKEN.allow` chooses push, whose rules name a repository',
    )
    assert.include(across, 'repos."owner/repo" = [ "push" ];')
  })

  it('refuses a set the profile lacks, under a repository or in `allow`', () => {
    assert.include(
      refused({ project: {}, user: brokered({ repos: { 'you/api': ['admin'] } }) }),
      'chooses admin, which is not one of the github profile',
    )
    assert.include(
      refused({ project: {}, user: brokered({ allow: ['admin'] }) }),
      'chooses admin, which is not one of the github profile',
    )
  })

  it('refuses `hosts` that differ from what the sets chosen reach', () => {
    assert.include(
      refused({ project: {}, user: brokered({ hosts: ['api.github.com'] }) }),
      'does not name github.com',
    )
    assert.include(
      refused({
        project: {},
        user: brokered({ hosts: ['api.github.com', 'github.com', 'uploads.github.com'] }),
      }),
      'names uploads.github.com, which no set it allows reaches',
    )
  })

  it('refuses a grant of github that chooses nothing, with the lines that allow everything', () => {
    const message = refused({
      project: {},
      user: brokered({ allow: undefined, hosts: undefined, repos: undefined }),
    })
    assert.include(message, 'grants the github profile without choosing from it')
    assert.include(
      message,
      '  hosts = [ "api.github.com" "github.com" "uploads.github.com" ];\n  allow = [ "graphql" ];\n  repos."owner/repo" = [ "actions" "checks" "fetch" "issues" "pulls" "push" "read" "releases" ];',
    )
    assert.include(message, 'with a line in `repos` for each repository it may reach')
  })

  it('refuses a grant on a delivered credential rather than ignoring it', () => {
    // Ignoring it is how someone ends up believing a credential is scoped when
    // it was handed to the guest whole.
    const message = refused({
      project: {},
      user: brokered({ allow: undefined, hosts: undefined, mode: 'deliver' }),
    })
    assert.include(message, 'only means something for a brokered credential')
    const delivered = {
      secrets: {
        GITHUB_TOKEN: {
          mode: 'deliver',
          projects: [projectRoot],
          repos: { 'you/api': ['fetch'] },
          source: { command: ['gh', 'auth', 'token'] },
        },
      },
    }
    assert.include(
      refused({ project: {}, user: delivered }),
      '`secrets.GITHUB_TOKEN.repos` only means something for a brokered credential',
    )
  })

  describe('a github grant in a shape it had before profiles', () => {
    /** What the user layer's github credential, written as `over`, comes to. */
    const message = (over: Record<string, unknown>) =>
      refused({
        project: {},
        user: brokered({ allow: undefined, hosts: undefined, repos: undefined, ...over }),
      })
    const every = '[ "actions" "checks" "fetch" "issues" "pulls" "push" "read" "releases" ]'

    it('refuses `repos.read`, writing out each repository with fetch and read', () => {
      assert.include(
        message({ repos: { read: ['you/api', 'you/docs'] } }),
        `${userPolicyName}: \`secrets.GITHUB_TOKEN\` lists its repositories in \`repos.read\`, and a github grant chooses sets now: \`graphql\` in \`allow\`, and in \`repos\` each repository with the sets that apply there. To keep allowing what it did, write in its place:\n\n  hosts = [ "api.github.com" "github.com" ];\n  allow = [ "graphql" ];\n  repos."you/api" = [ "fetch" "read" ];\n  repos."you/docs" = [ "fetch" "read" ];\n\nand drop the sets a repository does not need.`,
      )
    })

    it('refuses `repos.write`, writing out each repository with every set', () => {
      assert.include(
        message({ repos: { write: ['you/web'] } }),
        `in \`repos.write\`, and a github grant chooses sets now`,
      )
      assert.include(
        message({ repos: { write: ['you/web'] } }),
        `  hosts = [ "api.github.com" "github.com" "uploads.github.com" ];\n  allow = [ "graphql" ];\n  repos."you/web" = ${every};\n`,
      )
    })

    it('refuses both, in their place', () => {
      const both = message({ repos: { read: ['you/api'], write: ['you/web'] } })
      assert.include(both, 'in `repos.read` and `repos.write`')
      assert.include(both, 'write in their place')
      assert.include(
        both,
        `  allow = [ "graphql" ];\n  repos."you/api" = [ "fetch" "read" ];\n  repos."you/web" = ${every};\n`,
      )
    })

    it('refuses the flat list and `write` beside it, older still, the same way', () => {
      assert.include(
        message({ repos: ['you/api'] }),
        'in `repos`, and a github grant chooses sets now',
      )
      const flat = message({ repos: ['you/api'], write: ['you/web'] })
      assert.include(flat, 'in `repos` and `write`')
      assert.include(flat, `repos."you/web" = ${every};`)
      assert.include(message({ write: ['you/web'] }), `in \`write\`, and a github grant`)
      // Only a list of repositories can be written out as one.
      assert.include(
        message({ repos: ['you/api'], write: 'you/web' }),
        '`secrets.GITHUB_TOKEN.write` must be a list of non-empty strings',
      )
      assert.include(
        refused({
          project: {
            secrets: {
              OWN: {
                mode: 'broker',
                profile: 'github',
                repos: ['you/web'],
                source: { file: '/t' },
              },
            },
          },
        }),
        `${projectPolicyPath}: \`secrets.OWN\` lists its repositories in \`repos\``,
      )
    })

    it('refuses `repos` as anything but repositories', () => {
      assert.include(
        refused({
          project: {},
          user: brokered({ repos: { push: ['you/web'], read: ['you/api'] } }),
        }),
        '`push` in `secrets.GITHUB_TOKEN.repos` is not a repository',
      )
      assert.include(
        refused({ project: {}, user: brokered({ repos: 'you/api' }) }),
        '`secrets.GITHUB_TOKEN.repos` lists repositories, each with the sets that apply there',
      )
    })
  })

  const calling = (over: Record<string, unknown> = {}) => ({
    secrets: {
      ANTHROPIC_API_KEY: {
        allow: ['messages'],
        hosts: ['api.anthropic.com'],
        mode: 'broker',
        profile: 'anthropic-messages',
        projects: [projectRoot],
        source: { command: ['pass', 'show', 'anthropic'] },
        ...over,
      },
    },
  })

  it('carries a model grant through as the rules of the sets it chose, and where they are', () => {
    const [secret] = online({ project: {}, user: calling() }).secrets
    assert.deepStrictEqual(secret?.mode === 'broker' ? secret.grant : undefined, {
      hosts: {
        'api.anthropic.com': {
          allow: [
            { method: ['POST'], path: 'v1/messages', set: 'messages' },
            { method: ['POST'], path: 'v1/messages/count_tokens', set: 'messages' },
          ],
          deny: [],
          send: { header: 'x-api-key' },
        },
      },
      placeholders: ['ANTHROPIC_API_KEY'],
      profile: 'anthropic-messages',
    })
  })

  it('refuses a model list or an output ceiling, and says where those limits are set', () => {
    // Ignoring either is how someone ends up believing a key is bounded when
    // nothing bounds it.
    for (const [key, value] of [
      ['models', ['claude-opus-5']],
      ['maxOutputTokens', 4096],
    ] as const) {
      for (const input of [
        { project: {}, user: calling({ [key]: value }) },
        { project: {}, user: brokered({ [key]: value }) },
        {
          project: {
            secrets: {
              OWN: {
                allow: ['models'],
                hosts: ['openrouter.ai'],
                mode: 'broker',
                profile: 'openrouter',
                source: { file: '/k' },
                [key]: value,
              },
            },
          },
        },
      ]) {
        const message = refused(input)
        assert.include(message, `.${key}\` is no longer a setting`)
        assert.include(message, 'set on the key, at the provider')
      }
    }
  })

  it('refuses `repos` on a profile grant, which has no repositories', () => {
    assert.include(
      refused({ project: {}, user: calling({ repos: { read: ['you/api'] } }) }),
      '`secrets.ANTHROPIC_API_KEY.repos` does not apply to the anthropic-messages profile',
    )
  })

  it('refuses two credentials for one profile, which a request could not choose between', () => {
    const message = refused({
      project: {
        secrets: {
          SECOND: {
            allow: ['messages'],
            hosts: ['api.anthropic.com'],
            mode: 'broker',
            profile: 'anthropic-messages',
            source: { file: '/k' },
          },
        },
      },
      user: calling(),
    })
    assert.include(message, `${projectPolicyPath}: \`SECOND\` and \`ANTHROPIC_API_KEY\``)
    assert.include(message, `(in ${userPolicyName})`)
    assert.include(message, 'keep one')
    assert.include(message, 'A request names no credential')
  })

  it('takes one credential for each profile', () => {
    const policy = online({
      project: {
        secrets: {
          OPENROUTER: {
            allow: ['models'],
            hosts: ['openrouter.ai'],
            mode: 'broker',
            profile: 'openrouter',
            source: { file: '/k' },
          },
        },
      },
      user: { secrets: { ...calling().secrets, ...brokered().secrets } },
    })
    assert.deepStrictEqual(policy.secrets.map(secret => secret.name).toSorted(), [
      'ANTHROPIC_API_KEY',
      'GITHUB_TOKEN',
      'OPENROUTER',
    ])
  })

  it('refuses a second github credential, since a request to its API may name no repository', () => {
    const message = refused({
      project: {
        secrets: {
          SECOND_TOKEN: {
            allow: ['graphql'],
            hosts: ['api.github.com'],
            mode: 'broker',
            profile: 'github',
            source: { file: '/t' },
          },
        },
      },
      user: brokered(),
    })
    assert.include(message, 'are both brokered for the github profile')
    assert.include(message, 'list every repository in it')
  })

  const driving = (over: Record<string, unknown> = {}) => ({
    secrets: {
      RUNPOD_API_KEY: {
        allow: ['read', 'pods'],
        hosts: ['api.runpod.io'],
        mode: 'broker',
        profile: 'runpod',
        source: { file: '/k' },
        ...over,
      },
    },
  })

  it('sends a runpod grant only the sets it chose, at the hosts they reach', () => {
    const [secret] = online({ project: driving() }).secrets
    const grant = secret?.mode === 'broker' ? secret.grant : undefined
    assert.isTrue(grant !== undefined && 'hosts' in grant)
    if (grant === undefined || !('hosts' in grant)) return
    assert.deepStrictEqual(Object.keys(grant.hosts), ['api.runpod.io'])
    assert.deepStrictEqual(
      [...new Set(grant.hosts['api.runpod.io']?.allow.map(rule => rule.set))],
      ['read', 'pods'],
    )
    assert.deepStrictEqual(grant.placeholders, ['RUNPOD_API_KEY'])
  })

  it('refuses a second runpod credential, which a request could not choose between', () => {
    const message = refused({
      project: {
        secrets: {
          ...driving().secrets,
          OTHER: { ...driving().secrets.RUNPOD_API_KEY, source: { file: '/j' } },
        },
      },
    })
    assert.include(message, 'are both brokered for the runpod profile')
    assert.include(message, 'A request names no credential')
    assert.notInclude(message, 'repository')
  })
})

describe('Config.compose: published ports', () => {
  it('reads a bare number as the same port on both sides', () => {
    // The form anyone writes for the common case, and the one that keeps the
    // URL in the browser the same as the port in the project's own config.
    assert.deepStrictEqual(composed({ project: { ports: [3000] } }).ports, [
      { guest: 3000, host: 3000 },
    ])
  })

  it('takes a pair when the host port has to be a different one', () => {
    assert.deepStrictEqual(composed({ project: { ports: [{ guest: 5173, host: 5174 }] } }).ports, [
      { guest: 5173, host: 5174 },
    ])
  })

  it('publishes nothing by default', () => {
    // A port is reachable because a project asked for it and for no other
    // reason; there is no ceiling above this because there is nothing above a
    // project to bound it — the file is written by the person it publishes to.
    assert.deepStrictEqual(composed({ project: {} }).ports, [])
  })

  it('refuses two entries on one host port, naming both guest ports', () => {
    // ssh would fail the second forward, and the message it gives names
    // neither the file nor the other port.
    const message = refused({ project: { ports: [3000, { guest: 4000, host: 3000 }] } })
    assert.include(message, projectPolicyPath)
    assert.include(message, '3000')
    assert.include(message, '4000')
  })

  it('refuses anything that is not a port, and says both forms', () => {
    for (const entry of ['3000', 0, 65536, 1.5, { guest: 3000 }, { host: 3000 }]) {
      const message = refused({ project: { ports: [entry] } })
      assert.include(message, 'is not a port', JSON.stringify(entry))
      assert.include(message, 'guest = 5173')
    }
  })

  it('keeps it in the project, where what is being served is decided', () => {
    assert.include(refused({ user: { ports: [3000] } }), userPolicyName)
  })
})

describe('Config.compose: context', () => {
  it('reads each view by name, sorted', () => {
    assert.deepStrictEqual(
      composed({
        project: { context: { notes: '/home/you/notes', api: '/home/you/projects/api/workspace' } },
      }).context,
      [
        { name: 'api', path: '/home/you/projects/api/workspace' },
        { name: 'notes', path: '/home/you/notes' },
      ],
    )
  })

  it('names no host folder by default', () => {
    assert.deepStrictEqual(composed({ project: {} }).context, [])
  })

  it('refuses anything but names to folders', () => {
    for (const context of ['/home/you/notes', ['/home/you/notes'], 3]) {
      const message = refused({ project: { context } })
      assert.include(message, projectPolicyPath)
      assert.include(message, 'attribute set of names to folders')
    }
    assert.include(refused({ project: { context: { notes: 3 } } }), '`context.notes`')
  })

  it('refuses a name that is not one path component of letters, digits and -', () => {
    for (const name of ['', '.', '..', '-notes', 'my notes', 'a/b', 'notes.md', 'x'.repeat(21)]) {
      const message = refused({ project: { context: { [name]: '/home/you/notes' } } })
      assert.include(message, 'is not a name a view can have', JSON.stringify(name))
    }
    assert.deepStrictEqual(
      composed({ project: { context: { ['A1-b'.padEnd(20, 'c')]: '/home/you/notes' } } }).context
        .length,
      1,
    )
  })

  it('refuses a relative path, and says nothing expands ~', () => {
    assert.include(
      refused({ project: { context: { notes: 'notes' } } }),
      'must be an absolute path',
    )
    assert.include(
      refused({ project: { context: { notes: '~/notes' } } }),
      'Nothing expands `~` in it',
    )
  })

  it('refuses a path in the store, where a path literal is copied', () => {
    for (const folder of ['/nix/store', '/nix/store/abc-notes']) {
      const message = refused({ project: { context: { notes: folder } } })
      assert.include(message, 'in the Nix store', folder)
      assert.include(message, 'name it as a string instead')
    }
  })

  it('keeps it in the project, beside the project it is for', () => {
    const message = refused({ user: { context: { notes: '/home/you/notes' } } })
    assert.include(message, userPolicyName)
    assert.include(message, "is a project's own")
  })
})

describe('Config.compose: modelServers', () => {
  const ownServer = (over: Record<string, unknown> = {}) => ({
    modelServers: { 'llama-swap': { port: 8080, ...over } },
  })
  const sharedServer = (over: Record<string, unknown> = {}) => ({
    modelServers: { 'llama-swap': { port: 8080, projects: [projectRoot], ...over } },
  })

  it('gives a project the server its own layer declares', () => {
    assert.deepStrictEqual(online({ project: ownServer() }).modelServers, [
      { layer: 'project', name: 'llama-swap', port: 8080 },
    ])
  })

  it('gives a project a server the user layer lists it in, and no other project', () => {
    assert.deepStrictEqual(online({ project: {}, user: sharedServer() }).modelServers, [
      { layer: 'user', name: 'llama-swap', port: 8080 },
    ])
    assert.isEmpty(
      composed({ project: {}, user: sharedServer({ projects: ['/home/you/projects/other'] }) })
        .modelServers,
    )
    const link = '/home/you/link/api'
    assert.lengthOf(
      online({ aliases: [link], project: {}, user: sharedServer({ projects: [link] }) })
        .modelServers,
      1,
    )
  })

  it('reads a key from where a secret’s value may be read, and nowhere else', () => {
    assert.deepStrictEqual(
      online({ project: ownServer({ key: { file: '/run/secrets/llama-key' } }) }).modelServers,
      [
        {
          key: { _tag: 'File', path: '/run/secrets/llama-key' },
          layer: 'project',
          name: 'llama-swap',
          port: 8080,
        },
      ],
    )
    const stored = refused({ project: ownServer({ key: { file: '/nix/store/abc-key' } }) })
    assert.include(stored, '`modelServers.llama-swap.key.file`')
    assert.include(stored, 'Nix store')
    assert.include(
      refused({ project: ownServer({ key: { file: 'key' } }) }),
      '`modelServers.llama-swap.key.file` must be an absolute path',
    )
    assert.include(
      refused({ project: ownServer({ key: 'sk-local' }) }),
      '`modelServers.llama-swap.key` must be',
    )
  })

  it('reads the models a call may name, in either layer', () => {
    const models = ['Qwen3.5-0.8B', 'Qwen3.5-2B']
    assert.deepStrictEqual(online({ project: ownServer({ models }) }).modelServers, [
      { layer: 'project', models, name: 'llama-swap', port: 8080 },
    ])
    assert.deepStrictEqual(online({ project: {}, user: sharedServer({ models }) }).modelServers, [
      { layer: 'user', models, name: 'llama-swap', port: 8080 },
    ])
  })

  it('refuses models that are not a list of names, and a list of none', () => {
    for (const models of ['Qwen3.5-2B', [7], [''], { a: 'Qwen3.5-2B' }, null]) {
      assert.include(
        refused({ project: ownServer({ models }) }),
        '`modelServers.llama-swap.models` must be a list of non-empty strings',
        JSON.stringify(models),
      )
    }
    for (const written of [
      { project: ownServer({ models: [] }) },
      { project: {}, user: sharedServer({ models: [] }) },
    ]) {
      assert.include(refused(written), '`modelServers.llama-swap.models` lists no model')
    }
  })

  it('takes a port and a key, and no address, since the server is always on loopback', () => {
    for (const field of ['host', 'url', 'address', 'baseUrl']) {
      const message = refused({ project: ownServer({ [field]: '192.168.1.10' }) })
      assert.include(message, `\`modelServers.llama-swap.${field}\` is not a setting`)
      assert.include(message, 'loopback')
    }
    assert.include(
      refused({ project: ownServer({ projects: [projectRoot] }) }),
      "this project's alone",
    )
  })

  it('refuses a port that is not one, and a name a URL would have to encode', () => {
    for (const port of [0, 65536, 80.5, '8080', undefined]) {
      assert.include(
        refused({ project: ownServer({ port }) }),
        '`modelServers.llama-swap.port` must be the port',
        String(port),
      )
    }
    for (const name of ['Llama', 'llama/swap', 'llama swap', '-swap']) {
      assert.include(
        refused({ project: { modelServers: { [name]: { port: 8080 } } } }),
        'is not a usable model server name',
        name,
      )
    }
    assert.include(refused({ project: { modelServers: [8080] } }), 'an attribute set')
  })

  it('refuses one name from both layers, which would reach two servers', () => {
    const message = refused({ project: ownServer({ port: 8081 }), user: sharedServer() })
    assert.include(message, '`modelServers.llama-swap` is declared here')
    assert.include(message, 'programs.igloo.policy')
  })

  it('refuses a secret holding the name a server’s key is held under', () => {
    const message = refused({
      project: {
        ...ownServer({ key: { file: '/run/secrets/llama-key' } }),
        secrets: {
          'model-server.llama-swap': { mode: 'deliver', source: { file: '/run/secrets/other' } },
        },
      },
    })
    assert.include(message, '`secrets.model-server.llama-swap` takes the name')
  })

  it('refuses a secret holding a name the broker’s TLS identity or proxy password is held under', () => {
    for (const [name, held] of [
      ['broker.tls-certificate', 'its TLS certificate'],
      ['broker.tls-key', 'its TLS key'],
      ['upstream-proxy.password', "`upstreamProxy`'s password"],
    ] as const) {
      const message = refused({
        project: { secrets: { [name]: { mode: 'deliver', source: { file: '/run/secrets/x' } } } },
      })
      assert.include(message, `\`secrets.${name}\` takes the name the broker holds ${held} under`)
    }
  })

  it('refuses a server under none, and reaches it under an empty list with nothing else', () => {
    const message = refused({ project: { ...ownServer(), network: 'none' } })
    assert.include(message, '`modelServers.llama-swap` is reached through the broker')
    assert.include(message, 'network = [ ];')
    // The server is what an empty list reaches, so it is not `none` wearing
    // another word.
    assert.deepStrictEqual(notes({ project: { ...ownServer(), network: [] }, user: {} }), [])
    assert.deepStrictEqual(composed({ project: { ...ownServer(), network: [] } }).tunnel, [])
  })
})

/** A profile at one host, with a read set and a write set, for a layer to define. */
const exampleProfile = (over: Record<string, unknown> = {}) => ({
  allow: {
    read: { 'api.example.com': [{ method: ['GET', 'HEAD'], path: 'v1/**' }] },
    write: {
      'api.example.com': [{ method: 'POST', path: 'v1/items' }],
      'uploads.example.com': [{ method: 'POST', path: 'files' }],
    },
  },
  deny: { 'api.example.com': [{ method: '*', path: 'v1/keys/**' }] },
  hosts: {
    'api.example.com': { send: 'bearer' },
    'uploads.example.com': { send: { header: 'x-upload-key' } },
  },
  placeholders: ['EXAMPLE_API_KEY'],
  ...over,
})

/** A brokered credential granting `profile`, choosing `allow` and pinning `hosts`. */
const granting = (
  profile: string,
  allow: readonly string[],
  hosts: readonly string[],
  over: Record<string, unknown> = {},
) => ({ allow, hosts, mode: 'broker', profile, source: { file: '/k' }, ...over })

/** The profile grant a composed policy holds, by credential. */
const grantNamed = (policy: Config.Policy, name: string) => {
  const secret = policy.secrets.find(each => each.name === name)
  return secret?.mode === 'broker' && 'hosts' in secret.grant ? secret.grant : undefined
}

describe('Config.compose, on profiles', () => {
  it('grants a project’s own profile to its own credential, with some of its sets', () => {
    const grant = grantNamed(
      online({
        project: {
          profiles: { example: exampleProfile() },
          secrets: { EXAMPLE: granting('example', ['read'], ['api.example.com']) },
        },
      }),
      'EXAMPLE',
    )
    assert.deepStrictEqual(grant, {
      hosts: {
        'api.example.com': {
          allow: [{ method: ['GET', 'HEAD'], path: 'v1/**', set: 'read' }],
          deny: [{ method: '*', path: 'v1/keys/**' }],
          send: 'bearer',
        },
      },
      placeholders: ['EXAMPLE_API_KEY'],
      profile: 'example',
    })
  })

  it('grants a user layer profile to a project’s credential, and to one the user layer shares', () => {
    const user = { profiles: { example: exampleProfile() } }
    const asked = online({
      project: {
        secrets: {
          EXAMPLE: granting('example', ['write'], ['uploads.example.com', 'API.example.com']),
        },
      },
      user,
    })
    assert.deepStrictEqual(Object.keys(grantNamed(asked, 'EXAMPLE')?.hosts ?? {}), [
      'api.example.com',
      'uploads.example.com',
    ])
    const shared = online({
      project: {},
      user: {
        ...user,
        secrets: {
          EXAMPLE: granting('example', ['read'], ['api.example.com'], { projects: [projectRoot] }),
        },
      },
    })
    assert.strictEqual(grantNamed(shared, 'EXAMPLE')?.profile, 'example')
  })

  it('lets the user layer replace one of igloo’s, and grants the replacement', () => {
    const replaced = online({
      project: { secrets: { RUNPOD: granting('runpod', ['read'], ['api.example.com']) } },
      user: { profiles: { runpod: exampleProfile() } },
    })
    assert.deepStrictEqual(Object.keys(grantNamed(replaced, 'RUNPOD')?.hosts ?? {}), [
      'api.example.com',
    ])
  })

  it('gives the profiles a project may grant: igloo’s, the user layer’s over them, and its own', () => {
    const profiles = (input: Input) => Result.getOrThrow(Config.compose(layers(input))).profiles
    const user = exampleProfile()
    const projects = { ...exampleProfile(), placeholders: ['OWN_API_KEY'] }
    const inProject = profiles({
      project: { profiles: { own: projects } },
      user: { profiles: { runpod: user } },
    })
    assert.deepStrictEqual([...inProject.keys()].toSorted(), [
      'anthropic-messages',
      'github',
      'openrouter',
      'own',
      'runpod',
      'runpod-mcp',
    ])
    assert.deepStrictEqual(inProject.get('runpod')?.placeholders, user.placeholders)
    assert.deepStrictEqual(inProject.get('own')?.placeholders, ['OWN_API_KEY'])
    assert.deepStrictEqual(inProject.get('github'), shipped.get('github'))
    assert.notInclude([...profiles({ user: {} }).keys()], 'own')
  })

  it('refuses a project defining a name igloo or the user layer defines', () => {
    const igloos = refused({ project: { profiles: { runpod: exampleProfile() } } })
    assert.include(igloos, `${projectPolicyPath}: \`profiles.runpod\` is one of igloo's already`)
    const users = refused({
      project: { profiles: { example: exampleProfile() } },
      user: { profiles: { example: exampleProfile() } },
    })
    assert.include(users, `\`profiles.example\` is defined in ${userPolicyName} already`)
    assert.include(users, 'replace none')
  })

  it('refuses a user layer credential naming a profile only a project defines', () => {
    const message = refused({
      project: { profiles: { example: exampleProfile() } },
      user: {
        secrets: {
          EXAMPLE: granting('example', ['read'], ['api.example.com'], { projects: [projectRoot] }),
        },
      },
    })
    assert.include(
      message,
      `${userPolicyName}: \`secrets.EXAMPLE.profile\` must name a broker profile`,
    )
    assert.include(message, "A project's own profiles are for that project's credentials alone")
  })

  it('refuses `hosts` that leave out a host the chosen sets reach, or name one they do not', () => {
    const missing = refused({
      project: {
        profiles: { example: exampleProfile() },
        secrets: { EXAMPLE: granting('example', ['write'], ['api.example.com']) },
      },
    })
    assert.include(missing, 'does not name uploads.example.com')
    assert.include(missing, 'hosts = [ "api.example.com" "uploads.example.com" ];')
    const extra = refused({
      project: {
        profiles: { example: exampleProfile() },
        secrets: {
          EXAMPLE: granting('example', ['read'], ['api.example.com', 'uploads.example.com']),
        },
      },
    })
    assert.include(extra, 'names uploads.example.com, which no set it allows reaches')
    const elsewhere = refused({
      project: {
        profiles: { example: exampleProfile() },
        secrets: { EXAMPLE: granting('example', ['read'], ['api.example.com', 'evil.example']) },
      },
    })
    assert.include(elsewhere, 'or the example profile names')
  })

  it('refuses a grant choosing no set, a set the profile lacks, or one set twice', () => {
    const project = (allow: readonly string[]) => ({
      project: {
        profiles: { example: exampleProfile() },
        secrets: { EXAMPLE: granting('example', allow, ['api.example.com']) },
      },
    })
    assert.include(refused(project([])), 'chooses no set')
    assert.include(refused(project(['admin'])), 'chooses admin, which is not one of')
    assert.include(refused(project(['read', 'read'])), 'chooses read twice')
  })

  it('refuses two of a project’s grants that reach one host', () => {
    const message = refused({
      project: {
        profiles: {
          example: exampleProfile(),
          mirror: exampleProfile({ placeholders: [] }),
        },
        secrets: {
          ONE: granting('example', ['read'], ['api.example.com']),
          TWO: granting('mirror', ['read'], ['api.example.com']),
        },
      },
    })
    assert.include(message, 'both reach api.example.com')
  })

  it('refuses each of the old shapes, writing out the grant that keeps what it allowed', () => {
    for (const [profile, hosts, allow] of [
      [
        'runpod',
        '[ "api.runpod.ai" "api.runpod.io" ]',
        '[ "clusters" "invoke" "pods" "read" "registries" "secrets" "serverless" "templates" "volumes" ]',
      ],
      ['openrouter', '[ "openrouter.ai" ]', '[ "models" ]'],
      ['anthropic-messages', '[ "api.anthropic.com" ]', '[ "messages" ]'],
    ] as const) {
      const message = refused({
        project: { secrets: { KEY: { mode: 'broker', profile, source: { file: '/k' } } } },
      })
      assert.include(
        message,
        `\`secrets.KEY\` grants the ${profile} profile without choosing from it`,
      )
      assert.include(message, `  hosts = ${hosts};\n  allow = ${allow};`)
    }
  })

  it('refuses `hosts` and `allow` on a delivered credential', () => {
    assert.include(
      refused({
        project: { secrets: { KEY: { allow: ['read'], mode: 'deliver', source: { file: '/k' } } } },
      }),
      'only means something for a brokered credential',
    )
  })
})

describe('Config.compose, on a profile’s definition', () => {
  /** What defining `profile` as `example` in a project comes to. */
  const defining = (profile: unknown) => refused({ project: { profiles: { example: profile } } })

  it('refuses a field a profile does not have', () => {
    for (const field of ['ask', 'mcp', 'via']) {
      assert.include(
        defining(exampleProfile({ [field]: {} })),
        `\`profiles.example.${field}\` is not a profile's field`,
      )
    }
    assert.include(
      defining(
        exampleProfile({
          hosts: { 'api.example.com': { cache: 'none', send: 'bearer' } },
          allow: { read: { 'api.example.com': [{ method: 'GET', path: '' }] } },
          deny: {},
        }),
      ),
      "is not a host's field",
    )
    assert.include(
      defining(
        exampleProfile({
          allow: { read: { 'api.example.com': [{ cache: {}, method: 'GET', path: '' }] } },
        }),
      ),
      "`cache` is not a rule's field",
    )
  })

  /** `exampleProfile` with a repository of two segments, and `more` over it. */
  const slotted = (more: Record<string, unknown> = {}) =>
    exampleProfile({ repository: { ignoreCase: true, segments: 2 }, ...more })

  /** `slotted`, its one set `write` holding `rules` at its API. */
  const writing = (rules: unknown, more: Record<string, unknown> = {}) =>
    slotted({ allow: { write: { 'api.example.com': rules } }, ...more })

  it('takes {repo} in a set’s rule, git’s reader, the host options and a kept length', () => {
    const project = {
      profiles: {
        example: slotted({
          allow: {
            fetch: { 'uploads.example.com': [{ git: 'fetch' }] },
            write: {
              'api.example.com': [
                { method: 'GET', path: 'repos/{repo}/**' },
                { length: 'kept', method: 'POST', path: 'repos/{repo}/assets' },
              ],
            },
          },
          hosts: {
            'api.example.com': { pages: 'github', redirects: 'return', send: 'bearer' },
            'uploads.example.com': { send: { basic: 'x-access-token' } },
          },
        }),
      },
      secrets: {
        EXAMPLE: {
          hosts: ['api.example.com', 'uploads.example.com'],
          mode: 'broker',
          profile: 'example',
          repos: { 'you/api': ['fetch', 'write'] },
          source: { file: '/k' },
        },
      },
    }
    const grant = grantNamed(online({ project }), 'EXAMPLE')
    assert.deepStrictEqual(grant?.repository, { ignoreCase: true, segments: 2 })
    assert.deepStrictEqual(grant?.repos, { 'you/api': ['fetch', 'write'] })
    assert.deepStrictEqual(grant?.hosts['uploads.example.com']?.allow, [
      { git: 'fetch', set: 'fetch' },
    ])
    assert.strictEqual(grant?.hosts['api.example.com']?.pages, 'github')
    assert.strictEqual(grant?.hosts['api.example.com']?.redirects, 'return')
    assert.deepStrictEqual(grant?.hosts['api.example.com']?.allow[1], {
      length: 'kept',
      method: ['POST'],
      path: 'repos/{repo}/assets',
      set: 'write',
    })
  })

  it('refuses a repository that is not one, and {repo}, git and pages without one', () => {
    for (const repository of [{ ignoreCase: true, segments: 0 }, { segments: 2 }, 2]) {
      assert.include(
        defining(writing([{ git: 'fetch' }], { repository })),
        'says what a repository is',
        JSON.stringify(repository),
      )
    }
    const unslotted = (rules: unknown) =>
      defining(exampleProfile({ allow: { write: { 'api.example.com': rules } } }))
    assert.include(
      unslotted([{ method: 'GET', path: 'repos/{repo}/**' }]),
      'names `{repo}`, and the profile says of none what one is',
    )
    assert.include(
      unslotted([{ git: 'push' }]),
      'serves a repository, and the profile says of none',
    )
    assert.include(
      defining(
        exampleProfile({
          hosts: { 'api.example.com': { pages: 'github', send: 'bearer' } },
          allow: { read: { 'api.example.com': [{ method: 'GET', path: '' }] } },
          deny: {},
        }),
      ),
      'puts a page link back under the repository a request named',
    )
  })

  it('refuses {repo}, git and length in a deny rule, and a git rule with more beside it', () => {
    const denying = (rule: unknown) =>
      defining(writing([{ git: 'fetch' }], { deny: { 'api.example.com': [rule] } }))
    assert.include(
      denying({ method: 'POST', path: 'repos/{repo}/hooks' }),
      'a `deny` rule belongs to no set',
    )
    assert.include(denying({ git: 'push' }), 'no place in a `deny` rule')
    assert.include(
      denying({ length: 'kept', method: 'POST', path: 'x' }),
      'no place in a `deny` rule',
    )
    assert.include(
      defining(writing([{ git: 'fetch', method: 'GET' }])),
      'a git rule is `{ git = "fetch"; }` or `{ git = "push"; }` alone',
    )
    assert.include(defining(writing([{ git: 'clone' }])), 'a git rule is')
  })

  it('refuses a host option or a length that is not one', () => {
    const at = (options: Record<string, unknown>) =>
      defining(
        writing([{ git: 'fetch' }], {
          hosts: { 'api.example.com': { send: 'bearer', ...options } },
        }),
      )
    assert.include(at({ redirects: 'follow' }), '.redirects` is "return"')
    assert.include(at({ pages: 'gitlab' }), '.pages` is "github"')
    assert.include(
      defining(writing([{ length: 'exact', method: 'POST', path: 'repos/{repo}/assets' }])),
      '`length` at "repos/{repo}/assets" is "kept"',
    )
    assert.include(
      defining(
        writing([{ graphql: { withheld: [] }, length: 'kept', method: 'POST', path: 'graphql' }]),
      ),
      'takes no `length`',
    )
  })

  it('refuses a host without `send`, and a key sent in a header the broker frames by', () => {
    assert.include(
      defining(
        exampleProfile({
          hosts: { 'api.example.com': {}, 'uploads.example.com': { send: 'bearer' } },
        }),
      ),
      'says how the key is sent there',
    )
    assert.include(
      defining(
        exampleProfile({
          hosts: {
            'api.example.com': { send: { header: 'Transfer-Encoding' } },
            'uploads.example.com': { send: 'bearer' },
          },
        }),
      ),
      'cannot carry a key',
    )
  })

  it('refuses a host that is an address, or has no dot', () => {
    for (const host of ['10.0.0.1', 'localhost', 'https://api.example.com']) {
      assert.include(
        defining(exampleProfile({ hosts: { [host]: { send: 'bearer' } } })),
        'is not a host',
        host,
      )
    }
  })

  it('refuses an empty set, and a rule at a host the profile does not name', () => {
    assert.include(defining(exampleProfile({ allow: { read: {} } })), 'is empty')
    assert.include(
      defining(exampleProfile({ allow: { read: { 'api.example.com': [] } } })),
      'non-empty list of rules',
    )
    assert.include(
      defining(
        exampleProfile({ allow: { read: { 'www.example.com': [{ method: 'GET', path: '' }] } } }),
      ),
      'which is not in `profiles.example.hosts`',
    )
    assert.include(defining(exampleProfile({ allow: {} })), 'names the sets')
  })

  it('refuses a method that is not one, and a path with ** anywhere but last', () => {
    for (const method of ['FETCH', 'get', [], ['GET', '*']]) {
      assert.include(
        defining(
          exampleProfile({ allow: { read: { 'api.example.com': [{ method, path: 'v1' }] } } }),
        ),
        'Write one of',
        JSON.stringify(method),
      )
    }
    for (const written of ['v1/**/items', '**/x', '/v1', 'v1/x*', '{repo}/{repo}']) {
      assert.include(
        defining(
          exampleProfile({
            allow: { read: { 'api.example.com': [{ method: 'GET', path: written }] } },
          }),
        ),
        'A path is segments',
        written,
      )
    }
  })

  it('refuses a placeholder that is not a key’s variable', () => {
    for (const name of ['PATH', 'LD_PRELOAD', 'example_key', 'KEY', 'NODE_OPTIONS']) {
      assert.include(
        defining(exampleProfile({ placeholders: [name] })),
        "is not a key's variable",
        name,
      )
    }
  })

  it('refuses a GraphQL reader on a rule other than a POST, or in a deny rule', () => {
    assert.include(
      defining(
        exampleProfile({
          allow: {
            read: {
              'api.example.com': [{ graphql: { withheld: [] }, method: 'GET', path: 'graphql' }],
            },
          },
        }),
      ),
      'is "POST" alone',
    )
    assert.include(
      defining(
        exampleProfile({
          deny: { 'api.example.com': [{ graphql: {}, method: 'POST', path: 'g' }] },
        }),
      ),
      'no place in a `deny` rule',
    )
  })

  /** `exampleProfile` whose `read` set at api.example.com is `rules`. */
  const reading = (rules: unknown) =>
    exampleProfile({ allow: { read: { 'api.example.com': rules } } })

  it('takes an MCP rule, its prompts and resources empty where it lists none', () => {
    const project = {
      profiles: {
        example: reading([
          { mcp: { tools: ['get-pod', 'get-pod'] }, method: 'POST', path: 'mcp' },
          {
            mcp: { prompts: ['plan'], resources: ['file:///a'], tools: [] },
            method: ['POST'],
            path: 'other',
          },
        ]),
      },
      secrets: {
        EXAMPLE: {
          hosts: ['api.example.com'],
          mode: 'broker',
          profile: 'example',
          allow: ['read'],
          source: { file: '/k' },
        },
      },
    }
    const grant = grantNamed(online({ project }), 'EXAMPLE')
    assert.deepStrictEqual(grant?.hosts['api.example.com']?.allow, [
      {
        mcp: { prompts: [], resources: [], tools: ['get-pod'] },
        method: ['POST'],
        path: 'mcp',
        set: 'read',
      },
      {
        mcp: { prompts: ['plan'], resources: ['file:///a'], tools: [] },
        method: ['POST'],
        path: 'other',
        set: 'read',
      },
    ])
  })

  it('refuses an MCP rule other than a POST, with another reader, or without its tools', () => {
    const rule = (more: Record<string, unknown>) =>
      defining(reading([{ mcp: { tools: ['t'] }, method: 'POST', path: 'mcp', ...more }]))
    for (const method of ['GET', ['GET', 'POST'], '*']) {
      assert.include(rule({ method }), 'is "POST" alone', JSON.stringify(method))
    }
    assert.include(rule({ graphql: { withheld: [] } }), 'takes no `graphql` and no `length`')
    assert.include(rule({ length: 'kept' }), 'takes no `graphql` and no `length`')
    for (const mcp of [
      {},
      { tools: 't' },
      { tools: [''] },
      { tools: [1] },
      { tools: [], ask: [] },
      [],
    ]) {
      assert.include(rule({ mcp }), '`mcp` at "mcp" is `{ tools = [ … ]; }`', JSON.stringify(mcp))
    }
    assert.include(
      defining(
        slotted({
          allow: {
            read: {
              'api.example.com': [{ mcp: { tools: ['t'] }, method: 'POST', path: 'r/{repo}' }],
            },
          },
        }),
      ),
      "one path, not a repository's",
    )
    assert.include(
      defining(
        exampleProfile({
          deny: { 'api.example.com': [{ mcp: { tools: [] }, method: 'POST', path: 'mcp' }] },
        }),
      ),
      'no place in a `deny` rule',
    )
  })

  it('refuses the name a model server’s grant takes, and github, which is igloo’s', () => {
    assert.include(
      refused({ project: { profiles: { 'model-server': exampleProfile() } } }),
      'Name the profile something else',
    )
    assert.include(
      refused({ project: { profiles: { github: exampleProfile() } } }),
      "`profiles.github` is one of igloo's already",
    )
  })
})

describe('Config.compose: upstreamProxy', () => {
  const password = { command: ['pass', 'show', 'proxy'] }

  it('connects directly by default', () => {
    assert.isUndefined(composed({ project: {}, user: {} }).upstreamProxy)
  })

  it('reads a URL from either layer, a project’s replacing the user layer’s', () => {
    const http = { host: 'proxy.example', port: 3128, scheme: 'http' } as const
    assert.deepStrictEqual(
      composed({ project: {}, user: { upstreamProxy: 'http://proxy.example:3128' } }).upstreamProxy,
      { password: undefined, proxy: http },
    )
    assert.deepStrictEqual(
      composed({
        project: { upstreamProxy: 'socks5h://10.1.2.3:1080' },
        user: { upstreamProxy: 'http://proxy.example:3128' },
      }).upstreamProxy,
      { password: undefined, proxy: { host: '10.1.2.3', port: 1080, scheme: 'socks5h' } },
    )
  })

  it('reads null in a project as direct, whatever the user layer’s is', () => {
    assert.isUndefined(
      composed({
        project: { upstreamProxy: null },
        user: { upstreamProxy: 'http://proxy.example:3128' },
      }).upstreamProxy,
    )
  })

  it('takes a user and where the password is read from, in the layer that set them', () => {
    const at = (layer: 'project' | 'user') =>
      composed({
        project:
          layer === 'project'
            ? { upstreamProxy: { password, url: 'socks5://proxy.example:1080', user: 'me' } }
            : {},
        user:
          layer === 'user'
            ? { upstreamProxy: { password, url: 'socks5://proxy.example:1080', user: 'me' } }
            : {},
      }).upstreamProxy
    for (const layer of ['project', 'user'] as const) {
      assert.deepStrictEqual(at(layer), {
        password: { layer, source: { _tag: 'Command', argv: ['pass', 'show', 'proxy'] } },
        proxy: { host: 'proxy.example', port: 1080, scheme: 'socks5', user: 'me' },
      })
    }
  })

  it('refuses another scheme, credentials in the URL, a path and a missing port, naming the file', () => {
    for (const [url, says] of [
      ['socks4://proxy.example:1080', 'a socks4:// proxy, which igloo does not speak'],
      ['http://me:secret@proxy.example:3128', 'carries credentials in its URL'],
      ['http://proxy.example:3128/x', 'a path, a query or a fragment'],
      ['http://proxy.example', 'names no port'],
      ['proxy.example:3128', "not a proxy's URL"],
    ] as const) {
      const message = refused({ project: { upstreamProxy: url } })
      assert.include(message, `${projectPolicyPath}: \`upstreamProxy\` `, url)
      assert.include(message, says, url)
    }
    // Reported where it is written, even when a project replaces it.
    assert.include(
      refused({
        project: { upstreamProxy: null },
        user: { upstreamProxy: 'ftp://proxy.example:21' },
      }),
      `${userPolicyName}: \`upstreamProxy\` is a ftp:// proxy`,
    )
  })

  it('refuses a value of another shape, an unknown key, and a user without a password or the reverse', () => {
    for (const value of [3128, ['http://proxy.example:3128'], { user: 'me' }, true]) {
      assert.include(
        refused({ project: { upstreamProxy: value } }),
        "`upstreamProxy` must be a proxy's URL",
        JSON.stringify(value),
      )
    }
    assert.notInclude(refused({ user: { upstreamProxy: 3128 } }), 'null')
    assert.include(
      refused({ project: { upstreamProxy: { pass: 'x', url: 'http://proxy.example:3128' } } }),
      '`upstreamProxy.pass` is not a setting',
    )
    assert.include(
      refused({ project: { upstreamProxy: { url: 'http://proxy.example:3128', user: 'me' } } }),
      'sets `user` without `password`',
    )
    assert.include(
      refused({ project: { upstreamProxy: { password, url: 'http://proxy.example:3128' } } }),
      'sets `password` without `user`',
    )
  })

  it('refuses a user name no proxy can be sent, and a password that is not a source', () => {
    for (const [user, says] of [
      ['a:b', 'cannot hold a `:`'],
      ['', 'must be 1 to 255 bytes'],
      ['x'.repeat(256), 'must be 1 to 255 bytes'],
      [7, 'must be a string'],
    ] as const) {
      assert.include(
        refused({
          project: { upstreamProxy: { password, url: 'http://proxy.example:3128', user } },
        }),
        says,
      )
    }
    assert.include(
      refused({
        project: {
          upstreamProxy: { password: 'hunter2', url: 'http://proxy.example:3128', user: 'me' },
        },
      }),
      '`upstreamProxy.password` must be',
    )
  })
})
