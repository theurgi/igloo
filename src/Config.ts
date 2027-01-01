import type { Binaries } from './Binaries.ts'
import type { ProfileGrant, Repository, TunnelScope, UpstreamProxy } from './broker.ts'
import type { Publication } from './Vm.ts'

import { Array as Arr, Effect, FileSystem, Predicate, Result, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/unstable/process'
import * as path from 'node:path'

import {
  isModelServerName,
  isRepo,
  isTcpPort,
  normaliseRepo,
  proxyUserProblem,
  readProxyUrl,
  tlsCertificateCredential,
  tlsKeyCredential,
  upstreamProxyPasswordCredential,
} from './broker.ts'
import * as Evaluation from './Evaluation.ts'
import { nixString } from './Flake.ts'
import * as Profiles from './Profiles.ts'
import * as Secrets from './Secrets.ts'
import * as Sites from './Sites.ts'

export class ConfigError extends Schema.TaggedError<ConfigError>()('ConfigError', {
  message: Schema.String,
}) {}

/** `igloo.nix` — a NixOS module, composed by the module system. */
const CONTENT = 'igloo.nix'

/** `igloo-policy.nix` — an attribute set of settings, read by the host. */
const POLICY = 'igloo-policy.nix'

/**
 * The two files one layer may hold.
 *
 * The split is the whole content/policy distinction as a user meets it: a
 * content file says what is *in* the VM and reaches the guest as a NixOS module;
 * a policy file says what the VM is *allowed to do* and never reaches the guest
 * at all — the host reads it and emits the result as `mkRunner` arguments.
 */
export interface LayerFiles {
  readonly content: string
  readonly policy: string
}

/**
 * The layer that applies to every VM this user runs, from the directory
 * `IGLOO_USER_LAYER` names — the store path home-manager builds from
 * `programs.igloo` and writes into the wrapper it installs.
 */
export const userLayer = (dir: string): LayerFiles => ({
  content: path.join(dir, CONTENT),
  policy: path.join(dir, POLICY),
})

/**
 * How a message names the user layer's two files.
 *
 * A layer in the store is one home-manager generated, and a file there is not
 * one to edit: a setting goes in the `programs.igloo` option that generated it,
 * which is also where it goes for a user who has no layer yet. A layer written
 * by hand is named by its files.
 */
export const userLayerNames = (dir: string | undefined): LayerFiles =>
  dir === undefined || dir.startsWith(`${Evaluation.STORE}/`)
    ? { content: 'programs.igloo.guest', policy: 'programs.igloo.policy' }
    : userLayer(dir)

/**
 * One project's layer, in the project directory rather than the workspace.
 *
 * The workspace is mounted read-write into the guest, so a file there is
 * editable by whatever the VM runs, and policy from it would let the sandbox
 * widen its own boundary — which is why `resolve` refuses to read one.
 *
 * Content from the workspace is allowed, imported from the project layer. Its
 * evaluation is confined — it reads the store, the layers and the workspace,
 * and nothing else — and the build that follows runs nothing that can reach
 * the network, so a source it names that no cache has is the developer's to
 * build. What it decides is still built on the host, in nix's sandbox, and it
 * includes the QEMU command line the runner starts there.
 */
export const projectLayer = (projectRoot: string): LayerFiles => ({
  content: path.join(projectRoot, CONTENT),
  policy: path.join(projectRoot, POLICY),
})

/**
 * How much the broker lets a guest reach. No guest has a network card, whatever
 * the mode: everything that leaves goes through the broker on the host, so the
 * modes differ only in what it allows.
 *
 * `"none"` — nothing: no tunnel, no brokered credential and no model server.
 * A list of sites — what a grant constructs, and the tunnel to the sites
 * listed; `[ ]` is the grants alone.
 * `"internet"` — the tunnel to any public name, and whatever a grant constructs.
 * "Public" is the tunnel's address check: never this host, and never an address
 * inside its networks, so the LAN is out of reach too.
 */
export type Network = 'internet' | 'none' | readonly string[]

/**
 * What a brokered credential may be used for: a profile, and what the sets it
 * chose allow at the hosts they reach, for the whole account and per
 * repository. The broker's own grant shape minus the credential name, which
 * composition adds once it knows which credential the grant belongs to.
 *
 * A profile grant carries one fact the broker is not sent: `placeholders`, the
 * variables the guest holds the placeholder key in.
 *
 * A model server's grant is not a credential's, so it is not among them:
 * `modelServers` declares those.
 */
export type Grant = Omit<ProfileGrant, 'credential'> & {
  readonly placeholders: readonly string[]
}

/** Where a profile is defined: igloo's own, the user layer, or a project's. */
export type Layer = 'igloo' | 'project' | 'user'

/** A profile, and the layer that defines it. */
interface Defined {
  readonly by: Layer
  readonly profile: Profiles.Profile
}

/**
 * A model server on this machine's loopback that this project's broker may
 * call: one its own layer declared, or one the user layer declared and gave to
 * it. `key` is where the key it takes is read from, absent for a server that
 * takes none. `models` are the only models a call to it may name, where it
 * lists any; absent, a call may name any.
 */
export interface ModelServerDeclaration {
  readonly key?: Secrets.Source
  readonly layer: 'project' | 'user'
  readonly models?: readonly string[]
  readonly name: string
  readonly port: number
}

/**
 * The name a model server's key is held under, beside the credentials
 * `secrets` declares. A secret may not take it: a name holds one value.
 */
export const modelServerKeyName = (server: string): string => `model-server.${server}`

/**
 * A credential this project is to be given: one its own layer declared, or one
 * the user layer declared and gave to it.
 *
 * `layer` is which of the two declared it, which decides the directory a
 * command source runs in.
 *
 * `mode` is written out rather than defaulted because the two values differ in
 * what they expose: `deliver` puts a real credential inside a VM whose root the
 * agent has, while `broker` keeps it on the host and lets the guest make
 * requests against it. Which of those is happening should be something a reader
 * sees rather than infers.
 *
 * A union rather than an optional field, so that "a brokered credential has a
 * grant" is something the type says: a broker holding a credential it has no
 * grant for could only refuse every request made against it.
 */
export type SecretDeclaration =
  | {
      readonly grant: Grant
      readonly layer: 'project' | 'user'
      readonly mode: 'broker'
      readonly name: string
      readonly source: Secrets.Source
    }
  | {
      readonly layer: 'project' | 'user'
      readonly mode: 'deliver'
      readonly name: string
      readonly source: Secrets.Source
    }

/**
 * A host folder the guest reads at `/context/<name>`, as the policy names it:
 * an absolute path, not yet resolved or checked against the filesystem.
 */
export interface ContextView {
  readonly name: string
  readonly path: string
}

/** The effective policy a VM is launched with, after composing the layers. */
export interface Policy {
  /**
   * The most memory the VM's broker may use, in MiB, or `undefined` for no
   * bound. Unbounded by default, as a harness on the host would be: the broker
   * holds what the guest's requests carry while it checks them, and a bound
   * that came out low would fail the requests that reached it. When the host
   * runs out instead, the kernel kills the broker first.
   */
  readonly brokerMem: number | undefined
  /**
   * Host folders the guest reads, each at `/context/<name>`, sorted by name.
   * The project's alone, as `ports` are.
   */
  readonly context: readonly ContextView[]
  /**
   * The size of the VM's disk, in MiB, or `undefined` for a VM with none. The
   * disk is a file in the project's `.igloo/` that the guest mounts at
   * `/persist`, and it outlives a stop.
   */
  readonly disk: number | undefined
  readonly mem: number
  /** The project's own, and the user layer's that list this project. */
  readonly modelServers: readonly ModelServerDeclaration[]
  readonly network: Network
  /**
   * Guest ports published on the host's loopback, and the host port each gets.
   * The project's alone: what a project serves is a property of the project,
   * and the exposure is to the same person who wrote the file.
   */
  readonly ports: readonly Publication[]
  /** The project's own, and the user layer's that list this project. */
  readonly secrets: readonly SecretDeclaration[]
  /**
   * Where the guest may open a tunnel to: the sites `network` lists, any public
   * name under `"internet"`, or nothing under `"none"`.
   */
  readonly tunnel: TunnelScope
  /**
   * The proxy the broker's connections go through, or `undefined` for none:
   * the project's, or the user layer's default.
   */
  readonly upstreamProxy: UpstreamProxySetting | undefined
  readonly vcpu: number
}

/**
 * An upstream proxy, and where its password is read from, for one that names a
 * user. `layer` is the layer that set it, which decides the directory a command
 * source runs in.
 */
export interface UpstreamProxySetting {
  readonly password:
    | { readonly layer: 'project' | 'user'; readonly source: Secrets.Source }
    | undefined
  readonly proxy: UpstreamProxy
}

/**
 * What a VM gets with no configuration at all.
 *
 * `network` is `"none"`, so that what a VM reaches is always something a
 * person wrote down. `mem` and `vcpu` match `mkRunner`'s own defaults, repeated here
 * because the host passes both explicitly, so that the generated flake is a
 * complete record of what a VM was launched with.
 */
const coreDefaults = {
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
} as const satisfies Policy

/**
 * Which layer may set what, and the only place that decides it.
 *
 * `mem`, `vcpu`, `brokerMem`, `disk`, `network` and `upstreamProxy` are a user
 * default that a project replaces, and nothing bounds them: the project's file
 * is outside the workspace, so it is written by the same person whose machine
 * the VM and its broker run on, and a bound on it would bound nobody.
 */
const settings = new Map<string, 'both' | 'project'>([
  ['brokerMem', 'both'],
  ['context', 'project'],
  ['disk', 'both'],
  ['mem', 'both'],
  ['modelServers', 'both'],
  ['network', 'both'],
  ['ports', 'project'],
  ['profiles', 'both'],
  ['secrets', 'both'],
  ['sites', 'both'],
  ['upstreamProxy', 'both'],
  ['vcpu', 'both'],
])

/**
 * Settings that existed once, and why they are gone — so a file still carrying
 * one is told what happened rather than that it named something unknown. Each
 * is given the file's values, to write the line that replaces it.
 */
const removed = new Map<string, (values: Record<string, unknown>) => string>([
  [
    'dnsServer',
    () =>
      'a VM has no network card and looks up no names itself; the broker resolves each destination on this machine. Delete the line.',
  ],
  [
    'networkCeiling',
    () =>
      "a project's `network` is written by you, in a file the guest cannot reach, so a bound on it bounded nothing. Delete the line, and set each project's `network` to what it should reach.",
  ],
  [
    'tunnelCeiling',
    () =>
      "a project's sites are written by you, in a file the guest cannot reach, so a bound on them bounded nothing. Delete the line, and list each project's sites in its own `network`.",
  ],
  [
    'tunnel',
    values =>
      values['network'] === 'internet'
        ? 'it had no effect under `network = "internet"`, which reaches any public name. Delete the line.'
        : `the sites go in \`network\` itself, in place of \`network = "restricted"\` and \`tunnel\` both:\n\n  network = ${Array.isArray(values['tunnel']) && values['tunnel'].every(host => typeof host === 'string') ? nixList(values['tunnel']) : '[ … ]'};`,
  ],
])

const allowedIn = (layer: 'project' | 'user'): string =>
  [...settings]
    .filter(([, scope]) => scope === 'both' || scope === layer)
    .map(([key]) => key)
    .join(', ')

/** A policy file that exists, and what it said. */
export interface PolicyLayer {
  readonly path: string
  readonly values: Record<string, unknown>
}

export interface Layers {
  /** The profiles igloo ships, beneath the user layer's (`Profiles.shipped`). */
  readonly igloo: ReadonlyMap<string, Profiles.Profile>
  /** The lists of sites igloo ships, beneath the user layer's (`Sites.shipped`). */
  readonly iglooSites: Sites.Lists
  readonly project: PolicyLayer | undefined
  /**
   * Other spellings of `projectRoot` that the user layer's `projects` lists
   * use — the same directory reached through a symlink, say. Composition cannot
   * look at the filesystem, so `resolve` finds them.
   */
  readonly projectAliases: readonly string[]
  /**
   * The project's canonical root, which is its identity — and so what a
   * credential's `projects` entry has to name. `undefined` outside a project.
   */
  readonly projectRoot: string | undefined
  readonly user: PolicyLayer | undefined
  /**
   * Where the user layer's policy belongs, as `userLayerNames` says it, whether
   * or not the layer exists: a message offering a setting for every project
   * names where it goes.
   */
  readonly userPolicyName: string
}

/**
 * What composing the layers produced: the policy, and anything the reader
 * should be told that is not an error. Notes travel out rather than being
 * printed where they arise, so composition stays pure and each one is asserted.
 */
export interface Composed {
  readonly notes: readonly string[]
  readonly policy: Policy
  /**
   * The profiles this project's credentials may grant, by name: igloo's, the
   * user layer's over them, and the project's own. Outside a project, the
   * first two.
   */
  readonly profiles: ReadonlyMap<string, Profiles.Profile>
}

const bad = (message: string): Result.Result<never, ConfigError> =>
  Result.fail(new ConfigError({ message }))

const readInt = (where: string, key: string, raw: unknown): Result.Result<number, ConfigError> =>
  typeof raw === 'number' && Number.isInteger(raw) && raw > 0
    ? Result.succeed(raw)
    : bad(`${where}: \`${key}\` must be a positive whole number, not ${JSON.stringify(raw)}.`)

/** One layer's `mem`, `vcpu`, `brokerMem` or `disk`, or `undefined` where it sets none. */
const readSize = (
  layer: PolicyLayer | undefined,
  key: 'brokerMem' | 'disk' | 'mem' | 'vcpu',
): Result.Result<number | undefined, ConfigError> =>
  Result.gen(function* () {
    if (layer === undefined || !(key in layer.values)) return undefined
    const value = yield* readInt(layer.path, key, layer.values[key])
    // QEMU hangs at exactly 2 GiB with no output and no exit, so the symptom is a
    // boot that never completes. `mkRunner` asserts this too; failing here gets
    // the reader a sentence instead of a Nix evaluation trace.
    if (key === 'mem' && value === 2048) {
      return yield* bad(
        `${layer.path}: \`mem = 2048\` hangs QEMU — a VM built with it never finishes booting and never exits. Use 2047 or 4096.`,
      )
    }
    return value
  })

const readString = (
  where: string,
  key: string,
  raw: unknown,
): Result.Result<string, ConfigError> =>
  typeof raw === 'string' && raw !== ''
    ? Result.succeed(raw)
    : bad(`${where}: \`${key}\` must be a non-empty string, not ${JSON.stringify(raw)}.`)

/**
 * `network`: a word for nothing or for everything, or the list of sites in
 * between, each a hostname or a list's `@name`, which `compose` expands.
 * `"restricted"` is refused with the form that replaces it; a file that also
 * sets `tunnel` is told the whole replacement by `removed` first.
 */
const readNetwork = (where: string, raw: unknown): Result.Result<Network, ConfigError> =>
  raw === 'none' || raw === 'internet'
    ? Result.succeed(raw)
    : raw === 'restricted'
      ? bad(
          `${where}: \`network = "restricted"\` is now the list of sites itself, as in \`network = [ "pypi.org" "files.pythonhosted.org" ];\`. With no sites, \`network = [ ];\` reaches only what a brokered credential or a model server does.`,
        )
      : Array.isArray(raw)
        ? Result.mapError(
            Sites.readEntries(where, 'network', raw),
            message => new ConfigError({ message }),
          )
        : bad(
            `${where}: \`network\` must be "none", "internet" or a list of sites, as in [ "pypi.org" ], not ${JSON.stringify(raw)}.`,
          )

/**
 * What a credential may be called.
 *
 * Two consumers, and the stricter one wins. systemd wants a name it can use as
 * a filename under `/run/credentials/@system/`, and QEMU takes the name inside a
 * comma-separated `-fw_cfg` parameter — so a comma would not be a bad name, it
 * would be a second option.
 */
const CREDENTIAL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/

const readStringList = (
  where: string,
  key: string,
  raw: unknown,
): Result.Result<readonly string[], ConfigError> =>
  Array.isArray(raw) && raw.every(item => typeof item === 'string' && item !== '')
    ? Result.succeed(raw as readonly string[])
    : bad(`${where}: \`${key}\` must be a list of non-empty strings, not ${JSON.stringify(raw)}.`)

/**
 * A published port, in either of the two forms a project may write.
 *
 * A bare number publishes a guest port on the same host port, which is what
 * anyone means most of the time and the form that keeps a URL predictable. The
 * pair exists for the case that forces it: two projects whose servers listen on
 * the same port, where the second one has to land somewhere else on the host.
 */
const readPublication = (
  where: string,
  key: string,
  raw: unknown,
): Result.Result<Publication, ConfigError> => {
  if (isTcpPort(raw)) return Result.succeed({ guest: raw, host: raw })
  const entry = asRecord(raw)
  if (entry !== undefined && isTcpPort(entry['guest']) && isTcpPort(entry['host'])) {
    return Result.succeed({ guest: entry['guest'], host: entry['host'] })
  }
  return bad(
    `${where}: ${JSON.stringify(raw)} in \`${key}\` is not a port. Write the number alone to publish it on the same port of the host, or \`{ guest = 5173; host = 5174; }\` to publish it on a different one. Ports are 1 to 65535.`,
  )
}

/**
 * The published ports, with the one conflict this file can decide by itself.
 *
 * Two entries on one host port cannot both be bound, and ssh would fail the
 * second — so it is refused here, where the message can name the file and both
 * guest ports. The conflict it cannot see is another *project* holding the
 * port, which is the launch's to report.
 */
const readPorts = (
  where: string,
  key: string,
  raw: unknown,
): Result.Result<readonly Publication[], ConfigError> =>
  Result.gen(function* () {
    if (!Array.isArray(raw)) {
      return yield* bad(
        `${where}: \`${key}\` must be a list of ports, not ${JSON.stringify(raw)}. As in \`ports = [ 3000 ];\`.`,
      )
    }
    const published: Publication[] = []
    for (const entry of raw) {
      const publication = yield* readPublication(where, key, entry)
      const clash = published.find(other => other.host === publication.host)
      if (clash !== undefined) {
        return yield* bad(
          `${where}: \`${key}\` publishes guest ${String(clash.guest)} and guest ${String(publication.guest)} on the same host port ${String(publication.host)}. One host port reaches one guest port; give one of them another.`,
        )
      }
      published.push(publication)
    }
    return published
  })

/**
 * The longest name a view may have. Its share's socket,
 * `<hostName>-virtiofs-context-<name>.sock`, is bound by a path relative to
 * the runtime directory, which has to fit `sun_path`'s 107 bytes with a host
 * name of 63.
 */
const CONTEXT_NAME_MAX = 20

/**
 * The host folders the project names in `context`, by name. Each name is one
 * path component under `/context` and part of its share's tag, so it is held to
 * letters, digits and `-`. Each path is absolute, and not in the store, where a
 * path written as `./notes` is copied when the policy is evaluated. Whether it
 * exists and what it holds is for the launch to check.
 */
const readContext = (
  where: string,
  raw: unknown,
): Result.Result<readonly ContextView[], ConfigError> =>
  Result.gen(function* () {
    const entries = asRecord(raw)
    if (entries === undefined) {
      return yield* bad(
        `${where}: \`context\` must be an attribute set of names to folders, not ${JSON.stringify(raw)}. As in \`context.notes = "/home/you/notes";\`.`,
      )
    }
    const views: ContextView[] = []
    for (const [name, value] of Object.entries(entries)) {
      const key = `context.${name}`
      if (name.length > CONTEXT_NAME_MAX || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(name)) {
        return yield* bad(
          `${where}: \`${key}\` is not a name a view can have. The guest reads it at /context/<name>, so a name is letters, digits and \`-\`, starts with a letter or a digit, and is at most ${String(CONTEXT_NAME_MAX)} long.`,
        )
      }
      const folder = yield* readString(where, key, value)
      if (!path.isAbsolute(folder)) {
        return yield* bad(
          `${where}: \`${key}\` must be an absolute path, not ${JSON.stringify(folder)}.${folder.startsWith('~') ? ` Nothing expands \`~\` in it; ${HOME_RELATIVE}.` : ''}`,
        )
      }
      if (folder === Evaluation.STORE || folder.startsWith(`${Evaluation.STORE}/`)) {
        return yield* bad(
          `${where}: \`${key}\` is ${folder}, in the Nix store. A path written as \`./notes\` is copied there when the policy is evaluated, and the guest would read the copy rather than the folder; name it as a string instead, so it is read where it is: ${HOME_RELATIVE}.`,
        )
      }
      views.push({ name, path: folder })
    }
    return views.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  })

