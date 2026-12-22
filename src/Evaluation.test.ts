import { BunServices } from '@effect/platform-bun'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/unstable/process'
import * as path from 'node:path'

import * as Evaluation from './Evaluation.ts'

const provided = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Scope.Scope
  >,
) => effect.pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('Evaluation.args', () => {
  it('confines the evaluation to what it is given', () => {
    const args = Evaluation.args({
      paths: ['/nix/store', '/home/you/projects/api/igloo.nix'],
      flakes: [],
      uris: ['github:NixOS/nixpkgs', 'github:microvm-nix/microvm.nix'],
    })
    const option = (name: string) => args[args.indexOf(name) + 1]

    // Impure, because pure evaluation ignores `-I` and could not be told which
    // layer files to read; restricted, so that it reads nothing else.
    assert.include(args, '--impure')
    assert.strictEqual(option('restrict-eval'), 'true')
    assert.strictEqual(
      option('allowed-uris'),
      'github:NixOS/nixpkgs github:microvm-nix/microvm.nix',
    )
    assert.strictEqual(option('nix-path'), '')
    assert.strictEqual(option('allow-unsafe-native-code-during-evaluation'), 'false')
    // Import from derivation builds during evaluation, before the check of
    // what the build would run.
    assert.strictEqual(option('allow-import-from-derivation'), 'false')
  })

  it('names every allowed path, so none of them answers a `<name>` lookup', () => {
    const args = Evaluation.args({ paths: ['/nix/store', '/p/igloo.nix'], flakes: [], uris: [] })

    assert.deepStrictEqual(
      args.filter((_, index) => args[index - 1] === '-I'),
      ['igloo-allowed-0=/nix/store', 'igloo-allowed-1=/p/igloo.nix'],
    )
  })

  it('allows no URI at all when given none', () => {
    const args = Evaluation.args({ paths: [], flakes: [], uris: [] })
    assert.strictEqual(args[args.indexOf('allowed-uris') + 1], '')
  })
})

describe('Evaluation.confinement', () => {
  const allowance = {
    paths: ['/nix/store', '/p/igloo.nix', '/p/workspace'],
    flakes: ['/p/.igloo/runner', '/opt/igloo'],
    uris: ['github:NixOS/nixpkgs/def'],
  }
  const rules = Evaluation.confinement(allowance, '/tmp/cache', ['/etc/resolv.conf'])
  const named = (flag: string) => rules.filter((_, index) => rules[index - 1] === flag)

  it('lets nix read the allowance, the flakes, what it reads of itself and what a fetch reads', () => {
    assert.deepStrictEqual(named('--read'), [
      '/nix/store',
      '/p/igloo.nix',
      '/p/workspace',
      '/p/.igloo/runner',
      '/opt/igloo',
      '/proc/self/maps',
      '/proc/stat',
      '/etc/resolv.conf',
    ])
    // Not the directory, which holds nix's environment.
    assert.notInclude(named('--read'), '/proc/self')
  })

  it('lets it write only its cache, and connect only to HTTPS and DNS', () => {
    assert.deepStrictEqual(named('--write'), ['/tmp/cache'])
    assert.deepStrictEqual(named('--connect-tcp'), ['443', '53'])
    assert.deepStrictEqual(named('--bind-tcp'), [])
    assert.strictEqual(rules.at(-1), '--')
  })

  it('puts the proxy’s port in the place of 443, so nothing is fetched around it', () => {
    const ports = (port: number) =>
      Evaluation.confinement(
        { ...allowance, proxy: { host: 'proxy.example', port, scheme: 'http' } },
        '/tmp/cache',
        [],
      ).filter((_, index, all) => all[index - 1] === '--connect-tcp')
    assert.deepStrictEqual(ports(3128), ['3128', '53'])
    assert.deepStrictEqual(ports(443), ['443', '53'])
  })

  it('reads the store whatever the allowance says, and each path once', () => {
    const reads = Evaluation.confinement(
      { paths: ['/p/x.nix', '/p/x.nix'], flakes: [], uris: [] },
      '/c',
      [],
    ).filter((_, index, all) => all[index - 1] === '--read')
    assert.deepStrictEqual(reads, ['/nix/store', '/p/x.nix', '/proc/self/maps', '/proc/stat'])
  })
})

