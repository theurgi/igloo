import type * as Secrets from './Secrets.ts'
import type * as Virtiofs from './Virtiofs.ts'

import * as path from 'node:path'

import * as Broker from './broker.ts'
import * as Config from './Config.ts'
import * as Flake from './Flake.ts'
import * as LaunchInputs from './LaunchInputs.ts'
import * as Vm from './Vm.ts'

/** What a VM's launch depends on besides its configuration: the host's facts about its project. */
export interface Facts {
  readonly iglooFlakePath: string
  readonly cid: number
  /**
   * The folders the policy names in `context`, resolved through links and
   * checked (`Project.resolveContext`), in the policy's order.
   */
  readonly context: readonly { readonly name: string; readonly source: string }[]
  readonly diskImage: string
  readonly homeDir: string
  readonly label: string
  /** The public half of the key the host connects with, authorized in the guest. */
  readonly publicKey: string
  readonly root: string
  readonly runtimeDir: string
  /**
   * The certificate authority the guest trusts for the names the broker
   * answers, as PEM, or `undefined` for a VM whose broker answers none.
   */
  readonly tlsAuthority: string | undefined
  readonly userLayerDir: string | undefined
  readonly workspaceDir: string
}

/** What a project's resolved configuration means for its VM. */
export interface Plan {
  /** Whether the VM gets a broker, and with it the tether. */
  readonly broker: boolean
  readonly brokered: readonly Secrets.Delivery[]
  readonly credentials: readonly Secrets.Delivery[]
  readonly grants: readonly Broker.Grant[]
  /**
   * The broker's grants and memory bound, the disk's size, where the tunnel
   * may go and the published ports, as the text the drift report hashes.
   */
  readonly hostSide: string
  readonly runner: Flake.RunnerSpec
  /**
   * The shares the runner has to declare beside the store's, as the launch
   * serves them: the runner's `shares`, each with whether it is read-only.
   */
  readonly shares: readonly Virtiofs.Expected[]
  /**
   * The upstream proxy and the user it authenticates as, as the text the drift
   * report hashes, or `undefined` for a VM whose broker has none, or that has
   * no broker. Apart from `hostSide`, so that a VM with none records what it
   * did before there was the setting.
   */
  readonly upstreamProxy: string | undefined
}

/**
 * What a project's broker is granted: one grant per brokered credential, and
 * one per model server, its key held under a name of its own. A profile grant
 * is sent what the broker reads of it and no more: its hosts, each with how
 * the key is sent there, its options, the chosen sets' rules and the `deny`
 * rules there; and, for a profile with a repository, what one is and the sets
 * each repository listed chose.
 */
export const grantsOf = (policy: Config.Policy): readonly Broker.Grant[] => [
  ...policy.secrets.flatMap((secret): readonly Broker.Grant[] => {
    if (secret.mode !== 'broker') return []
    const { hosts, profile, repos, repository } = secret.grant
    return [
      {
        credential: secret.name,
        hosts,
        profile,
        ...(repository === undefined ? {} : { repos: repos ?? {}, repository }),
      },
    ]
  }),
  ...policy.modelServers.map(server => ({
    ...(server.key === undefined ? {} : { credential: Config.modelServerKeyName(server.name) }),
    ...(server.models === undefined ? {} : { models: server.models }),
    name: server.name,
    port: server.port,
    profile: 'model-server' as const,
  })),
]

/**
 * Decide, from the composed layers and the host's facts, where each credential
 * goes, what the broker is granted, what the guest's environment says about
 * it, and the arguments the runner is built with.
 */