/** An attribute set, or `undefined` for anything else — including a list. */
const asRecord = (raw: unknown): Record<string, unknown> | undefined =>
  Predicate.isObject(raw) ? raw : undefined

const HOME_RELATIVE = 'in a home-manager configuration, write "${config.home.homeDirectory}/…"'

const readSource = (
  where: string,
  setting: string,
  raw: unknown,
): Result.Result<Secrets.Source, ConfigError> => {
  const source = asRecord(raw)
  if (source === undefined) {
    return bad(
      `${where}: \`${setting}\` must be \`{ file = "…"; }\` or \`{ command = [ "…" ]; }\`.`,
    )
  }
  const keys = Object.keys(source)
  if (keys.length !== 1 || (keys[0] !== 'file' && keys[0] !== 'command')) {
    return bad(
      `${where}: \`${setting}\` takes exactly one of \`file\` or \`command\`, not ${JSON.stringify(keys)}.`,
    )
  }
  if (keys[0] === 'file') {
    const key = `${setting}.file`
    return Result.flatMap(readString(where, key, source['file']), file => {
      // A relative path would be read from wherever `igloo up` was typed, which
      // can be inside the workspace — the one directory the guest can write.
      if (!path.isAbsolute(file)) {
        return bad(
          `${where}: \`${key}\` must be an absolute path, not ${JSON.stringify(file)}. A relative one would be read from whichever directory \`igloo up\` runs in, which can be the workspace the guest writes.${file.startsWith('~') ? ` Nothing expands \`~\` in it; ${HOME_RELATIVE}.` : ''}`,
        )
      }
      // Nix copies a path value such as `./token` into the store when it is
      // serialised, so this is usually a credential written as a path literal —
      // and already readable by every user on the machine.
      if (file.startsWith(`${Evaluation.STORE}/`)) {
        return bad(
          `${where}: \`${key}\` is ${file}, in the Nix store, which every user on this machine can read — so the credential is exposed already. A path written as \`./token\` is copied there when the configuration is evaluated; name it as a string instead, so it is read where it is: ${HOME_RELATIVE}.`,
        )
      }
      return Result.succeed({ _tag: 'File', path: file } as const)
    })
  }
  // An argument vector, never a shell string. There is nothing for a shell to
  // add here except a way to get quoting wrong.
  return Result.flatMap(readStringList(where, `${setting}.command`, source['command']), argv =>
    Arr.isReadonlyArrayNonEmpty(argv)
      ? Result.succeed({ _tag: 'Command', argv } as const)
      : bad(`${where}: \`${setting}.command\` is empty.`),
  )
}

