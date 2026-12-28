import { BunServices } from '@effect/platform-bun'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'

import * as Binaries from './Binaries.ts'
import * as Preflight from './Preflight.ts'

const passed = (name: string): Preflight.Check => ({
  name,
  outcome: { _tag: 'Ok', detail: 'fine' },
})

const broke = (name: string): Preflight.Check => ({
  name,
  outcome: { _tag: 'Failed', detail: 'not fine', remedy: 'do the thing' },
})

describe('Preflight.report', () => {
  it('aligns the detail column on the longest name', () => {
    const lines = Preflight.report([passed('nix'), passed('/dev/vhost-vsock')]).split('\n')
    const at = (line: string): number => line.indexOf('fine')
    assert.strictEqual(at(lines[0] ?? ''), at(lines[1] ?? ''))
  })

  it('puts a failure’s remedy on its own line', () => {
    const lines = Preflight.report([broke('landlock')]).split('\n')
    assert.include(lines[0] ?? '', 'FAIL')
    assert.include(lines[1] ?? '', '→ do the thing')
  })

  it('summarises how many failed', () => {
    assert.include(Preflight.report([passed('a'), passed('b')]), 'All 2 checks passed.')
    assert.include(Preflight.report([passed('a'), broke('b')]), '1 of 2 checks failed.')
  })

  // `Math.max()` of nothing is -Infinity, which `padEnd` would reject.
  it('survives an empty list', () => {
    assert.include(Preflight.report([]), 'All 0 checks passed.')
  })
})

/**
 * Against the real host, with every binary pointed at something that cannot
 * work. The point is not which checks pass here — that varies by machine — but
 * that every check runs, reports, and none of them throws or hangs.
 */
describe('Preflight.run', () => {
  it.live(
    'reports on every prerequisite rather than stopping at the first failure',
    () =>
      Effect.gen(function* () {
        const bins: Binaries.Binaries = {
          ...Binaries.fromEnv({}),
          landlock: '/nonexistent/igloo-landlock',
          loginctl: '/nonexistent/loginctl',
          nix: '/nonexistent/nix',
          sshProxy: '/nonexistent/systemd-ssh-proxy',
          storeView: '/nonexistent/igloo-store-view',
        }
        const checks = yield* Preflight.run(bins, {
          iglooFlake: '/nonexistent/igloo',
          runtimeDir: undefined,
          user: 'nobody',
          userLayer: '/nonexistent/igloo-user-layer',
        })

        const named = new Set(checks.map(check => check.name))
        for (const name of [
          'igloo flake',
          'user layer',
          'nix',
          'store view',
          'landlock',
          'ssh vsock proxy',
          'XDG_RUNTIME_DIR',
        ]) {
          assert.isTrue(named.has(name), `missing check: ${name}`)
        }
        // The ones forced to fail above, so this asserts a verdict rather than
        // whatever the host happens to be.
        for (const name of [
          'igloo flake',
          'user layer',
          'nix',
          'store view',
          'landlock',
          'ssh vsock proxy',
          'XDG_RUNTIME_DIR',
        ]) {
          const check = checks.find(c => c.name === name)
          assert.strictEqual(check?.outcome._tag, 'Failed', `${name} should have failed`)
        }
        // A failure without a remedy is the failure mode this feature exists to
        // avoid, so it is checked rather than trusted.
        for (const check of checks) {
          if (check.outcome._tag === 'Failed') {
            assert.isNotEmpty(check.outcome.remedy, `${check.name} has no remedy`)
          }
        }
      }).pipe(Effect.provide(BunServices.layer)),
    20_000,
  )

  it.live(
    'counts no user layer as a choice rather than a fault',
    () =>
      Effect.gen(function* () {
        const checks = yield* Preflight.run(Binaries.fromEnv({}), {
          iglooFlake: '/nonexistent/igloo',
          runtimeDir: undefined,
          user: 'nobody',
          userLayer: undefined,
        })

        const check = checks.find(c => c.name === 'user layer')
        assert.strictEqual(check?.outcome._tag, 'Ok')
      }).pipe(Effect.provide(BunServices.layer)),
    20_000,
  )
})