export const fromConfig = (
  config: {
    readonly content: readonly { readonly file: string; readonly name: string }[]
    readonly policy: Config.Policy
  },
  facts: Facts,
): Plan => {
  // The value never enters these records — only the path whoever reads it will
  // read it from, which is on the runtime tmpfs and is filled in on the launch
  // path itself. The two differ in exactly that reader: QEMU's `fw_cfg` puts a
  // delivered credential inside the guest, while a brokered one is loaded by
  // systemd into a host process the guest can only send requests to.
  //
  // A command source runs in the directory of the layer that declared it. With
  // no user layer nothing declares one there; `/` stands in as a directory the
  // guest cannot write.
  const cwdFor = (declared: { readonly layer: 'project' | 'user' }) =>
    declared.layer === 'project' ? facts.root : (facts.userLayerDir ?? '/')
  const credentials = config.policy.secrets
    .filter(secret => secret.mode === 'deliver')
    .map(secret => ({
      cwd: cwdFor(secret),
      hostPath: path.join(facts.runtimeDir, 'credentials', secret.name),
      name: secret.name,
      source: secret.source,
    }))
  const toBroker = config.policy.secrets.filter(secret => secret.mode === 'broker')
  const servers = config.policy.modelServers
  const grants = grantsOf(config.policy)
  const tunnel = config.policy.tunnel
  // A broker exists for a project that holds a grant, a credential's or a
  // model server's, or that has somewhere to tunnel to, and for no other. The
  // tether is started with it, because it is the only route to it — so a VM
  // with neither gets neither. No guest has a network card, so that is also
  // the whole of its egress.
  const broker = grants.length > 0 || Broker.tunnels(tunnel)
  // The proxy's password is the broker's, so a VM with no broker fetches none.
  const proxyPassword = broker ? config.policy.upstreamProxy?.password : undefined
  // A model server's key is fetched and held as a brokered credential is,
  // under a name of its own, and so is the upstream proxy's password.
  const brokered = [
    ...toBroker.map(secret => ({ name: secret.name, secret })),
    ...servers.flatMap(server =>
      server.key === undefined
        ? []
        : [
            {
              name: Config.modelServerKeyName(server.name),
              secret: { layer: server.layer, source: server.key },
            },
          ],
    ),
    ...(proxyPassword === undefined
      ? []
      : [{ name: Broker.upstreamProxyPasswordCredential, secret: proxyPassword }]),
  ].map(({ name, secret }) => ({
    cwd: cwdFor(secret),
    hostPath: path.join(facts.runtimeDir, 'broker-credentials', name),
    name,
    source: secret.source,
  }))
  // The hosts the guest's git reaches the broker at: each at which a grant
  // has git's reader. A host is one grant's, so each is named once.
  const gitHosts = grants
    .filter(Broker.isProfileGrant)
    .flatMap(grant =>
      Object.entries(grant.hosts)
        .filter(([, at]) => at.allow.some(rule => 'git' in rule))
        .map(([host]) => host),
    )
    .toSorted()
  // Every profile granted names the variables its clients read a key from,
  // each set to the placeholder: the broker sets the real one.
  const placeholders = Object.fromEntries(
    config.policy.secrets.flatMap(secret =>
      secret.mode === 'broker' && 'placeholders' in secret.grant
        ? secret.grant.placeholders.map(name => [name, Broker.guestPlaceholderKey])
        : [],
    ),
  )
  const answered = Broker.tlsNames(grants).length > 0
  const brokerEnv = {
    ...placeholders,
    // Both spellings, because half the ecosystem reads one and half the other,
    // and `NODE_USE_ENV_PROXY` because Node's own `fetch` ignores the variables
    // without it — which is most of what an agent's tooling is built on. Set
    // for a name the broker answers as well as for a destination, since the
    // tunnel is how a client reaches both.
    //
    // `NO_PROXY` keeps loopback direct. Some clients send a plain `http://`
    // loopback URL to the proxy as well, which refuses anything but `CONNECT`,
    // and loopback is where the broker's own port and every server the guest
    // runs for itself — a local MCP server, say — are listening.
    ...(!Broker.runsTunnel(grants, tunnel)
      ? {}
      : {
          HTTPS_PROXY: `http://127.0.0.1:${String(Vm.proxyGuestPort)}`,
          https_proxy: `http://127.0.0.1:${String(Vm.proxyGuestPort)}`,
          NODE_USE_ENV_PROXY: '1',
          NO_PROXY: '127.0.0.1,localhost,::1',
          no_proxy: '127.0.0.1,localhost,::1',
        }),
    // Some runtimes verify against authorities of their own rather than the
    // system's, which is where the guest trusts the broker's: Node and Bun add
    // the file `NODE_EXTRA_CA_CERTS` names to theirs, and Python's certifi
    // reads `NIX_SSL_CERT_FILE` in place of its own list.
    ...(answered
      ? {
          NIX_SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
          NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt',
        }
      : {}),
  }

  // The workspace and the home, which the guest writes, and each folder the
  // policy names in `context`, which it reads and cannot write.
  const shares = [
    { mountPoint: '/workspace', readOnly: false, source: facts.workspaceDir, tag: 'workspace' },
    { mountPoint: '/root', readOnly: false, source: facts.homeDir, tag: 'home' },
    ...facts.context.map(view => ({
      mountPoint: `/context/${view.name}`,
      readOnly: true,
      source: view.source,
      tag: `context-${view.name}`,
    })),
  ]

  const runner: Flake.RunnerSpec = {
    iglooFlakePath: facts.iglooFlakePath,
    brokerAuthority: answered ? facts.tlsAuthority : undefined,
    brokerEnv,
    contentModules: config.content.map(({ file }) => file),
    credentials: credentials.map(({ hostPath, name }) => ({ hostPath, name })),
    disk: config.policy.disk === undefined ? undefined : { image: facts.diskImage },
    gitBroker: gitHosts.length === 0 ? undefined : { hosts: gitHosts },
    hostName: Flake.hostNameFrom(facts.label),
    mem: config.policy.mem,
    shares: shares.map(({ mountPoint, source, tag }) => ({ mountPoint, source, tag })),
    sshAuthorizedKey: facts.publicKey,
    vcpu: config.policy.vcpu,
    // The CID has to reach the build and not just the connection: it is a
    // property of the guest's vsock device, so a runner built with one CID is
    // unreachable at another.
    vsockCid: facts.cid,
  }

  // None of these is a file, so they are hashed as values — rendered and sorted
  // rather than serialised, because a hash that moved when a key's insertion
  // order did would report a change nobody made, and a grant reordered in a
  // policy file is the same grant.
  const hostSide = [
    ...grants
      .map(grant =>
        Broker.isModelServerGrant(grant)
          ? `${grant.profile} ${grant.name} port=${String(grant.port)}${grant.credential === undefined ? '' : ` ${grant.credential}`}${grant.models === undefined ? '' : ` models=${JSON.stringify(grant.models.toSorted())}`}`
          : profileLine(grant),
      )
      .toSorted(),
    `brokerMem=${config.policy.brokerMem === undefined ? 'unbounded' : String(config.policy.brokerMem)}`,
    // The size is the host file's and no part of the runner, so it is here that
    // a change to it shows.
    `disk=${config.policy.disk === undefined ? 'none' : String(config.policy.disk)}`,
    `tunnel=${tunnel === 'any' ? 'any' : tunnel.toSorted().join(',')}`,
    `ports=${config.policy.ports
      .map(port => `${String(port.host)}:${String(port.guest)}`)
      .toSorted()
      .join(',')}`,
  ].join('\n')

  const proxy = broker ? config.policy.upstreamProxy?.proxy : undefined
  const upstreamProxy =
    proxy === undefined
      ? undefined
      : `${Broker.proxyUrl(proxy)}${proxy.user === undefined ? '' : ` user=${proxy.user}`}`

  return {
    broker,
    brokered,
    credentials,
    grants,
    hostSide,
    runner,
    shares: shares.map(({ readOnly, source, tag }) => ({ readOnly, source, tag })),
    upstreamProxy,
  }
}