/** Where the limits on a model key are set, for a message refusing one here. */
const KEY_LIMITS =
  'Which models a key may call and what it may spend are set on the key, at the provider: OpenRouter has a credit limit and guardrails per key, Anthropic a spend limit per workspace.'

/** A Nix list literal of these strings. */
const nixList = (items: readonly string[]): string =>
  `[ ${items.map(item => `"${nixString(item)}" `).join('')}]`

/** Whether `entry` grants `github` in a shape it had before profiles, by access rather than by set. */
const isOldGithub = (entry: Record<string, unknown>): boolean => {
  if (Array.isArray(entry['repos']) || 'write' in entry) return true
  const byAccess = asRecord(entry['repos'])
  const keys = byAccess === undefined ? [] : Object.keys(byAccess)
  return keys.length > 0 && keys.every(key => key === 'read' || key === 'write')
}

/**
 * Refuses a `github` grant in a shape it had before profiles — repositories
 * by access, in `repos.read` and `repos.write`, or earlier in a list `repos`
 * with `write` beside it — with the grant that keeps what it allowed written
 * out in its place: GraphQL, which every grant of it passed, in `allow`; each
 * repository it read with `fetch` and `read`; and each it wrote with every
 * set that names a repository.
 */
const refuseOldGithub = (
  where: string,
  name: string,
  entry: Record<string, unknown>,
  github: Profiles.Profile | undefined,
): Result.Result<never, ConfigError> =>
  Result.gen(function* () {
    const setting = `secrets.${name}`
    const flat = Array.isArray(entry['repos'])
    const byAccess = flat ? undefined : asRecord(entry['repos'])
    const listed = (key: string, raw: unknown) =>
      raw === undefined ? Result.succeed([]) : readStringList(where, `${setting}.${key}`, raw)
    const read = yield* flat
      ? listed('repos', entry['repos'])
      : listed('repos.read', byAccess?.['read'])
    const write = yield* 'write' in entry
      ? listed('write', entry['write'])
      : listed('repos.write', byAccess?.['write'])
    const slotted = github === undefined ? [] : Profiles.repoSets(github).toSorted()
    const whole =
      github === undefined
        ? []
        : Object.keys(github.allow)
            .filter(set => !slotted.includes(set))
            .toSorted()
    const reading = ['fetch', 'read'].filter(set => slotted.includes(set))
    const chosen = [
      ...whole,
      ...(read.length > 0 ? reading : []),
      ...(write.length > 0 ? slotted : []),
    ]
    const hosts = github === undefined ? [] : Profiles.reached(github, chosen).toSorted()
    const lines = [
      `hosts = ${nixList(hosts)};`,
      `allow = ${nixList(whole)};`,
      ...read.map(repo => `repos."${nixString(repo)}" = ${nixList(reading)};`),
      ...write.map(repo => `repos."${nixString(repo)}" = ${nixList(slotted)};`),
    ]
    const fields = flat
      ? ['`repos`', ...('write' in entry ? ['`write`'] : [])]
      : 'write' in entry
        ? ['`write`']
        : Object.keys(byAccess ?? {})
            .toSorted()
            .map(key => `\`repos.${key}\``)
    return yield* bad(
      `${where}: \`${setting}\` lists its repositories in ${fields.join(' and ')}, and a github grant chooses sets now: \`graphql\` in \`allow\`, and in \`repos\` each repository with the sets that apply there. To keep allowing what it did, write in ${fields.length === 1 ? 'its' : 'their'} place:\n\n  ${lines.join('\n  ')}\n\nand drop the sets a repository does not need.`,
    )
  })

/**
 * The profiles a layer's credentials may grant: igloo's and the user layer's
 * for the user layer, and a project's own besides for a project. `layer` is
 * the declaring layer's, for a message.
 */
interface Available {
  readonly layer: 'project' | 'user'
  readonly profiles: ReadonlyMap<string, Defined>
}

/** How a repository of `repository` is written, for a message. */
const repoForm = (repository: Repository): string =>
  repository.segments === 2
    ? '`owner/repo`'
    : `${String(repository.segments)} names joined by \`/\``

/**
 * A brokered credential's grant of a profile: the sets it allows for the whole
 * account, in `allow`; for a profile with a repository, the sets that apply
 * per repository, in `repos`; and the hosts those sets reach, in `hosts`,
 * which have to be exactly those.
 *
 * The hosts are written twice, in the profile and here, because where a key
 * goes is the decision that matters most and the one a profile someone else
 * wrote could abuse: an update to it that moves a host fails here, rather than
 * sending the key there on the broker's first request. Neither is defaulted,
 * and a grant written before profiles had sets, with neither, is refused with
 * the lines that keep what it allowed: every set the profile has.
 *
 * A set whose rules name a repository is chosen per repository, and one whose
 * rules name none in `allow` alone: it reaches whatever the key reaches in the
 * whole account, and listing it under one repository would hide that.
 */