describe('Evaluation.environment', () => {
  const allowance = { paths: [], flakes: [], uris: [] }
  const inherited = [
    'http_proxy',
    'https_proxy',
    'HTTPS_PROXY',
    'all_proxy',
    'ALL_PROXY',
    'no_proxy',
    'NO_PROXY',
  ]

  it('takes no proxy from the developer’s environment', () => {
    const env = Evaluation.environment(allowance, '/c')
    for (const name of inherited) {
      assert.isTrue(Object.hasOwn(env, name), name)
      assert.isUndefined(env[name], name)
    }
    assert.strictEqual(env['NIX_CACHE_HOME'], '/c')
  })

  it('names the policy’s proxy and no other, without its user', () => {
    const proxied = (proxy: Evaluation.Allowance['proxy']) =>
      Object.entries(
        Evaluation.environment({ ...allowance, ...(proxy === undefined ? {} : { proxy }) }, '/c'),
      ).filter(([name, value]) => value !== undefined && name !== 'NIX_CACHE_HOME')

    assert.deepStrictEqual(proxied({ host: 'proxy.example', port: 3128, scheme: 'http' }), [
      ['all_proxy', 'http://proxy.example:3128'],
    ])
    assert.deepStrictEqual(
      proxied({ host: '2001:db8::1', port: 1080, scheme: 'socks5h', user: 'me' }),
      [['all_proxy', 'socks5h://[2001:db8::1]:1080']],
    )
  })
})

describe('Evaluation.command', () => {
  it.effect('runs nix confined both ways, with a cache that lasts as long as the scope', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const allowance = { paths: ['/nix/store', '/p/igloo.nix'], flakes: [], uris: [] }
      const cache = yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* Evaluation.command(
            { landlock: '/l/igloo-landlock', nix: '/n/nix' },
            allowance,
            ['eval', '--expr', '1'],
          )
          assert.strictEqual(command._tag, 'StandardCommand')
          if (command._tag !== 'StandardCommand') return ''
          assert.strictEqual(command.command, '/l/igloo-landlock')
          const end = command.args.indexOf('--')
          const written = command.args[command.args.indexOf('--write') + 1] ?? ''
          // Only the fetch's files the host has: igloo-landlock refuses a
          // path that does not exist.
          const fetching = yield* Effect.filter(Evaluation.FETCHING, file => fs.exists(file))
          assert.deepStrictEqual(
            command.args.slice(0, end + 1),
            Evaluation.confinement(allowance, written, fetching),
          )
          assert.deepStrictEqual(command.args.slice(end + 1), [
            '/n/nix',
            'eval',
            '--expr',
            '1',
            ...Evaluation.args(allowance),
          ])
          // nix's cache is the one place it may write, not the developer's.
          assert.strictEqual(command.options.env?.['NIX_CACHE_HOME'], written)
          assert.isTrue(command.options.extendEnv)
          assert.isTrue(yield* fs.exists(written))
          return written
        }),
      )
      assert.isFalse(yield* fs.exists(cache))
    }).pipe(Effect.provide(BunServices.layer)),
  )
})

describe('Evaluation.command: a proxy', () => {
  it.effect('reaches nix as the policy has it, whatever the developer’s environment says', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const dir = yield* fs.makeTempDirectoryScoped()
        // Stands in for igloo-landlock: prints the ports it was given, then
        // the proxy variables nix would see.
        const landlock = path.join(dir, 'landlock')
        yield* fs.writeFileString(
          landlock,
          `#!/bin/sh
while [ "$1" != -- ]; do [ "$1" = --connect-tcp ] && echo "port $2"; shift; done
env | grep -Ei '^(all|https?|no)_proxy=' | sort
`,
        )
        yield* fs.chmod(landlock, 0o755)
        const run = Effect.fnUntraced(function* (allowance: Evaluation.Allowance) {
          const command = yield* Evaluation.command({ landlock, nix: '/n/nix' }, allowance, [])
          return (yield* spawner.string(command)).trim().split('\n')
        })

        const before = {
          HTTPS_PROXY: process.env['HTTPS_PROXY'],
          no_proxy: process.env['no_proxy'],
        }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const [name, value] of Object.entries(before)) {
              if (value === undefined) delete process.env[name]
              else process.env[name] = value
            }
          }),
        )
        process.env['HTTPS_PROXY'] = 'http://session.example:8080'
        process.env['no_proxy'] = 'github.com'

        const allowance = { paths: [], flakes: [], uris: [] }
        assert.deepStrictEqual(yield* run(allowance), ['port 443', 'port 53'])
        assert.deepStrictEqual(
          yield* run({
            ...allowance,
            proxy: { host: 'proxy.example', port: 3128, scheme: 'http', user: 'me' },
          }),
          ['port 3128', 'port 53', 'all_proxy=http://proxy.example:3128'],
        )
      }),
    ),
  )
})