/**
 * A profile grant as the drift report hashes it: its profile, credential, sets
 * and hosts, the repositories it lists with the sets each chose, and a hash of
 * every rule and host option the broker is sent, so that a profile whose rules
 * changed under a running VM shows as a change. Sorted throughout, since sets
 * chosen in another order, or a profile's rules written in one, are the same
 * grant.
 */
const profileLine = (grant: Broker.ProfileGrant): string => {
  const hosts = Object.keys(grant.hosts).toSorted()
  const sets = [
    ...new Set(Object.values(grant.hosts).flatMap(at => at.allow.map(rule => rule.set))),
  ].toSorted()
  const rules = hosts.map(host => {
    const at = grant.hosts[host]
    return {
      allow: (at?.allow ?? []).map(rule => JSON.stringify(rule)).toSorted(),
      deny: (at?.deny ?? []).map(rule => JSON.stringify(rule)).toSorted(),
      host,
      ...(at?.pages === undefined ? {} : { pages: at.pages }),
      ...(at?.redirects === undefined ? {} : { redirects: at.redirects }),
      send: at?.send ?? null,
    }
  })
  const repos = Object.entries(grant.repos ?? {})
    .map(([repo, chosen]) => `${repo}:${chosen.toSorted().join('+')}`)
    .toSorted()
  return `${grant.profile} ${grant.credential} sets=${sets.join(',')} hosts=${hosts.join(',')}${repos.length === 0 ? '' : ` repos=${repos.join(',')}`} rules=${LaunchInputs.digest(JSON.stringify(grant.repository === undefined ? rules : { repository: grant.repository, rules }))}`
}