const readProfileGrant = (
  where: string,
  name: string,
  entry: Record<string, unknown>,
  profile: string,
  defined: Defined,
): Result.Result<Grant, ConfigError> =>
  Result.gen(function* () {
    const setting = `secrets.${name}`
    const { repository } = defined.profile
    const sets = Object.keys(defined.profile.allow).toSorted()
    const slotted = Profiles.repoSets(defined.profile).toSorted()
    const whole = sets.filter(set => !slotted.includes(set))
    if (repository === undefined && 'repos' in entry) {
      return yield* bad(
        `${where}: \`${setting}.repos\` does not apply to the ${profile} profile, which has no repositories: a grant of it chooses its sets in \`allow\`.`,
      )
    }
    if (profile === 'github' && isOldGithub(entry)) {
      return yield* refuseOldGithub(where, name, entry, defined.profile)
    }
    if (!('hosts' in entry) && !('allow' in entry) && !('repos' in entry)) {
      const every = Profiles.reached(defined.profile, sets).toSorted()
      const lines = [
        `hosts = ${nixList(every)};`,
        `allow = ${nixList(whole)};`,
        ...(repository === undefined
          ? []
          : [
              `repos."${repository.segments === 2 ? 'owner/repo' : 'name'}" = ${nixList(slotted)};`,
            ]),
      ]
      return yield* bad(
        `${where}: \`${setting}\` grants the ${profile} profile without choosing from it. A grant names the sets it allows in \`allow\`${repository === undefined ? '' : ', and those it allows per repository in `repos`'}, and the hosts they reach in \`hosts\`, so that a profile whose update moves a host fails here rather than sending the key there. To keep allowing everything the profile does, write:\n\n  ${lines.join('\n  ')}\n\n${repository === undefined ? '' : 'with a line in `repos` for each repository it may reach, '}and drop the sets this credential does not need.`,
      )
    }

    const allowed = yield* readStringList(where, `${setting}.allow`, entry['allow'] ?? [])
    for (const [at, set] of allowed.entries()) {
      if (!Object.hasOwn(defined.profile.allow, set)) {
        return yield* bad(
          `${where}: \`${setting}.allow\` chooses ${set}, which is not one of the ${profile} profile's sets: ${sets.join(', ')}.`,
        )
      }
      if (allowed.indexOf(set) !== at) {
        return yield* bad(`${where}: \`${setting}.allow\` chooses ${set} twice.`)
      }
      if (slotted.includes(set)) {
        return yield* bad(
          `${where}: \`${setting}.allow\` chooses ${set}, whose rules name a repository, so it applies per repository: list it in \`repos\` for each repository it may reach, as \`repos."owner/repo" = [ "${set}" ];\`.`,
        )
      }
    }

    const repos: Record<string, readonly string[]> = {}
    if (repository !== undefined && entry['repos'] !== undefined) {
      const byRepo = asRecord(entry['repos'])
      if (byRepo === undefined || Array.isArray(entry['repos'])) {
        return yield* bad(
          `${where}: \`${setting}.repos\` lists repositories, each with the sets that apply there, as in \`repos."owner/repo" = [ ${slotted.map(set => `"${set}"`).join(' ')} ];\`.`,
        )
      }
      const seen = new Map<string, string>()
      for (const [repo, list] of Object.entries(byRepo)) {
        const at = `${setting}.repos."${repo}"`
        if (!isRepo(repo, repository)) {
          return yield* bad(
            `${where}: \`${repo}\` in \`${setting}.repos\` is not a repository. Write ${repoForm(repository)}: the host is decided by the profile, so it is not part of the name.`,
          )
        }
        const normal = normaliseRepo(repo, repository)
        const first = seen.get(normal)
        if (first !== undefined) {
          return yield* bad(
            `${where}: \`${setting}.repos\` lists ${first} and ${repo}, which are one repository to the ${profile} profile. List it once, with every set that applies there.`,
          )
        }
        seen.set(normal, repo)
        const chosen = yield* readStringList(where, at, list)
        if (chosen.length === 0) {
          return yield* bad(
            `${where}: \`${at}\` chooses no set, so it would allow nothing there. Its sets: ${slotted.join(', ')}.`,
          )
        }
        for (const [index, set] of chosen.entries()) {
          if (!Object.hasOwn(defined.profile.allow, set)) {
            return yield* bad(
              `${where}: \`${at}\` chooses ${set}, which is not one of the ${profile} profile's sets: ${sets.join(', ')}.`,
            )
          }
          if (chosen.indexOf(set) !== index) {
            return yield* bad(`${where}: \`${at}\` chooses ${set} twice.`)
          }
          if (!slotted.includes(set)) {
            return yield* bad(
              `${where}: \`${at}\` chooses ${set}, none of whose rules names a repository: it reaches the whole account, whatever the key reaches, and listing it under one repository would hide that. Choose it in \`${setting}.allow\` instead.`,
            )
          }
        }
        repos[repo] = chosen
      }
    }
    const chosen = [...new Set([...allowed, ...Object.values(repos).flat()])]
    if (chosen.length === 0) {
      return yield* bad(
        `${where}: \`${setting}.allow\` chooses no set${repository === undefined ? '' : ', and `repos` lists no repository'}, so the grant would allow nothing. The ${profile} profile's sets: ${sets.join(', ')}.`,
      )
    }

    const reaches = Profiles.reached(defined.profile, chosen)
    const pinned = yield* readStringList(where, `${setting}.hosts`, entry['hosts'] ?? [])
    const lowered = pinned.map(host => host.toLowerCase())
    const unpinned = reaches.filter(host => !lowered.includes(host))
    if (unpinned.length > 0) {
      return yield* bad(
        `${where}: \`${setting}.hosts\` does not name ${unpinned.join(', ')}, which the sets it allows reach. The key is sent only to hosts its own declaration names: add ${unpinned.length === 1 ? 'it' : 'them'} if it may go there, or drop the sets that reach ${unpinned.length === 1 ? 'it' : 'them'}. The sets chosen reach exactly:\n\n  hosts = ${nixList(reaches.toSorted())};`,
      )
    }
    const unreached = pinned.filter(host => !reaches.includes(host.toLowerCase()))
    if (unreached.length > 0) {
      return yield* bad(
        `${where}: \`${setting}.hosts\` names ${unreached.join(', ')}, which no set it allows reaches${unreached.some(host => Object.hasOwn(defined.profile.hosts, host.toLowerCase())) ? '' : ` or the ${profile} profile names`}. A host no chosen set reaches is not answered, so it is not one of the grant's: drop it, or allow a set that reaches it.`,
      )
    }
    return {
      ...Profiles.grantOf(profile, defined.profile, allowed, repos),
      placeholders: defined.profile.placeholders,
    }
  })

/**
 * A brokered credential's grant: which profile, and what it may reach.
 *
 * Required on a brokered credential rather than defaulted to something empty,
 * because the default a reader would assume is "it works" and the default that
 * is safe is "it refuses everything". Asking for the profile by name is how
 * those two stop being confusable.
 */
const readGrant = (
  where: string,
  name: string,
  entry: Record<string, unknown>,
  available: Available,
): Result.Result<Grant, ConfigError> =>
  Result.gen(function* () {
    const profile = entry['profile']
    const defined = typeof profile === 'string' ? available.profiles.get(profile) : undefined
    if (typeof profile !== 'string' || defined === undefined) {
      const known = [...available.profiles.keys()].toSorted()
      return yield* bad(
        `${where}: \`secrets.${name}.profile\` must name a broker profile${typeof profile === 'string' ? `, and ${profile} is none ${available.layer === 'user' ? 'igloo or this layer defines' : 'igloo, the user layer or this project defines'}` : ''}. Defined: ${known.map(each => `"${each}"`).join(', ')}.${available.layer === 'user' ? " A project's own profiles are for that project's credentials alone." : ''} A brokered credential without a profile has no upstream the broker is allowed to construct a request to, so it could only refuse everything asked of it.`,
      )
    }
    return yield* readProfileGrant(where, name, entry, profile, defined)
  })

/** What either layer says about one credential: where its value comes from, and what it is for. */
type Body =
  | { readonly grant: Grant; readonly mode: 'broker'; readonly source: Secrets.Source }
  | { readonly mode: 'deliver'; readonly source: Secrets.Source }

/** One entry of the user layer's `secrets`: a credential, and the projects it goes to. */
interface Shared {
  readonly body: Body
  readonly projects: readonly string[]
}

const BODY_KEYS = new Set(['allow', 'hosts', 'mode', 'profile', 'repos', 'source'])

const BODY_SHAPE =
  'plus `profile`, `hosts` and `allow` when the mode is "broker", and `repos` for a profile with repositories'

/** A declaration's fields that are gone, and what to do instead. */
const removedFromBody = new Map<string, string>([
  [
    'models',
    `the broker sends a request for whichever model it names. ${KEY_LIMITS} Delete the line.`,
  ],
  [
    'maxOutputTokens',
    `the broker sends a request with its own \`max_tokens\`. ${KEY_LIMITS} Delete the line.`,
  ],
])

/**
 * A declaration's name and attribute set, before anything in it is read — but
 * not one still setting a field that is gone, which is refused with what to do
 * instead. `write` is among those, and refused with the grant of `github`
 * that keeps what it allowed written out.
 */