describe('Evaluation.readable', () => {
  it.effect('always includes the store', () =>
    provided(
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* Evaluation.readable([]), [Evaluation.STORE])
      }),
    ),
  )

  it.effect('allows a symlinked layer by its link and by what it resolves to', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
        const target = path.join(dir, 'elsewhere.nix')
        const link = path.join(dir, 'igloo.nix')
        yield* fs.writeFileString(target, '{ }')
        yield* fs.symlink(target, link)

        const allowed = yield* Evaluation.readable([link])

        // nix checks both, so either one missing refuses the layer.
        assert.include(allowed, link)
        assert.include(allowed, target)
      }),
    ),
  )

  it.effect('keeps a path that does not resolve, and adds nothing for it', () =>
    provided(
      Effect.gen(function* () {
        const allowed = yield* Evaluation.readable(['/nonexistent/igloo.nix'])
        assert.deepStrictEqual(allowed, [Evaluation.STORE, '/nonexistent/igloo.nix'])
      }),
    ),
  )

  it.effect('does not list a path inside the store separately', () =>
    provided(
      Effect.gen(function* () {
        const allowed = yield* Evaluation.readable(['/nix/store/aaa-igloo.nix'])
        assert.deepStrictEqual(allowed, [Evaluation.STORE])
      }),
    ),
  )
})

describe('Evaluation.lockedUris', () => {
  const github = (owner: string, repo: string, rev: string, narHash?: string) => ({
    locked: { lastModified: 1, owner, repo, rev, type: 'github', ...(narHash ? { narHash } : {}) },
  })
  const lock = JSON.stringify({
    nodes: {
      microvm: {
        inputs: { nixpkgs: ['nixpkgs'], spectrum: 'spectrum' },
        ...github(
          'microvm-nix',
          'microvm.nix',
          'abc',
          'sha256-IyOsrL64VjSHJKdzvQQcgNJtrSd4/jDa7vhlFa9libM=',
        ),
      },
      nixpkgs: github(
        'NixOS',
        'nixpkgs',
        'def',
        'sha256-+//7//v/+//7//v/+//7//v/+//7//v/+//7//v/+/8=',
      ),
      root: { inputs: { microvm: 'microvm', nixpkgs: 'nixpkgs' } },
      spectrum: {
        locked: { rev: '123', type: 'git', url: 'https://spectrum-os.org/git/spectrum' },
      },
      again: github(
        'NixOS',
        'nixpkgs',
        'def',
        'sha256-+//7//v/+//7//v/+//7//v/+//7//v/+//7//v/+/8=',
      ),
      unhashed: github('NixOS', 'nix', 'fed'),
    },
    root: 'root',
    version: 7,
  })

  it('allows each GitHub input at its locked revision and hash, once', () => {
    assert.deepStrictEqual(Evaluation.lockedUris(lock), [
      'github:microvm-nix/microvm.nix/abc?narHash=sha256-IyOsrL64VjSHJKdzvQQcgNJtrSd4/jDa7vhlFa9libM%3D',
      'github:NixOS/nixpkgs/def?narHash=sha256-%2B//7//v/%2B//7//v/%2B//7//v/%2B//7//v/%2B//7//v/%2B/8%3D',
    ])
  })

  it('allows nothing for a lock it cannot read', () => {
    assert.deepStrictEqual(Evaluation.lockedUris(''), [])
    assert.deepStrictEqual(Evaluation.lockedUris('{"nodes": 3}'), [])
  })
})

// Each as `nix-store --print-fixed-path --recursive sha256 <narHash> source`
// prints it, and as a flake input's `outPath` evaluates to.
const fetched = {
  'sha256-XK4KceonkwD8LuMAt/vNrz982mXJM5jeHAxMwsUXXAQ=':
    '/nix/store/rhsxvv1380jmchb5p3a43d24mhlmp2ry-source',
  'sha256-IyOsrL64VjSHJKdzvQQcgNJtrSd4/jDa7vhlFa9libM=':
    '/nix/store/bsr0vj173klwv3ascgwv1mgzs38lj1hg-source',
  'sha256-+Ba/kIn5BjvV7PN8bWOo7RoqgTY/Yv2M7qeMf3wS2Ag=':
    '/nix/store/vw2dxq2qc1j1q0ak33i7znl73x65488n-source',
}