const readEntry = (
  where: string,
  name: string,
  raw: unknown,
  available: Available,
): Result.Result<Record<string, unknown>, ConfigError> => {
  if (!CREDENTIAL_NAME.test(name)) {
    return bad(
      `${where}: \`${name}\` is not a usable credential name. Use letters, digits, \`_\`, \`.\` and \`-\`, starting with a letter, digit or underscore.`,
    )
  }
  const entry = asRecord(raw)
  if (entry === undefined) return bad(`${where}: \`secrets.${name}\` must be an attribute set.`)
  for (const key of Object.keys(entry)) {
    const gone = removedFromBody.get(key)
    if (gone !== undefined) {
      return bad(`${where}: \`secrets.${name}.${key}\` is no longer a setting: ${gone}`)
    }
  }
  return 'write' in entry
    ? refuseOldGithub(where, name, entry, available.profiles.get('github')?.profile)
    : Result.succeed(entry)
}

const readBody = (
  where: string,
  name: string,
  entry: Record<string, unknown>,
  available: Available,
): Result.Result<Body, ConfigError> =>
  Result.gen(function* () {
    const mode = entry['mode']
    if (mode !== 'broker' && mode !== 'deliver') {
      return yield* bad(
        `${where}: \`secrets.${name}.mode\` must be "broker" or "deliver", not ${JSON.stringify(mode)}. It is written out rather than defaulted because the two differ in what they expose: "broker" keeps the credential on the host, "deliver" puts it inside a VM that an agent has root on.`,
      )
    }

    const source = yield* readSource(where, `secrets.${name}.source`, entry['source'])
    if (mode === 'deliver') {
      for (const key of ['allow', 'hosts', 'profile', 'repos']) {
        if (key in entry) {
          return yield* bad(
            `${where}: \`secrets.${name}.${key}\` only means something for a brokered credential. A delivered one is handed to the guest whole, so there is nothing left to scope — set \`mode = "broker"\` to have the host hold it and make the requests.`,
          )
        }
      }
      return { mode, source }
    }
    return { grant: yield* readGrant(where, name, entry, available), mode, source }
  })

/**
 * The projects a user layer's declaration goes to, by their roots, which have
 * to be absolute: a relative one would match nothing, and the declaration would
 * silently reach no VM.
 */
const readProjects = (
  where: string,
  setting: string,
  raw: unknown,
): Result.Result<readonly string[], ConfigError> =>
  Result.flatMap(readStringList(where, `${setting}.projects`, raw), projects => {
    for (const root of projects) {
      if (!path.isAbsolute(root)) {
        return bad(
          `${where}: ${JSON.stringify(root)} in \`${setting}.projects\` is not a project's root. Name each project by the absolute path of its directory, as \`igloo init\` printed it; ${HOME_RELATIVE}.`,
        )
      }
    }
    return Result.succeed(projects)
  })

/** The user layer's credentials, each with the projects it goes to. */
const readShared = (
  where: string,
  raw: unknown,
  available: Available,
): Result.Result<ReadonlyMap<string, Shared>, ConfigError> =>
  Result.gen(function* () {
    const entries = asRecord(raw)
    if (entries === undefined) {
      return yield* bad(
        `${where}: \`secrets\` in the user layer declares credentials, so it is an attribute set — \`secrets.NAME = { source = …; mode = "deliver"; projects = [ … ]; };\`.`,
      )
    }
    const shared = new Map<string, Shared>()
    for (const name of Object.keys(entries)) {
      const entry = yield* readEntry(where, name, entries[name], available)
      for (const key of Object.keys(entry)) {
        if (!BODY_KEYS.has(key) && key !== 'projects') {
          return yield* bad(
            `${where}: \`secrets.${name}.${key}\` is not a setting. A declaration takes \`source\`, \`mode\` and \`projects\`, ${BODY_SHAPE}.`,
          )
        }
      }
      const body = yield* readBody(where, name, entry, available)
      const projects = yield* readProjects(where, `secrets.${name}`, entry['projects'])
      shared.set(name, { body, projects })
    }
    return shared
  })

/** A project's own credentials, which go to that project and nowhere else. */
const readOwn = (
  where: string,
  raw: unknown,
  available: Available,
): Result.Result<ReadonlyMap<string, Body>, ConfigError> =>
  Result.gen(function* () {
    const entries = asRecord(raw)
    if (entries === undefined) {
      return yield* bad(
        `${where}: \`secrets\` declares this project's own credentials, so it is an attribute set — \`secrets.NAME = { source = …; mode = "deliver"; };\`. A credential the user layer declares reaches every project its \`projects\` lists, and is not named here.`,
      )
    }
    const own = new Map<string, Body>()
    for (const name of Object.keys(entries)) {
      const entry = yield* readEntry(where, name, entries[name], available)
      for (const key of Object.keys(entry)) {
        if (key === 'projects') {
          return yield* bad(
            `${where}: \`secrets.${name}.projects\` is for a credential the user layer shares between projects. One declared here goes to this project alone, so leave it out.`,
          )
        }
        if (!BODY_KEYS.has(key)) {
          return yield* bad(
            `${where}: \`secrets.${name}.${key}\` is not a setting. A declaration takes \`source\` and \`mode\`, ${BODY_SHAPE}.`,
          )
        }
      }
      own.set(name, yield* readBody(where, name, entry, available))
    }
    return own
  })

/** A project's policy file, with what composition needs to know of the project. */
interface ProjectPolicy {
  readonly aliases: readonly string[]
  readonly path: string
  readonly root: string
  readonly values: Record<string, unknown>
}

/** Whether a root in a user layer's `projects` names this project, by any spelling of it. */
const listing = (project: ProjectPolicy): ((root: string) => boolean) => {
  const names = new Set([project.root, ...project.aliases])
  return root => names.has(root) || names.has(path.resolve(root))
}

const declaration = (name: string, layer: 'project' | 'user', body: Body): SecretDeclaration =>
  body.mode === 'broker'
    ? { grant: body.grant, layer, mode: 'broker', name, source: body.source }
    : { layer, mode: 'deliver', name, source: body.source }

/**
 * Which credentials this project gets: the ones its own layer declares, and the
 * ones the user layer declares and lists this project in.
 *
 * Only the user layer shares a credential between projects, which is what keeps
 * one project from taking another's: a project's file can declare a source of
 * its own, but it has no way to name a declaration that does not list it.
 */
const composeSecrets = (
  userValues: Record<string, unknown>,
  userPath: string,
  project: ProjectPolicy | undefined,
  available: { readonly project: Available; readonly user: Available },
): Result.Result<readonly SecretDeclaration[], ConfigError> =>
  Result.gen(function* () {
    const fromUser =
      'secrets' in userValues
        ? yield* readShared(userPath, userValues['secrets'], available.user)
        : new Map<string, Shared>()
    if (project === undefined) return []

    const own =
      'secrets' in project.values
        ? yield* readOwn(project.path, project.values['secrets'], available.project)
        : new Map<string, Body>()

    const listsThis = listing(project)

    const secrets: Array<SecretDeclaration> = []
    for (const [name, shared] of fromUser) {
      if (!shared.projects.some(listsThis)) continue
      // Refused rather than letting one layer win: either answer would leave the
      // other file saying something about this VM that is not true.
      if (own.has(name)) {
        return yield* bad(
          `${project.path}: \`${name}\` is declared here, and ${userPath} gives this project a \`${name}\` too. A name holds one value in the guest, so keep one: remove this project from \`secrets.${name}.projects\` there, or the declaration here.`,
        )
      }
      secrets.push(declaration(name, 'user', shared.body))
    }
    for (const [name, body] of own) secrets.push(declaration(name, 'project', body))

    // One credential per profile: a request names no credential, and one to a
    // forge's API may name no repository either, so the broker would have
    // nothing to choose between two by.
    const fileOf = (secret: SecretDeclaration) =>
      secret.layer === 'user' ? userPath : project.path
    const calling = new Map<string, SecretDeclaration>()
    for (const secret of secrets) {
      if (secret.mode !== 'broker') continue
      const first = calling.get(secret.grant.profile)
      if (first !== undefined) {
        const elsewhere = fileOf(first) === fileOf(secret) ? '' : ` (in ${fileOf(first)})`
        return yield* bad(
          `${fileOf(secret)}: \`${secret.name}\` and \`${first.name}\`${elsewhere} are both brokered for the ${secret.grant.profile} profile. A request names no credential${secret.grant.repository === undefined ? '' : ', and may name no repository'}, so the broker could not tell which one pays: keep one${secret.grant.repository === undefined ? '' : ', and list every repository in it'}.`,
        )
      }
      calling.set(secret.grant.profile, secret)
    }

    // The broker routes a profile's request by the name it was addressed to,
    // so a host is one grant's.
    const reaching = new Map<string, SecretDeclaration>()
    for (const secret of secrets) {
      if (secret.mode !== 'broker') continue
      for (const host of Object.keys(secret.grant.hosts)) {
        const first = reaching.get(host)
        if (first !== undefined && first.mode === 'broker') {
          const elsewhere = fileOf(first) === fileOf(secret) ? '' : ` (in ${fileOf(first)})`
          return yield* bad(
            `${fileOf(secret)}: \`${secret.name}\` grants the ${secret.grant.profile} profile and \`${first.name}\`${elsewhere} the ${first.grant.profile} profile, and both reach ${host}. The broker answers a host for one grant, chosen by the name a request is addressed to: keep one of them, or drop the sets that reach it from one.`,
          )
        }
        reaching.set(host, secret)
      }
    }

    // The broker holds its TLS certificate and key, and its proxy's password,
    // beside the credentials, under names of their own that a secret could
    // also take.
    for (const secret of secrets) {
      const held =
        secret.name === tlsKeyCredential
          ? 'its TLS key'
          : secret.name === tlsCertificateCredential
            ? 'its TLS certificate'
            : secret.name === upstreamProxyPasswordCredential
              ? "`upstreamProxy`'s password"
              : undefined
      if (held === undefined) continue
      return yield* bad(
        `${fileOf(secret)}: \`secrets.${secret.name}\` takes the name the broker holds ${held} under, and a name holds one value. Rename the secret.`,
      )
    }
    return secrets
  })

/** What either layer says about one model server, and the projects the user layer gives it to. */
interface ServerEntry {
  readonly body: Omit<ModelServerDeclaration, 'layer' | 'name'>
  readonly projects: readonly string[]
}

/**
 * One layer's `modelServers`: a port on this machine's loopback each, where
 * the key is read from for a server that wants one, and the models a call may
 * name, for a server that would load any model it is asked for. The address is
 * not a setting, so nothing written here can send a request off this machine.
 */
const readServers = (
  where: string,
  layer: 'project' | 'user',
  raw: unknown,
): Result.Result<ReadonlyMap<string, ServerEntry>, ConfigError> =>
  Result.gen(function* () {
    const entries = asRecord(raw)
    if (entries === undefined) {
      return yield* bad(
        `${where}: \`modelServers\` names the model servers on this machine, so it is an attribute set — \`modelServers.NAME = { port = 8080; };\`.`,
      )
    }
    const servers = new Map<string, ServerEntry>()
    for (const name of Object.keys(entries)) {
      const setting = `modelServers.${name}`
      if (!isModelServerName(name)) {
        return yield* bad(
          `${where}: \`${name}\` is not a usable model server name. Use lowercase letters, digits and \`-\`, starting with a letter or digit: the guest reaches the server at a URL with its name in it.`,
        )
      }
      const entry = asRecord(entries[name])
      if (entry === undefined) {
        return yield* bad(
          `${where}: \`${setting}\` must be an attribute set, as in \`{ port = 8080; }\`.`,
        )
      }
      for (const key of Object.keys(entry)) {
        if (
          key === 'port' ||
          key === 'key' ||
          key === 'models' ||
          (key === 'projects' && layer === 'user')
        ) {
          continue
        }
        return yield* bad(
          key === 'projects'
            ? `${where}: \`${setting}.projects\` is for a model server the user layer gives to several projects. One declared here is this project's alone, so leave it out.`
            : `${where}: \`${setting}.${key}\` is not a setting. A model server takes \`port\`${layer === 'user' ? ', `projects`' : ''}, \`models\` and, for one that wants a key, \`key\`. It is always reached on this machine's loopback, so there is no address to set.`,
        )
      }
      const port = entry['port']
      if (!isTcpPort(port)) {
        return yield* bad(
          `${where}: \`${setting}.port\` must be the port the server listens on at 127.0.0.1, from 1 to 65535, not ${JSON.stringify(port)}.`,
        )
      }
      const key =
        'key' in entry ? yield* readSource(where, `${setting}.key`, entry['key']) : undefined
      const models =
        'models' in entry
          ? yield* readModels(where, `${setting}.models`, entry['models'])
          : undefined
      servers.set(name, {
        body: {
          ...(key === undefined ? {} : { key }),
          ...(models === undefined ? {} : { models }),
          port,
        },
        projects: layer === 'user' ? yield* readProjects(where, setting, entry['projects']) : [],
      })
    }
    return servers
  })

/**
 * The models a call to a model server may name: a list of at least one, since
 * a list of none would refuse every call while reading as a limit, and each a
 * name the server knows a model by, which the broker compares exactly.
 */
const readModels = (
  where: string,
  setting: string,
  raw: unknown,
): Result.Result<readonly string[], ConfigError> =>
  Array.isArray(raw) && raw.length === 0
    ? bad(
        `${where}: \`${setting}\` lists no model, which would refuse every call. List the models a call may name, as the server names them, or leave \`models\` out to allow any.`,
      )
    : readStringList(where, setting, raw)

/**
 * Which model servers this project's broker may call: the ones its own layer
 * declares, and the ones the user layer declares and lists this project in.
 */
const composeModelServers = (
  userValues: Record<string, unknown>,
  userPath: string,
  project: ProjectPolicy | undefined,
): Result.Result<readonly ModelServerDeclaration[], ConfigError> =>
  Result.gen(function* () {
    const fromUser =
      'modelServers' in userValues
        ? yield* readServers(userPath, 'user', userValues['modelServers'])
        : new Map<string, ServerEntry>()
    if (project === undefined) return []

    const own =
      'modelServers' in project.values
        ? yield* readServers(project.path, 'project', project.values['modelServers'])
        : new Map<string, ServerEntry>()

    const listsThis = listing(project)
    const servers: Array<ModelServerDeclaration> = []
    for (const [name, { body, projects }] of fromUser) {
      if (!projects.some(listsThis)) continue
      if (own.has(name)) {
        return yield* bad(
          `${project.path}: \`modelServers.${name}\` is declared here, and ${userPath} gives this project a \`${name}\` too. A name reaches one server, so keep one: remove this project from \`modelServers.${name}.projects\` there, or the declaration here.`,
        )
      }
      servers.push({ ...body, layer: 'user', name })
    }
    for (const [name, { body }] of own) servers.push({ ...body, layer: 'project', name })
    return servers
  })

const checkKeys = (
  layer: 'project' | 'user',
  source: PolicyLayer,
): Result.Result<void, ConfigError> => {
  for (const key of Object.keys(source.values)) {
    const gone = removed.get(key)
    if (gone !== undefined) {
      return bad(`${source.path}: \`${key}\` is no longer a setting: ${gone(source.values)}`)
    }
    const scope = settings.get(key)
    if (scope === undefined) {
      return bad(
        `${source.path}: unknown policy setting \`${key}\`. This layer may set: ${allowedIn(layer)}.`,
      )
    }
    if (scope === 'project' && layer === 'user') {
      return bad(
        `${source.path}: \`${key}\` is a project's own, so it belongs in that project's \`${POLICY}\`.`,
      )
    }
  }
  return Result.succeed(undefined)
}

/**
 * One layer's `upstreamProxy`: `undefined` where it sets none, `null` for
 * `null`, which in a project means direct whatever the user layer's is, or
 * the proxy. A URL as a string, or an attribute set with the URL and, for a
 * proxy that authenticates, the user name and where the password is read from:
 * never the password itself, nor any credential in the URL, since the user
 * layer is in the store and the URL on the broker's command line, both of
 * which every user on the machine can read.
 */
const readUpstreamProxy = (
  layer: PolicyLayer | undefined,
  which: 'project' | 'user',
): Result.Result<UpstreamProxySetting | null | undefined, ConfigError> =>
  Result.gen(function* () {
    if (layer === undefined || !('upstreamProxy' in layer.values)) return undefined
    const raw = layer.values['upstreamProxy']
    if (raw === null) return null
    const where = layer.path
    const shape = `\`upstreamProxy\` must be a proxy's URL, such as "http://proxy.example:3128", or, for one that authenticates, \`{ url = "…"; user = "…"; password = { command = [ "…" ]; }; }\`${which === 'project' ? ', or `null` to connect directly' : ''}, not ${JSON.stringify(raw)}.`
    const entry = typeof raw === 'string' ? { url: raw } : asRecord(raw)
    if (entry === undefined || Array.isArray(raw)) return yield* bad(`${where}: ${shape}`)
    for (const key of Object.keys(entry)) {
      if (key === 'url' || key === 'user' || key === 'password') continue
      return yield* bad(
        `${where}: \`upstreamProxy.${key}\` is not a setting. An upstream proxy takes \`url\` and, for one that authenticates, \`user\` and \`password\`.`,
      )
    }
    if (typeof entry['url'] !== 'string') return yield* bad(`${where}: ${shape}`)
    const read = readProxyUrl(entry['url'])
    if ('message' in read) {
      return yield* bad(`${where}: \`upstreamProxy\` ${read.message}.`)
    }
    if ('user' in entry !== 'password' in entry) {
      return yield* bad(
        `${where}: \`upstreamProxy\` sets \`${'user' in entry ? 'user' : 'password'}\` without \`${'user' in entry ? 'password' : 'user'}\`. A proxy that authenticates takes both: the user name, and where its password is read from.`,
      )
    }
    if (!('user' in entry)) return { password: undefined, proxy: read }
    const user = entry['user']
    if (typeof user !== 'string') {
      return yield* bad(
        `${where}: \`upstreamProxy.user\` must be a string, not ${JSON.stringify(user)}.`,
      )
    }
    const problem = proxyUserProblem(user)
    if (problem !== undefined) {
      return yield* bad(`${where}: \`upstreamProxy.user\` ${problem}.`)
    }
    const source = yield* readSource(where, 'upstreamProxy.password', entry['password'])
    return { password: { layer: which, source }, proxy: { ...read, user } }
  })