describe('Evaluation.sourcePath', () => {
  it('is the store path nix fetches a locked source to', () => {
    for (const [narHash, storePath] of Object.entries(fetched)) {
      assert.strictEqual(Evaluation.sourcePath(narHash), storePath)
    }
  })

  it('names no path for a hash that is not SHA-256', () => {
    assert.isUndefined(Evaluation.sourcePath('sha512-AAAA'))
    assert.isUndefined(Evaluation.sourcePath('sha256-short='))
    assert.isUndefined(Evaluation.sourcePath(''))
  })
})

describe('Evaluation.lockedSources', () => {
  const locked = (narHash: string, type = 'github') => ({ locked: { narHash, type } })
  const [nixpkgs, microvm, spectrum] = Object.keys(fetched)

  it('gives each locked input its source, of any type, by its name in the lock', () => {
    const lock = JSON.stringify({
      nodes: {
        microvm: locked(microvm ?? ''),
        nixpkgs: locked(nixpkgs ?? ''),
        root: { inputs: { microvm: 'microvm', nixpkgs: 'nixpkgs' } },
        spectrum: locked(spectrum ?? '', 'git'),
      },
      root: 'root',
      version: 7,
    })
    assert.deepStrictEqual(Evaluation.lockedSources(lock), [
      { name: 'microvm', path: '/nix/store/bsr0vj173klwv3ascgwv1mgzs38lj1hg-source' },
      { name: 'nixpkgs', path: '/nix/store/rhsxvv1380jmchb5p3a43d24mhlmp2ry-source' },
      { name: 'spectrum', path: '/nix/store/vw2dxq2qc1j1q0ak33i7znl73x65488n-source' },
    ])
  })

  it('leaves out a name that could not be a file name, and a lock it cannot read', () => {
    const lock = JSON.stringify({
      nodes: { '../escape': locked(nixpkgs ?? ''), 'a/b': locked(nixpkgs ?? '') },
    })
    assert.deepStrictEqual(Evaluation.lockedSources(lock), [])
    assert.deepStrictEqual(Evaluation.lockedSources(''), [])
  })
})

describe('Evaluation.forRunner', () => {
  it.effect('allows the layers, the workspace and what igloo is locked to', () =>
    provided(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
        const igloo = path.join(dir, 'igloo')
        const project = path.join(dir, 'project')
        yield* fs.makeDirectory(igloo)
        yield* fs.makeDirectory(path.join(project, 'workspace'), { recursive: true })
        yield* fs.writeFileString(path.join(project, 'igloo.nix'), '{ }')
        yield* fs.writeFileString(
          path.join(igloo, 'flake.lock'),
          '{"nodes":{"nixpkgs":{"locked":{"narHash":"sha256-AAAA=","owner":"NixOS","repo":"nixpkgs","rev":"def","type":"github"}}}}',
        )

        const allowance = yield* Evaluation.forRunner({
          iglooFlakePath: igloo,
          runnerDir: path.join(project, '.igloo', 'runner'),
          contentModules: [path.join(project, 'igloo.nix')],
          workspaceDir: path.join(project, 'workspace'),
          proxy: { host: 'proxy.example', port: 3128, scheme: 'http' },
        })

        assert.deepStrictEqual(allowance, {
          paths: [
            Evaluation.STORE,
            path.join(project, 'igloo.nix'),
            path.join(project, 'workspace'),
          ],
          flakes: [path.join(project, '.igloo', 'runner'), igloo],
          uris: ['github:NixOS/nixpkgs/def?narHash=sha256-AAAA%3D'],
          proxy: { host: 'proxy.example', port: 3128, scheme: 'http' },
        })
        // The rest of the project directory holds the VM's private key.
        assert.notInclude(allowance.paths, project)
        assert.notInclude(allowance.flakes, project)
      }),
    ),
  )
})

describe('Evaluation.FETCHING', () => {
  it('holds what glibc resolves a name from and the TLS roots nix falls back to', () => {
    // Without these the evaluation cannot fetch an input the store lacks:
    // glibc finds no nameserver and the lookup fails.
    for (const file of ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf']) {
      assert.include(Evaluation.FETCHING, file)
    }
    assert.include(Evaluation.FETCHING, '/etc/ssl/certs/ca-certificates.crt')
  })
})