/**
 * Compose the layers into the policy a VM is launched with, or say why they
 * cannot be composed.
 *
 * Pure, so every diagnostic is asserted rather than eyeballed — which matters
 * more here than anywhere else in the tool, because a policy that composed to
 * something other than what was written is the failure this whole split exists
 * to prevent, and the only evidence a user gets is the message.
 *
 * Policy is composed on the host, not in Nix, for two reasons. The diagnostics
 * are the feature: a conflict between the layers has to name both files and say
 * which way to resolve it, and a Nix `throw` from inside a module evaluation
 * cannot. And the host needs the effective policy anyway — it decides what the
 * broker allows, and the generated flake records what was launched.
 */
export const compose = (layers: Layers): Result.Result<Composed, ConfigError> =>
  Result.gen(function* () {
    const user = layers.user
    const project = layers.project
    if (user !== undefined) yield* checkKeys('user', user)
    if (project !== undefined) yield* checkKeys('project', project)

    const userValues = user?.values ?? {}
    const userPath = user?.path ?? layers.userPolicyName

    // A project's size replaces the user layer's. Both are read whichever one
    // decides, so a bad user default is reported in every project, not only in
    // the ones that leave it in place.
    const sized = (key: 'brokerMem' | 'disk' | 'mem' | 'vcpu') =>
      Result.gen(function* () {
        const fallback = yield* readSize(user, key)
        return (yield* readSize(project, key)) ?? fallback
      })
    const vcpu = (yield* sized('vcpu')) ?? coreDefaults.vcpu
    const mem = (yield* sized('mem')) ?? coreDefaults.mem
    const brokerMem = (yield* sized('brokerMem')) ?? coreDefaults.brokerMem
    const disk = (yield* sized('disk')) ?? coreDefaults.disk

    // A project's proxy replaces the user layer's, and its `null` is direct.
    // Both are read whichever decides, as a size is.
    const userProxy = yield* readUpstreamProxy(user, 'user')
    const projectProxy = yield* readUpstreamProxy(project, 'project')
    const upstreamProxy =
      (projectProxy === undefined ? userProxy : projectProxy) ?? coreDefaults.upstreamProxy

    // igloo's lists of sites, beneath the user layer's, which replace one of
    // the same name, as a profile is replaced: a mirror in place of a
    // registry. Then a project's, which replace nothing, so that a list the
    // user layer names for every project means the same in each. Every list a
    // layer defines is expanded, used or not, so a bad one is reported in
    // every project rather than only in those that name it.
    const sitesIn = (where: string, values: Record<string, unknown>) =>
      'sites' in values
        ? Result.mapError(
            Sites.read(where, values['sites']),
            message => new ConfigError({ message }),
          )
        : Result.succeed<Sites.Lists>(new Map())
    const expanded = (where: string, entries: readonly string[], key: string, lists: Sites.Lists) =>
      Result.mapError(
        Sites.expand(where, key, entries, lists),
        message => new ConfigError({ message }),
      )
    const userSites = yield* sitesIn(userPath, userValues)
    const sitesForUser = new Map([...layers.iglooSites, ...userSites])
    for (const name of userSites.keys()) {
      yield* expanded(userPath, [`@${name}`], `sites.${name}`, sitesForUser)
    }
    const projectSites =
      project === undefined
        ? new Map<string, readonly string[]>()
        : yield* sitesIn(project.path, project.values)
    for (const name of projectSites.keys()) {
      if (project === undefined || !sitesForUser.has(name)) continue
      return yield* bad(
        `${project.path}: \`sites.${name}\` is ${userSites.has(name) ? `defined in ${userPath}` : "one of igloo's"} already. A project may define lists of its own and replace none, so that \`@${name}\` means the same in every project. Give this one another name.`,
      )
    }
    const sitesForProject = new Map([...sitesForUser, ...projectSites])
    if (project !== undefined) {
      for (const name of projectSites.keys()) {
        yield* expanded(project.path, [`@${name}`], `sites.${name}`, sitesForProject)
      }
    }

    // A project's `network` replaces the user layer's, as a size does, and a
    // list is replaced whole rather than merged: what a project reaches is read
    // in one file. Both are read whichever decides, as a size is, and each
    // names the lists its own layer may: the user layer's network cannot name
    // a project's list.
    const networkIn = (where: string, raw: unknown, lists: Sites.Lists) =>
      Result.gen(function* () {
        const read = yield* readNetwork(where, raw)
        return typeof read === 'string' ? read : yield* expanded(where, read, 'network', lists)
      })
    const preferred =
      'network' in userValues
        ? yield* networkIn(userPath, userValues['network'], sitesForUser)
        : undefined
    const requested =
      project === undefined || !('network' in project.values)
        ? undefined
        : yield* networkIn(project.path, project.values['network'], sitesForProject)
    const chosen = requested ?? preferred
    const network = chosen ?? coreDefaults.network
    const decidedIn =
      requested !== undefined || preferred === undefined ? (project?.path ?? userPath) : userPath

    const projectPolicy =
      project === undefined || layers.projectRoot === undefined
        ? undefined
        : {
            aliases: layers.projectAliases,
            path: project.path,
            root: layers.projectRoot,
            values: project.values,
          }
    // igloo's profiles, beneath the user layer's, which replace one of the
    // same name: it is the user's machine. Then a project's, for itself alone,
    // which replace nothing, so that a credential the user layer shares cannot
    // have its rules changed from a project's file.
    const definedIn = (where: string, values: Record<string, unknown>) =>
      'profiles' in values
        ? Result.mapError(
            Profiles.read(where, values['profiles']),
            message => new ConfigError({ message }),
          )
        : Result.succeed(new Map<string, Profiles.Profile>())
    const userProfiles = yield* definedIn(userPath, userValues)
    const projectProfiles =
      project === undefined
        ? new Map<string, Profiles.Profile>()
        : yield* definedIn(project.path, project.values)
    const defined = (by: Layer, from: ReadonlyMap<string, Profiles.Profile>) =>
      [...from].map(([name, profile]): [string, Defined] => [name, { by, profile }])
    const forUser = new Map([...defined('igloo', layers.igloo), ...defined('user', userProfiles)])
    for (const name of projectProfiles.keys()) {
      const taken = forUser.get(name)
      if (project === undefined || taken === undefined) continue
      return yield* bad(
        `${project.path}: \`profiles.${name}\` is ${taken.by === 'igloo' ? "one of igloo's" : `defined in ${userPath}`} already. A project may define profiles of its own and replace none, so that a credential the user layer shares cannot have its rules changed from a project's file. Give this one another name.`,
      )
    }
    const forProject = new Map([...forUser, ...defined('project', projectProfiles)])

    const secrets = yield* composeSecrets(userValues, userPath, projectPolicy, {
      project: { layer: 'project', profiles: forProject },
      user: { layer: 'user', profiles: forUser },
    })
    const modelServers = yield* composeModelServers(userValues, userPath, projectPolicy)

    // A model server's key is held beside the brokered credentials, under a
    // name of its own that a secret could also take.
    for (const server of modelServers) {
      if (server.key === undefined) continue
      const held = modelServerKeyName(server.name)
      if (secrets.some(secret => secret.name === held)) {
        return yield* bad(
          `${projectPolicy?.path ?? userPath}: \`secrets.${held}\` takes the name that \`modelServers.${server.name}.key\` is held under, and a name holds one value. Rename the secret.`,
        )
      }
    }

    // `none` is the broker offering nothing, so anything that would make it
    // offer something is a contradiction rather than a detail. Refused rather
    // than dropped: dropping it is how someone believes a VM can reach a
    // destination, or holds a credential, that it cannot.
    const where = project?.path ?? userPath
    const reachesNothing =
      chosen === undefined
        ? 'nothing sets `network`, and a VM reaches nothing until something does'
        : '`network = "none"` reaches nothing'
    const brokeredUnderNone = secrets.find(secret => secret.mode === 'broker')
    if (network === 'none' && brokeredUnderNone !== undefined) {
      return yield* bad(
        `${where}: ${brokeredUnderNone.name} is brokered, which reaches its upstream on this VM's behalf, but ${reachesNothing}. Use \`network = [ ];\` to reach only what its grant allows.`,
      )
    }
    const servedUnderNone = modelServers[0]
    if (network === 'none' && servedUnderNone !== undefined) {
      return yield* bad(
        `${where}: \`modelServers.${servedUnderNone.name}\` is reached through the broker, but ${reachesNothing}. Use \`network = [ ];\` to reach the model server and nothing else.`,
      )
    }

    // The default, which nobody chose: said, because the way someone finds it
    // out otherwise is a tool in the guest failing with a network error. Silent
    // for a `none` that was written.
    const unchosen =
      chosen === undefined && layers.projectRoot !== undefined
        ? [
            `this VM reaches no network, because nothing sets \`network\`. To let it reach any public site, add \`network = "internet";\` to ${projectLayer(layers.projectRoot).policy}, or to ${layers.userPolicyName} for every project; to let it reach only some, list them, as in \`network = [ "pypi.org" "files.pythonhosted.org" ];\`. \`network = "none";\` keeps it as it is, without this note`,
          ]
        : []

    // A VM with no grant and no site is `none` wearing another word, and the
    // way someone finds that out otherwise is a build that works and an agent
    // that cannot reach anything.
    const quiet =
      Array.isArray(network) &&
      network.length === 0 &&
      secrets.every(secret => secret.mode !== 'broker') &&
      modelServers.length === 0
        ? [
            `${decidedIn}: \`network = [ ]\` with no brokered credential and no model server reaches nothing at all, which is what \`"none"\` says more plainly`,
          ]
        : []

    // The project's alone, and nothing bounds it: the file that declares a port
    // is already outside the workspace, so it is written by the same person the
    // port is published to.
    const ports =
      project === undefined || !('ports' in project.values)
        ? []
        : yield* readPorts(project.path, 'ports', project.values['ports'])

    // The project's alone, as a port is: what its guest may read of this
    // machine is decided beside the project, by whoever owns both.
    const context =
      project === undefined || !('context' in project.values)
        ? []
        : yield* readContext(project.path, project.values['context'])

    return {
      notes: [...unchosen, ...quiet],
      policy: {
        brokerMem,
        context,
        disk,
        mem,
        modelServers,
        network,
        ports,
        secrets,
        tunnel: network === 'internet' ? 'any' : network === 'none' ? [] : network,
        upstreamProxy,
        vcpu,
      },
      profiles: new Map([...forProject].map(([name, { profile }]) => [name, profile])),
    }
  })

/**
 * What `nix eval --json` prints for the expression below: one entry per policy
 * file that exists. Nothing is known about a layer's own keys here — validating
 * them is `checkKeys`' job, which can say where a setting belongs rather than only
 * that it does not fit.
 */
const Evaluated = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

/**
 * One layer's settings, or `undefined` if it is not an attribute set. Rebuilt
 * entry by entry rather than asserted into shape, so that an array or a string
 * from a mistyped policy file is caught here and not by a reader further on.
 */
const asValues = (value: unknown): Record<string, unknown> | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const values: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    values[key] = Reflect.get(value, key)
  }
  return values
}

/**
 * Evaluate the policy files that exist, in one `nix eval`.
 *
 * nix's stderr is inherited rather than captured: a syntax error in a policy file
 * is already the best available message, and reprinting a captured copy of it
 * would only bury it. Nothing is evaluated when neither file exists, so a project
 * with no configuration pays nothing for this.
 */
const readPolicyFiles = Effect.fnUntraced(function* (
  bins: Binaries,
  files: { readonly project: string | undefined; readonly user: string | undefined },
) {
  // Only the files that exist are named: naming an absent one fails the whole
  // evaluation, which would take the layer that does exist with it.
  const parts: Array<string> = []
  if (files.user !== undefined) parts.push(`user = import "${nixString(files.user)}";`)
  if (files.project !== undefined) parts.push(`project = import "${nixString(files.project)}";`)
  if (parts.length === 0) return { project: undefined, user: undefined }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const existing = [files.user, files.project].filter(file => file !== undefined)
  const named = existing.join(' and ')
  // A project's policy file is Nix too, and may be one someone handed over, so
  // it is read under the same confinement as the content layers: the files
  // themselves and the store, and nothing fetched.
  const allowance = { paths: yield* Evaluation.readable(existing), flakes: [], uris: [] }
  const raw = yield* Evaluation.command(bins, allowance, [
    'eval',
    '--json',
    '--expr',
    `{ ${parts.join(' ')} }`,
  ]).pipe(
    Effect.flatMap(command => spawner.string(command)),
    Effect.scoped,
    Effect.orElseSucceed(() => ''),
  )

  const parsed = yield* Schema.decodeEffect(Evaluated)(raw).pipe(
    Effect.mapError(
      () =>
        new ConfigError({
          message: `cannot read ${named}: \`nix eval\` returned nothing usable — its own error is above. A policy file must evaluate to an attribute set of settings, not to a function or a NixOS module, and may read nothing on the host but itself and the store.`,
        }),
    ),
  )

  const layer = Effect.fnUntraced(function* (name: 'project' | 'user', file: string | undefined) {
    if (file === undefined) return undefined
    const values = asValues(parsed[name])
    if (values === undefined) {
      return yield* new ConfigError({
        message: `${file}: a policy file must be an attribute set of settings, e.g. \`{ network = "none"; }\`.`,
      })
    }
    return { path: file, values }
  })

  return { project: yield* layer('project', files.project), user: yield* layer('user', files.user) }
})

/**
 * The entries in the user layer's `projects` lists that name `root` by another
 * path — the same directory reached through a symlink, most likely.
 *
 * A project is identified by its canonical root, but a configuration names it
 * however its author reaches it. Nothing on the project's side asks for a
 * credential the user layer gives it, so a spelling that missed would deliver
 * nothing and say nothing.
 */
const aliasesOf = Effect.fnUntraced(function* (
  userValues: Record<string, unknown> | undefined,
  root: string | undefined,
) {
  if (userValues === undefined || root === undefined) return []
  const fs = yield* FileSystem.FileSystem
  const listed = new Set<string>()
  for (const entry of Object.values(asRecord(userValues['secrets']) ?? {})) {
    const projects: unknown = asRecord(entry)?.['projects']
    if (!Array.isArray(projects)) continue
    for (const project of projects as readonly unknown[]) {
      if (typeof project === 'string' && project !== root && path.isAbsolute(project)) {
        listed.add(project)
      }
    }
  }
  const aliases: Array<string> = []
  for (const project of listed) {
    const real = yield* fs.realPath(project).pipe(Effect.orElseSucceed(() => undefined))
    if (real === root) aliases.push(project)
  }
  return aliases
})

const note = (message: string): Effect.Effect<void> =>
  Effect.sync(() => process.stderr.write(`igloo: ${message}\n`))

/**
 * What the workspace may and may not hold, checked before anything is read.
 *
 * A policy file there is **refused**: honouring it would let the sandbox widen its
 * own boundary, and ignoring it is the trap the split creates — a network mode
 * written in the wrong file, nothing happening, and the author believing it took.
 *
 * A content file there is only noted, because content from the workspace is
 * legitimate; it just has to be imported from the project layer rather than picked
 * up automatically, or the VM's contents would be decided by a file the VM itself
 * can edit.
 */
const auditWorkspace = Effect.fnUntraced(function* (
  workspaceDir: string,
  projectFiles: LayerFiles,
) {
  const fs = yield* FileSystem.FileSystem
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))

  const stray = path.join(workspaceDir, POLICY)
  if (yield* exists(stray)) {
    return yield* new ConfigError({
      message: `${stray} is in the workspace, which the guest can write, so policy may not come from there. Move it to ${projectFiles.policy}.`,
    })
  }
  const unread = path.join(workspaceDir, CONTENT)
  if (yield* exists(unread)) {
    yield* note(
      `${unread} is not read; import it from ${projectFiles.content} if you meant to use it`,
    )
  }
})

/**
 * Find the layers, read them, and compose them.
 *
 * `userLayerDir` is `undefined` for no user layer, and `project` for a command
 * that runs outside a project.
 *
 * Each content module comes back with the name a message gives it, beside the
 * file the build imports.
 */
export const resolve = Effect.fn('Config.resolve')(function* (
  bins: Binaries,
  input: {
    /** The profiles igloo ships (`Profiles.shipped`). */
    readonly igloo: ReadonlyMap<string, Profiles.Profile>
    /** The lists of sites igloo ships (`Sites.shipped`). */
    readonly iglooSites: Sites.Lists
    readonly project: { readonly root: string; readonly workspaceDir: string } | undefined
    readonly userLayerDir: string | undefined
  },
) {
  const fs = yield* FileSystem.FileSystem
  const present = (file: string) =>
    fs.exists(file).pipe(
      Effect.orElseSucceed(() => false),
      Effect.map(yes => (yes ? file : undefined)),
    )

  // Named explicitly, so a directory that is not there is a mistake rather than
  // a user with no layer: every VM would start without the agents it declares.
  if (input.userLayerDir !== undefined && (yield* present(input.userLayerDir)) === undefined) {
    return yield* new ConfigError({
      message: `IGLOO_USER_LAYER names ${input.userLayerDir}, which does not exist. Run the \`igloo\` that home-manager installs, which sets it, or unset it for no user layer.`,
    })
  }
  const userFiles = input.userLayerDir === undefined ? undefined : userLayer(input.userLayerDir)
  const userNames = userLayerNames(input.userLayerDir)
  const projectFiles = input.project === undefined ? undefined : projectLayer(input.project.root)
  if (input.project !== undefined && projectFiles !== undefined) {
    yield* auditWorkspace(input.project.workspaceDir, projectFiles)
  }

  const policyFiles = {
    project: projectFiles === undefined ? undefined : yield* present(projectFiles.policy),
    user: userFiles === undefined ? undefined : yield* present(userFiles.policy),
  }
  const layers = yield* readPolicyFiles(bins, policyFiles)
  const { notes, policy, profiles } = yield* Effect.fromResult(
    compose({
      igloo: input.igloo,
      iglooSites: input.iglooSites,
      project: layers.project,
      projectAliases: yield* aliasesOf(layers.user?.values, input.project?.root),
      projectRoot: input.project?.root,
      user: layers.user === undefined ? undefined : { ...layers.user, path: userNames.policy },
      userPolicyName: userNames.policy,
    }),
  )
  for (const message of notes) yield* note(message)

  // User first, so a project's module overrides it by ordinary module semantics
  // rather than by anything igloo invented.
  const content: Array<{ readonly file: string; readonly name: string }> = []
  const candidates = [
    ...(userFiles === undefined ? [] : [{ file: userFiles.content, name: userNames.content }]),
    ...(projectFiles === undefined
      ? []
      : [{ file: projectFiles.content, name: projectFiles.content }]),
  ]
  for (const candidate of candidates) {
    if ((yield* present(candidate.file)) !== undefined) content.push(candidate)
  }

  return { content, policy, profiles }
})
