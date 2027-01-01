# Architecture

This is for someone deciding whether to trust igloo, or about to change it: the programs igloo is
made of, what each module in `src/` does, and the invariants igloo keeps, each with the code that
holds it. The README's [threat model](README.md#what-it-protects-against) says what igloo protects
against; this says how, and where to look.

The code is the authority. Every invariant below names the code that holds it so that it can be
checked there, and a claim here that the code does not bear out is a bug in one or the other.

## The programs

- **The CLI**, `igloo` (`src/index.ts`). TypeScript on Bun, written with Effect. The flake compiles
  it with `bun build --compile` and wraps it (`cli` in `nix/packages.nix`) with `IGLOO_FLAKE` set to
  the flake's own store path, `IGLOO_REVISION` to its commit when it has one, and an `IGLOO_*`
  variable naming each helper below, `IGLOO_PROFILES` the broker profiles it ships and `IGLOO_SITES`
  its lists of sites, so an installed igloo builds VMs from the store and runs the helpers and reads
  the profiles and lists it was built with. The home-manager module wraps it once more with
  `IGLOO_USER_LAYER`, the user layer it builds into the store. The CLI runs on the host as the user,
  starts a VM's units, and exits; the VM does not depend on it afterwards.
- **The runner flake**, one per project (`.igloo/runner/flake.nix`, written by `Flake.render`). It
  takes igloo's flake as a `path:` input and calls `lib.mkRunner`, with the composed policy as
  arguments and the content layers as `contentModules`. `mkRunner` (`nix/runner.nix`) evaluates the
  guest's NixOS system and builds its runner with microvm.nix: `bin/microvm-run` is QEMU's command
  line, and `share/microvm/virtiofs/<tag>/` describes the shares.
- **The broker**, `igloo-broker` (`src/broker.ts`). One process per VM that holds a grant or has a
  tunnel destination. It holds that VM's credentials, serves brokered requests on one Unix socket
  and an HTTPS tunnel on another, and constructs every upstream request itself. For the hosts its
  profile grants reach, it answers TLS on a third socket, which the tunnel hands those connections
  to. What a profile grant allows is data it is sent, never code it runs: its code is for protocols,
  git's smart HTTP, GraphQL and MCP, for what a repository is, and for holding a model server to the
  models its grant lists. With an upstream proxy in the policy, every connection it makes but a
  model server's goes through that proxy. Its own socket also answers the guest, at
  `/igloo/refused`, with its most recent refusals, held in memory: each is only what the guest sent
  and the reason it was refused (`Refusals`). The guest core's `igloo-refused`
  (`nix/igloo-refused.sh`) prints them, and an interactive shell's prompt
  (`nix/igloo-refused-prompt.sh`) those since the last. It is packaged from that one file and Bun,
  and imports nothing: not Effect, and nothing else in `src/`.
- **`igloo-landlock`** (`src/landlock.c`). Runs a command under a Landlock ruleset: TCP connections
  only to the ports named, TCP binds only on the ports named, no abstract Unix socket, and, given
  paths, reads and writes only beneath them; and under a seccomp filter that refuses the sockets
  Landlock does not govern. The broker and the published ports run under it, and so does nix
  whenever it evaluates a layer or a policy file.
- **`igloo-store-view`** (`src/store-view.c`). Runs a command in a user and mount namespace whose
  `/nix/store` holds only the store paths listed. The store's virtio-fs daemon runs under it.

The CLI also runs programs igloo did not write: `nix`; `systemd-run` and `systemctl`, against the
user's systemd manager; QEMU, through the runner's `microvm-run`; `virtiofsd`, one per share; `ssh`,
reaching the guest's sshd over vsock through systemd's `systemd-ssh-proxy`; `ssh-keygen` and
`openssl`, for the keys a project keeps.

## A running VM

A VM is a set of transient systemd user units in one slice, `igloo-<id>.slice`, where `<id>` is
`<label>-<cid in hex>` and the label is the project directory's name.

| Unit                         | Runs                                                                                                                 | Confinement                                   | Started                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------- |
| `igloo-<id>-virtiofsd-<tag>` | `virtiofsd` for one share: `ro-store`, `workspace`, `home` or `context-<name>`; the store's under `igloo-store-view` | virtiofsd's own sandbox, `Systemd.FileServer` | always                              |
| `igloo-<id>-qemu`            | the runner's `bin/microvm-run`                                                                                       | `Systemd.Hypervisor`                          | always                              |
| `igloo-<id>-broker`          | `igloo-broker`, under `igloo-landlock`                                                                               | `Systemd.CredentialHolder`                    | when the VM has a grant or a tunnel |
| `igloo-<id>-tether`          | `ssh -R`: the guest's `127.0.0.1:3128` to the broker's socket, and `:3129` to the tunnel's                           | `Systemd.Forwarder`, a network of its own     | with the broker                     |
| `igloo-<id>-ports`           | `ssh -L`: each published port, from the host's `127.0.0.1` to the guest's; under `igloo-landlock`                    | `Systemd.Forwarder`, the host's network       | when the project publishes ports    |

Each unit's environment is what its launch gives it, `PATH` and a forward's `SHELL`, and the
variables systemd sets for it, such as `CREDENTIALS_DIRECTORY`. None of the user manager's reaches
it: `Systemd.start` reads the names the manager holds and has the unit unset them.

In the project, which is on disk:

- `.igloo/project.json`, the marker that makes a directory a project.
- `igloo.nix` and `igloo-policy.nix`, the project's layer: content and policy.
- `workspace/`, the guest's `/workspace`, and `.igloo/home/`, the guest's `/root`.
- `.igloo/disk.img`, for a project whose policy sets `disk`: the guest's disk, a sparse file igloo
  creates and lengthens (`Vm.ensureDisk`) and the guest formats and mounts at `/persist`.
- `.igloo/ssh/id`, the key the host reaches the guest with. Its public half is built into the guest.
- `.igloo/tls/`, for a project whose broker answers a name: `certificate.pem` and `key.pem`, what
  the broker answers with, and `authority.pem`, the authority that issued them, which the guest
  trusts. The authority's own key is deleted once it has signed.
- `.igloo/runner/flake.nix`, the runner flake, and `.igloo/runners/current`, the gc-root that keeps
  the built runner. `.igloo/runners/inputs/<input>` keeps the source of each input igloo's
  `flake.lock` pins that the evaluation read, so a collection between launches leaves the next one
  nothing to download. Its store path is computed from the lock's hash (`Evaluation.lockedSources`).
  Neither name matches a pattern `nh clean` deletes roots by.
- `.igloo/logs/<boot id>/` and `.igloo/logs/latest`, a record per launch, and
  `.igloo/launched-from.json`, what the running VM was launched from.

In `$XDG_RUNTIME_DIR/igloo/`, a tmpfs:

- `<id>/`, QEMU's working directory: the vhost-user sockets, QMP's `control.socket`, `store-paths`,
  and the credential values, `credentials/` for delivered ones and `broker-credentials/` for
  brokered ones.
- `<id>-broker/`, the broker's: `http.sock` for brokered requests, `proxy.sock` for the tunnel, and
  `tls.sock` for the names it answers.

## A launch

`igloo up`, and `igloo attach` before it opens a shell:

1. `Project.find` walks up from the working directory to the marker, refusing one inside another
   project's workspace or home. `Config.resolve` refuses a policy file in the workspace, reads the
   policy files in one confined `nix eval`, composes them (`Config.compose`) and lists the content
   layers that exist. `Project.resolveContext` resolves each folder the policy names in `context`
   and refuses one the guest may not read.
2. For a broker that answers a name, `Tls.ensure` makes or finds the project's certificate.
   `Spec.fromConfig` decides where each credential goes, the broker's grants, what the guest is told
   about the broker, and the runner's arguments, the authority the guest trusts among them. What the
   guest is told, the proxy, the trust variables and the placeholders, is given to a login and to
   every service the guest's configuration defines (`mkRunner`'s `brokerEnv`). `Flake.write` writes
   the runner flake.
3. If the VM is already running, nothing is built: `up` says which of its inputs changed since it
   launched (`LaunchInputs`) and makes sure its broker, tether and ports are up. Otherwise:
4. The slice is stopped, and the runtime directory and the broker's removed. A launch that cannot
   remove them stops there. The disk's file, for a VM with one, is created or lengthened
   (`Vm.ensureDisk`), and a launch that would have to shorten it stops there too.
5. The credentials are fetched (`Secrets.write`), first, since a source may prompt for a passphrase.
6. The runner is evaluated once, confined, to a `.drv` (`Vm.ts`'s `instantiate`). The build plan is
   checked (`BuildPlan.check`) and that same `.drv` built (`Vm.ts`'s `build`), pinned by the
   gc-root. Then each input's source is rooted in place (`Vm.ts`'s `rootInputs`), offline, and a
   root the lock no longer names is removed.
7. The shares are read off the runner (`Virtiofs.shares`) and held to the ones the launch asked for
   (`Virtiofs.match`), and its closure listed (`StoreView.closure`). A virtio-fs daemon starts for
   each share, and once every socket exists, QEMU. The launch waits until `ssh` over vsock answers.
8. The broker, then the tether, then the published ports.

Each step is timed into the launch's boot record (`BootLog`), which keeps the units' logs beside it.
`down` powers the guest off over QMP and stops the slice.

`igloo restart`, against a running VM, takes the steps of 6 and 7 that a layer can fail first
(`Vm.ts`'s `realise`: the evaluation, the plan, the build, the input roots, the shares and the
closure), with the disk's refusal from 4, while the VM still runs. The new runner is rooted at
`.igloo/runners/next`, so `current` keeps the running VM's runner, whose closure its store share
serves, until that VM stops. Only then does it run `down`, as a step of the same boot record, move
`current` to the new runner, and take 4 to 8 with it, so a layer that fails leaves the old VM up.
The credentials of 5 come after the build here, since the running VM's runtime directory holds the
old values until it stops.

## The modules

Every module but `index.ts` has its tests beside it, in `src/<Module>.test.ts`; the broker also has
property tests, in `src/broker.property.test.ts`, and its upstream proxy's, against proxies the
tests run, in `src/broker.proxy.test.ts`.

| Module                         | What it does                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `index.ts`                     | The CLI's commands, and the one module of it that reads the process environment.                 |
| `Binaries.ts`                  | The external programs igloo runs, each overridable by an `IGLOO_*` variable.                     |
| `Project.ts`                   | The marker, finding a project, creating one, every path derived from its root, and `context`.    |
| `Projects.ts`                  | `ls --all`: every project under the user layer's roots, and what each shows, evaluating nothing. |
| `Templates.ts`                 | A new project's starting files: one set of the user layer's templates, written by `init`.        |
| `Cid.ts`                       | The vsock CID, a hash of the project's canonical root.                                           |
| `Config.ts`                    | Finding, evaluating and composing the layers: the policy, and the content modules.               |
| `Profiles.ts`                  | Broker profiles as the CLI reads them: a layer's `profiles`, igloo's own, and a grant's sets.    |
| `Sites.ts`                     | Named lists of sites: a layer's `sites`, igloo's own, and expanding their `@name`s.              |
| `ProfileCheck.ts`              | `igloo profile check`: a profile against a spec's operations, each decided by `decideAddressed`. |
| `SpecIndex.ts`                 | An OpenAPI spec as an index of its operations; imports nothing, for `scripts/spec-index.ts`.     |
| `Evaluation.ts`                | The confinement for every nix evaluation of a layer or policy file, and locked inputs' paths.    |
| `Spec.ts`                      | What a composed configuration means for a VM: credentials, grants, the runner's arguments.       |
| `Flake.ts`                     | The runner flake.                                                                                |
| `BuildPlan.ts`                 | What building a runner would run, and which of it igloo refuses.                                 |
| `Vm.ts`                        | The launch, `restart`, `attach`, `down`, `ls`, and the broker's and forwards' command lines.     |
| `Systemd.ts`                   | The transient user units a VM runs as, and their three confinements.                             |
| `Virtiofs.ts`                  | One virtio-fs daemon per share: the runner's shares, checked, and each daemon's command line.    |
| `StoreView.ts`, `store-view.c` | The guest's closure-only `/nix/store`, through `igloo-store-view`.                               |
| `landlock.c`                   | `igloo-landlock`.                                                                                |
| `Qmp.ts`                       | `down`'s power event, sent only to QEMU's own process.                                           |
| `Secrets.ts`                   | Fetching credential values into files on the runtime tmpfs. No value is returned from it.        |
| `Tls.ts`                       | The broker's TLS certificate and the authority the guest trusts, made with `openssl`.            |
| `broker.ts`                    | The broker: brokered requests, the tunnel, and what the guest is told to reach them.             |
| `Preflight.ts`                 | `igloo doctor`'s checks, each failure with a remedy.                                             |
| `BootLog.ts`                   | The record each launch leaves under `.igloo/logs/`.                                              |
| `BrokerLog.ts`                 | `igloo log`: the broker's log read back, filtered and followed, with nothing a terminal acts on. |
| `NixLog.ts`                    | nix's errors and warnings from a launch, kept in its record.                                     |
| `LaunchInputs.ts`              | What a VM was launched from, and the report of what has changed since.                           |
| `Report.ts`                    | `igloo report`: the version, `doctor` and a boot record, with what identifies replaced.          |
| `Format.ts`                    | `ls`'s table, and how a failure is printed.                                                      |

And the flake's outputs, the per-system ones for `x86_64-linux` only, each with the file that
defines it; `flake.nix` wires them together:

| Output                      | Defined in               | What it is                                                                                                                                          |
| --------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages.default`, `igloo` | `nix/packages.nix`       | The CLI, as `cli` wraps it.                                                                                                                         |
| `packages.broker`           | `nix/packages.nix`       | The broker: `bun` and `src/broker.ts`.                                                                                                              |
| `packages.landlock`         | `nix/packages.nix`       | `igloo-landlock`.                                                                                                                                   |
| `packages.storeView`        | `nix/packages.nix`       | `igloo-store-view`.                                                                                                                                 |
| `packages.testVm`           | `nix/test-vm.nix`        | A runner that is built and never booted. Building it checks the pins and the boot files.                                                            |
| `checks`                    | `nix/checks.nix`         | The packages, `testVm` with content modules that have to be refused, change nothing or disable the core, and the user layer's options.              |
| `checks.profile-*`          | `nix/profile-checks.nix` | Each profile igloo ships against the index of its service's spec in `specs/`, and three changes to them the check has to fail on.                   |
| `lib.mkRunner`              | `nix/runner.nix`         | One VM's runner, from policy arguments and content modules, with `igloo.userPackages` (`nix/user-packages.nix`) beside the core.                    |
| `lib.profileCheck`          | `nix/profile-check.nix`  | `igloo profile check` as a derivation, from a profile, specs fetched by hash and the groups, for a collection's CI. Never part of a launch.         |
| `brokerProfiles`            | `nix/profiles/`          | The broker profiles igloo ships, as data, one file each; the package carries them as JSON, `IGLOO_PROFILES`.                                        |
| `siteLists`                 | `nix/sites/`             | The lists of sites igloo ships, as data, one file each; the package carries them as JSON, `IGLOO_SITES`. `scripts/site-lists.ts` checks them.       |
| `nixosModules.default`      | `nix/host.nix`           | The host side: lingering for the users who run igloo.                                                                                               |
| `nixosModules.guest`        | `nix/guest.nix`          | The guest core every VM starts from, with the packages in `nix/core-packages.nix` and options in `nix/writable-store.nix` and `nix/containers.nix`. |
| `homeModules.default`       | `nix/home.nix`           | The user layer, templates (`nix/template-set.nix`) and project roots, in the store, and the CLI wrapped with `IGLOO_USER_LAYER` naming it.          |
| `overlays.default`          | `flake.nix`              | The CLI as this flake built it, as `pkgs.igloo`.                                                                                                    |
| `devShells.default`         | `nix/devshell.nix`       | The development shell, with the `IGLOO_*` programs pointed at this flake's own builds.                                                              |
| `formatter`                 | `flake.nix`              | `nix fmt`: nixfmt over the Nix files.                                                                                                               |

A running VM's drift report covers every file under `nix/`, found by walking it
(`LaunchInputs.ofIgloo`), so igloo's Nix lives there or in `flake.nix` and nowhere else; a test
fails on a Nix file anywhere else in the tree.

## Invariants

What igloo guarantees, each with what holds it. A way to break one is a vulnerability, to be
reported as [`SECURITY.md`](SECURITY.md) says. Where one has a limit, it says so.

### Policy never comes from the workspace

What a VM may do — its network and the sites it lists, published ports, credentials and their
grants, model servers, memory and CPUs — is read from two files only: the user layer's
`igloo-policy.nix`, in the directory `IGLOO_USER_LAYER` names, which home-manager builds into the
store, and the project's, at the project root beside `workspace/` rather than in it. A policy file
in the workspace is refused, not ignored (`Config.resolve`, through `auditWorkspace`). So is a
project inside another project's `workspace/` or `.igloo/home/`, whose guest could have written its
marker and the policy beside it (`Project.find`, and `Project.init` before it makes one). So is a
project whose `workspace/` or `.igloo/home/` is a link: its guest writes wherever the link leads,
below no marker `Project.find` could weigh, so `up`, `attach` and `init` refuse it
(`Project.refuseLinkedShares`). Memory, CPUs, the broker's memory, the network and the upstream
proxy are the user layer's defaults, which a project's file replaces with no bound: that file is
outside the workspace, so the guest cannot write it, and whoever does owns the machine the VM runs
on (`Config.compose`, through `settings`, `readSize` and `readNetwork`). A credential or a model
server the user layer declares reaches only the projects its `projects` lists (`Config.compose`).
Which of the project's directories are shared is not a setting, and the only other folders a guest
sees are the ones its project's `context` names, read-only (`Spec.fromConfig`, `mkRunner`).

What a brokered credential may do at a service is a profile, `profiles` in either layer, beneath
which igloo's own sit, read from its package rather than from any layer (`Profiles.shipped`). The
user layer may replace one of igloo's; a project may add its own and replace neither igloo's nor the
user layer's, so a credential the user layer shares cannot have its rules changed from a project's
file, and a credential the user layer declares may name no project's profile. A grant names, in its
own `hosts`, exactly the hosts its chosen sets reach, so a profile whose update moves a host is
refused rather than sending the key there (`Config.compose`, through `readProfileGrant`).

Policy reaches the guest's build as `mkRunner`'s arguments, every one applied from one `pins`
attrset at `mkOverride 10`, above `mkForce`. That priority and `pins` are both in `nix/runner.nix`,
and nothing else in the Nix a VM is built from sits at or below it; `nix/checks.nix` does, as
content that has to be refused. The runner's evaluation compares the merged configuration with each
pin and throws if any differs, so a content module, one imported from the workspace included, cannot
override, widen or add to policy at any priority. Content may come from the workspace: it decides
what is in the VM, not what the VM may do.

**Held by:** `Project.find`, `Project.refuseLinkedShares`, `Config.resolve`, `Config.compose`, and
`pins` and the comparison after it in `mkRunner` (`nix/runner.nix`).

### No guest has a network card

Under every network mode. `microvm.interfaces` and `microvm.forwardPorts` are pinned empty, and QEMU
runs in a network namespace of its own, with no interface but loopback, able to open Unix sockets
and nothing else (`Systemd.Hypervisor`). Everything that leaves the guest goes through the broker,
over the tether. `"none"`, a list of sites and `"internet"` differ only in what the broker allows:
`Config.compose` expands each named list in `network` (`Sites.expand`), turns it into the tunnel's
scope and refuses a brokered credential or a model server under `"none"`, and `Spec.fromConfig`
starts a broker only for a VM with a grant or somewhere to tunnel to. The broker is given the scope,
hostnames alone, not how it was written. A container in a guest with `igloo.containers` reaches the
same tunnel, at a second address on the guest's loopback (`nix/containers.nix`), and so nothing the
guest's root does not.

**Held by:** `mkRunner`'s `pins`, `Systemd.Hypervisor`, `Config.compose`, `Spec.fromConfig`.

### The guest sees its workspace, its home, its disk, its own closure and its project's `context`, and nothing else of the host

`microvm.shares` is pinned to the store, the project's `workspace/` and its `.igloo/home/`, and one
share for each folder the project's policy names in `context`, which the guest mounts at
`/context/<name>` (`Spec.fromConfig`). `microvm.storeOnDisk` is pinned off, and `microvm.devices`
empty. `microvm.volumes` is pinned empty too, or for a project whose policy sets `disk`, to the one
file `.igloo/disk.img`, which the runner's script neither creates nor formats: the host gives it a
length (`Vm.ensureDisk`) and never reads it, and everything in it is the guest's. The store's
virtio-fs daemon runs under `igloo-store-view`, in a mount namespace whose `/nix/store` holds the
runner's closure and nothing else, each path bound read-only, and serves it with `--readonly`. An
empty closure stops the launch rather than serving the whole store. The rest of the project, the
host's key in `.igloo/ssh/` among it, is not shared. A launch serves a runner's shares only if they
are those, each by its tag with its source exactly and its socket a bare file name, and which one is
the store's, and which are read-only, is decided by the launch rather than read from the runner. A
guest with `igloo.writableStore` mounts an overlay over the store's share, with its upper layer and
Nix's database on its own disk (`nix/writable-store.nix`): what it adds to its store is written
there, and the share and the host's store are as they were.

A folder `context` names is resolved through links at every launch, and refused if it is missing, is
not a directory, or is in the store, inside a project's `.igloo/`, or holds a project anywhere
beneath it, links not followed (`Project.resolveContext`): a project's `.igloo/` holds the key the
host reaches its guest with, and its `home/` is that guest's `/root`. A project made beneath a view
while its VM runs is not seen until the next launch. Its daemon serves it with `--readonly`, the
daemon's rule and not the guest's: the guest mounts every share read-write, and microvm.nix's
`readOnly` does nothing for a virtio-fs share. What the guest reads there it can send wherever its
network reaches, and a view of another project's workspace carries what that project's guest wrote.

**Held by:** `mkRunner`'s `pins`, `Spec.fromConfig`, `Project.resolveContext`, `Vm.launch`,
`Virtiofs.match`, `store-view.c`, `Virtiofs.argv`.

### The broker constructs every upstream request from its grants

A request is authorized by its method and its path, with git's `service` parameter for a ref
advertisement, and by nothing else it carries (`decide`), but for a GraphQL request at a rule with
GraphQL's reader, a message at a rule with MCP's reader, and a call to a model server whose grant
lists its models, below. On the TLS listener, the name a request was addressed to is read as well,
and only as one of the hosts the broker's grants reach: it stands as the path's first segment, and
the rest is `decide`'s (`decideAddressed`). The upstream URL is built from the grant's own copy of
what it allows. For a profile grant, a request to one of its hosts, by name alone, that a rule of a
chosen set allows and no `deny` rule matches, to that host and the request's path (`routeProfile`):
a rule is methods and a path whose fixed segments are compared as written. A rule naming `{repo}`
applies only to a repository the grant lists for the rule's set, matched in the form the profile's
`repository` gives, by its number of segments and ignoring case where the service does, and the
upstream names the repository as the grant spells it, never as the request did (`grantedRepo`). A
rule with git's reader serves git's ref advertisement and its two pack endpoints for such a
repository, each by the method git uses, a push only for a repository listed for `push`, refused at
its ref advertisement as well as at the push, to `https://<host>/<repository>.git/<endpoint>`
(`gitReader`). For a model server, a request on loopback, at the port its grant names
(`routeModelServer`). Nothing the guest sends reaches the upstream URL but a profile request's path
and its query: the query rebuilt so that each name and value is encoded, and the path's segments as
the URL parser left them, with every `.` and `..` resolved, escaped ones included, so that the path
sent is the one the rule was matched against. Rules are matched against each segment decoded, and
the path goes as written, so a percent-escape means to the rule what it means to the upstream.
Refused is an escape decoding could make mean another path, whichever parser reads it
(`decodedSegment`): an escaped `%`, a control character, bytes that are not UTF-8, and an escaped
`/` or `\` around an empty segment, `.` or `..`. An escaped `/` or `\` otherwise makes one segment
here and may make several upstream, so only a rule's last `**` takes it, and a repository's name
takes no escape (`matchPath`, `gitReader`). A `deny` rule matches either reading of an escaped `/`
or `\`, as part of a segment or between two (`denies`). A read refused for its escape is not sent on
without a credential instead (`decideAddressed`). A GraphQL request at a profile's rule goes without
its query, since a server may take an operation from it in place of the body that was read. A path
holding an empty segment is refused, but for the one ending a host's root, and so is a profile
request no chosen rule allows or a `deny` rule matches: for igloo's `github`, every write past what
its sets list, a repository's settings, collaborators, webhooks, deploy keys, Actions secrets and
variables and runner registration among them, and a Codespace made from a pull request, its `deny`
rule; for igloo's `runpod`, what reaches past what the account runs to who may use it, its
organization's members, invitations, groups and roles, the account's SSH keys, sign-in attempts,
tags, cost centres and ECR delegations. Which sets a profile grant holds, for the whole account and
for each repository, and so which hosts and rules, is the credential's choice, made in policy
(`Config.compose`); a set not chosen and a host no chosen set reaches never reach the broker
(`Profiles.grantOf`). A grant is read strictly: a field the broker does not read, a host that is an
address or one label, a key sent in a header the broker drops, sets or frames a request by, a host
two grants name, a rule naming a repository in a grant with none or in a `deny` rule, and a
repository listing a set none of whose rules names one are refused, and the broker does not start
(`parseGrants`).

A GraphQL request at a rule with GraphQL's reader is one body the broker reads, since a query and a
mutation share its path, and a mutation can mint the account a key the guest would then hold. It is
read whole, up to `graphqlBodyLimit`, and sent only if it is one JSON object of `query`, `variables`
and `operationName` alone, whose document holds queries and fragments and no other definition, and
names no field in the rule's `withheld`, which return a credential the account holds
(`graphqlQuery`, `graphqlRefusal`). The document is read with the GraphQL spec's lexer, so a word in
a string or a comment decides nothing; where it reads more loosely than the spec, the server refuses
the document whole. What is sent is the object it read, written again as `application/json`, so a
second parser reading the text differently cannot matter, and `extensions`, which can carry a
persisted query, is refused with anything else. A query is trusted to read, as GraphQL defines it.

A message to an MCP server's endpoint at a rule with MCP's reader is another, since every tool a
server has is called by a `POST` to that one path, a payment or a key's creation among them. It is
read whole, up to `mcpBodyLimit`, held to what a model call's body is held to below
(`modelCallHeaders`, `scanCall`), and sent as it came only if it is one JSON-RPC 2.0 object, never a
batch: a response; a notification, under `notifications/`; a request whose method sets up a
connection, lists or describes, or carries on a task; or a call to a tool, a get of a prompt or a
read of a resource that one of the endpoint's MCP rules in a chosen set names, compared exactly
(`mcpMessage`). Any other request is answered as a server answers one it won't run, with a JSON-RPC
error carrying its `id`, which a client shows as the call failing rather than as a reason to sign
in. `Mcp-Method` and `Mcp-Name` are set from what the body says and dropped where it says none, so
nothing that routes by them is told one tool while the body calls another (`saying`,
`mcpHeaderValue`). A `GET` or a `DELETE` at the endpoint takes a rule of its own and goes unread. A
tool is named by the server, so one whose single tool takes an action as an argument cannot be
narrowed. What a tool does, and what its description and results put before the agent, is the
server's: the reader bounds which of its tools the key is used for, not what the server says.

A call to a model server whose grant lists `models` is the third body the broker reads, since the
model a server loads, stopping another to do it, is named only in its body. It is read whole, up to
`modelBodyLimit`, and refused unless its `model` is one the grant lists, compared exactly
(`modelCall`); and `v1/models` answers with only those, a listing of any other shape refused
(`listedModels`). The body is sent as it came, so nothing two parsers could read differently is
admitted: only `application/json`, as a server matching that text reads it, with no parameter but a
charset of UTF-8 and with no `Content-Encoding`, since a server reads a form's fields, the query's
among them, where a JSON text names another model (`modelCallHeaders`); only well-formed UTF-8 with
no byte-order mark, and JSON as RFC 8259 writes it with no half of a surrogate pair escaped; only
one object, with no object anywhere in it naming a key twice, keys compared as decoded; and only a
`model` that is a string (`scanCall`). The query does not reach the server, which could read a model
from it. What a listed name resolves to, an alias among it, is the server's. A call to a server
whose grant lists none is streamed unread.

A rule naming no repository applies for the whole account, so a grant chooses one only in its
`allow`, never under a repository (`Config.compose`). igloo's `github` has one such set besides its
API's root, `graphql`, unread: a GraphQL request names what it reads and writes in its body, much of
it by node IDs that say which repository they belong to only after a lookup, so not even reading the
body could match it against a repository; the token's own scope is its bound. A push is bounded to
its repository but not to its refs, which it names in its body: which branches and tags it updates
is the repository's rulesets' to bound. A write through a forge's REST API is bounded to its
repository and its path, and what it sets, a merge's base branch or a release's tag and commit, is
in its body, for the rulesets to bound as they bound a push. Any other profile request's body is
bounded by nothing the broker reads: what a rule allows at its path is what a service does with
whatever body it is sent.

On the TLS listener, a read no grant serves — a GET or HEAD, or git's fetch — is sent to the host it
was addressed to, with its path and query as the guest sent them and no credential at all, when the
tunnel's destinations take in that host (`decideAddressed`); so is a read a profile's `deny` rule
matches, since `deny` says what the key may not do. The guest could have sent the same request
through the tunnel had the broker not answered the name. Anything else no grant serves is refused.

The credential is always the broker's, set as the profile's host says, as `Authorization: Bearer`,
the whole value of one named header, or `Authorization: Basic` with a fixed username, replacing a
header of that name the guest sent. A request git's reader allowed has its headers built, carrying
of the guest's only git's protocol version, checked against a pattern, and its body's gzip encoding
(`upstreamHeaders`). Any other profile request carries the guest's headers less its credentials, the
hop-by-hop ones and any its `Connection` names, `Host`, `Expect`, `Content-Length` and
`Accept-Encoding`, and those a front end could take another method, path or origin from, such as
`X-HTTP-Method-Override`, `Forwarded` and `X-Original-URL` (`unforwardedRequestHeaders`), and a GET
or HEAD carries no body headers (`bodyHeaders`). A model server's request and an anonymous read are
built as a profile's is, an anonymous read with no credential set. No proxy or trusted certificate
set in the user manager's environment carries the broker's requests or vouches for their upstream,
since none of that environment reaches it (`Systemd.start`). A GraphQL request is described as the
JSON the broker wrote for it. A redirect is never followed, a 401 becomes the broker's own refusal,
git's a 502 so that git does not ask for a password (`relay`), and an answer loses its cookies and
authentication challenges on the way back, git's keeping only what git reads (`responseHeaders`).
The redirects of an anonymous read, and of a host whose profile returns them
(`redirects = "return"`), alone go back to the guest as they came: a forge's API redirects to a
signed URL for a log or an asset, and the broker neither follows it nor sends its credential there.
At a host whose profile sets `pages = "github"`, the one exception named for whose behaviour it is,
an answer's `Link` naming a page by the repository's number is put back in the
`repos/<owner>/<repo>/` form, under the repository the request was matched for (`pagesOf`), so a
client following it stays within the grant.

Every other body is streamed upstream as it arrives, in chunks, never read and never refused for its
size (`handle`, `serveRequests`). At a rule with `length = "kept"`, a release's asset at `github`'s
uploads host, a body sent with a `Content-Length` and no `Transfer-Encoding` goes with that length
instead, and is held to it: a body that runs past it or ends short of it ends the request and its
connection, so that no byte past the stated length reaches the upstream, which would read it as the
start of another request (`uploadLength`, `heldTo`). `headerTimeoutMs` ends a request whose upstream
has not answered in time, a body that never ends among them; every request a profile serves is given
the long wait. What a provider does for a model, its hosted tools included, is the provider's, so
under a list of sites workspace data can leave through one to any address. So is what a cloud
account runs: a pod the guest creates reaches whatever its own network does, with whatever the guest
put in it.

The broker takes no proxy from its environment, which is empty (`Systemd.start`). With
`upstreamProxy` in the policy, that proxy, read from its command line (`parseUpstreamProxy`),
carries every request it sends but a model server's, and nothing else does. A request to a profile's
host is sent by `fetch` over the bridge, a Unix socket in the broker's own directory that nothing
forwards to (`throughBridge`). `fetch` speaks TLS over it to the host the URL names, and checks the
certificate against that name; the bridge reads the name from the ClientHello, refuses one that is
not a host of the grants (`tlsNames`), and dials it on 443 through the proxy (`serveBridge`,
`dial`). A model server's request is `http://` on loopback, and goes directly. `fetch` sends no
`CONNECT` of its own down the bridge with `HTTPS_PROXY` in its environment, which a test holds.

**Held by:** `broker.ts`: `parseGrants`, `decide`, `decideAddressed`, `routeProfile`, `gitReader`,
`grantedRepo`, `routeModelServer`, `graphqlQuery`, `graphqlRefusal`, `mcpMessage`, `saying`,
`mcpHeaderValue`, `modelCall`, `modelCallHeaders`, `scanCall`, `listedModels`, `upstreamHeaders`,
`uploadLength`, `heldTo`, `relay`, `responseHeaders`, `pagesOf`, `handle`, `parseUpstreamProxy`,
`throughBridge`, `serveBridge`, `dial`; `Profiles.grantOf`; `Config.compose`; `Systemd.start`.

### The tunnel reaches only public addresses, on port 443, unless its proxy resolves the name

The tunnel carries `CONNECT` and nothing else: to port 443, and to a hostname, never an address or a
pattern (`parseConnect`). Under a list of sites the name has to be one the policy lists, matched
exactly, with no wildcard or suffix match (`allowTunnel`); under `internet`, any name. Every address
the name resolves to is then judged as an address: none in a loopback, private, link-local,
carrier-grade NAT, benchmarking, multicast or reserved range, none of those carried in an IPv6
address — mapped, compatible, translated or behind the NAT64 prefix, however it is spelled — and no
IPv6 address outside global unicast, or in 6to4 or Teredo (`isReachableAddress`), and none of this
host's own (`isHostAddress`). The connection is made to an address that was checked, never to the
name again (`publicDestinations`). What the tunnel carries is TLS the broker cannot read, and
nothing is injected.

Under a list of sites, the session is also held to the listed name. A CDN serves many sites from the
same addresses and picks one by the server name in the TLS ClientHello, so the guest's bytes are
held until a whole hello has arrived, across records and segments, and sent on only if its
`server_name` is the `CONNECT` host, whatever its case, a trailing dot aside (`readClientHello`,
`readHello`). A hello naming another host, or none, a malformed one, one past `maxClientHelloBytes`,
and one that does not arrive whole in time are closed, both ends, with nothing of the guest's sent
on. The destination's bytes reach the guest meanwhile. Two things stay open, by choice. A session
whose first byte begins no TLS record is spliced, which is how ssh reaches port 443; it can name a
site only inside plain HTTP, to the listed name's addresses. And a TLS session can name another site
in its HTTP `Host` inside the encryption, which nothing here can read; many CDNs refuse a `Host`
that differs from the server name. ECH is not refused as such: its visible name is the one compared,
so it passes only where the listed name is the CDN's ECH front, which then reaches every site behind
it. Under `internet` no hello is read, since any public name could be the `CONNECT` host itself.

A listed name that resolves to a routable address private to a VPN this host is on passes every
check here, and is reached.

With an upstream proxy, each connection is made through it (`dial`). Under `socks5://` the name is
still resolved on this host and each address judged as above, and the proxy is handed an address
that passed. Under `http://`, `https://` and `socks5h://` the proxy resolves the name, on its own
network, and is handed the name, so no address is known here to check: the name checks hold
(`allowTunnel`, and under a list the ClientHello's), and the address check is the proxy's, which
does none of these. `localhost` and the names beneath it are refused, since they name the proxy's
own machine (`serveTunnel`). So under a list a listed name reaches whatever it resolves to at the
proxy, and under `internet` the guest reaches any name the proxy can: behind a company's proxy, its
internal sites, and with a proxy on this host, this host's own services on 443.

The one exception is a host the broker's grants reach, `tlsNames`: each host of a profile grant. A
`CONNECT` to one is not tunnelled anywhere: whatever the destinations, it is joined to the broker's
own TLS listener (`serveTunnel`), where each request is decided and constructed as on the broker's
port, and a read no grant serves is sent on without a credential where the destinations take in the
host (`serveTls`). That listener answers with a certificate for those hosts from an authority made
for the project, which the guest trusts (`mkRunner`'s `brokerAuthority`). The authority's name
constraints limit it to every host of a profile igloo ships, whether granted or not
(`Profiles.hostsOf`), `github`'s three among them, so granting one of igloo's changes neither the
certificate nor the authority, and to the hosts of the user layer's and the project's profiles that
the project's grants reach, so a change to those makes both again (`index.ts`'s `specFor`). Its key
is deleted once it has signed (`Tls.ensure`), so what the project keeps can answer those hosts to
its own guest and sign nothing. A profile's hosts are reached whatever the sites listed.

**Held by:** `broker.ts`: `parseConnect`, `allowTunnel`, `isReachableAddress`, `isHostAddress`,
`publicDestinations`, `serveTunnel`, `serveTls`, `dial`; `Tls.ensure`.

### The broker reaches no other VM, no Unix socket but its own, and no TCP port but those it uses

The broker runs under `igloo-landlock` (`Vm.brokerArgv`). It may connect over TCP only to the ports
`connectPorts` names — 443, for every profile and the tunnel; 53, for a resolver that retries over
TCP; and each granted model server's port — on any address. With an upstream proxy, its port takes
443's place, since every connection but a model server's goes to it: one made around the proxy is
refused by the kernel. A proxy on 443 leaves 443, and the route is then the broker's alone to hold.
It may bind no TCP port, and connect to no abstract Unix socket made outside its restriction.
Landlock governs TCP sockets alone, so `igloo-landlock` also refuses the sockets that would reach a
port without it: every IP socket that is neither TCP nor UDP, among them MPTCP's, SCTP's and SMC's,
every `AF_SMC` socket, and io_uring, which would make one without `socket()`. It refuses to run the
broker on a kernel without Landlock ABI 6 or seccomp filters rather than run it unrestricted.

Its unit has user, mount, PID and IPC namespaces of its own and no capabilities, and an empty root.
In that root are the store, read-only, which holds bun, the broker and `igloo-landlock`; the files
glibc reads to resolve a name — `/etc/nsswitch.conf`, `/etc/host.conf`, `/etc/hosts`,
`/etc/resolv.conf` and `/etc/gai.conf`, whichever the host has — read-only; its own credentials,
which systemd places there; its own socket directory, writable; and, if its programs are outside the
store, those files, read-only, and nothing beside them (`Vm.ts`'s `ensureBroker`). Nothing else of
the host's file system is there. So no other VM's directories reach it — their credential values,
QMP sockets and brokers' sockets, whether that VM started before the broker or after — nor its own
VM's, which holds QEMU's control socket; nor the sockets the user's session keeps in `/run/user`,
the session bus and the systemd user manager's, either of which would start a unit for it outside
this confinement; nor any socket the system serves under `/run`: the system bus, nscd's, systemd's
services over varlink and the journal's. Its network is the host's.

With nscd out of reach, glibc resolves a name itself: from the hosts file, and through the
nameservers `/etc/resolv.conf` lists, which under systemd-resolved is its stub on loopback. It loads
none of the NSS modules the host configures, since the store's glibc finds none. A resolver file the
host replaces rather than rewrites in place reaches the broker as it was when the broker started.

Left open: UDP, which Landlock does not cover; a listen on a TCP socket never bound, which takes a
port the kernel picks without Landlock seeing it; and a service listening on one of the ports it may
reach. These are open to a broker that a request has taken over, and to nothing the broker does by
design.

**Held by:** `Vm.brokerArgv`, `Vm.ts`'s `ensureBroker`, `connectPorts` in `broker.ts`, `landlock.c`,
`Systemd.ts`'s `hardening` and `CredentialHolder`.

### Evaluation of layers and policy files is confined

igloo evaluates Nix that someone else wrote in two places: the policy files, in one `nix eval`
(`Config.ts`'s `readPolicyFiles`), and the runner with its content layers, once per launch
(`Vm.ts`'s `instantiate`). Both run nix through `Evaluation.command`, which confines it twice.

Within nix, by `Evaluation.args`: nix's restricted evaluation, which reads the store, the files
named and, for the runner, the workspace, and fetches only the revisions igloo's own `flake.lock`
locks, from GitHub, or nothing for the policy files; an empty `nix-path`; `builtins.exec` off; and
import-from-derivation off, since it would build before anything had checked the build.

Restricted mode checks what the evaluation reads, and not all that nix reads for it:
`builtins.getFlake "path:<directory>"` would copy any directory the user can read into the store,
where the evaluation could read it. So nix also runs under `igloo-landlock`, with the rules
`Evaluation.confinement` makes. It may read the store, the files named, the workspace for the
runner, and the two flakes it evaluates there, the runner's and igloo's; `/proc/self/maps` and
`/proc/stat`, for its garbage collector; and, for fetching an input the store lacks, the resolver's
files and the TLS roots at nix's default path, whichever the host has (`Evaluation.FETCHING`). nix
resolves a host name itself rather than asking nscd, so without the resolver's files it finds no
nameserver even on a host that runs nscd. It may write only a cache directory made for the one
evaluation, which `NIX_CACHE_HOME` points it at in place of the user's, and connect over TCP only to
ports 443 and 53. With `upstreamProxy` in the policy, the runner's evaluation fetches through that
proxy and its port takes 443's place, so a fetch around it is refused by the kernel; on 443, the
route is nix's alone to hold. nix takes no proxy from the user's environment, and is not given the
proxy's password, which it could take only in a variable any of the user's processes could read
(`Evaluation.environment`). The rest of the project directory, where the VM's private key is, is
readable to neither (`Evaluation.forRunner`). Any new evaluation goes through `Evaluation.command`.

Left open: what a file's metadata says, its existence among it, since Landlock refuses a file when
it is opened and not when it is looked up; and UDP. A `nix.conf` outside the store is not read
during an evaluation.

**Held by:** `Evaluation.command`, `Evaluation.args`, `Evaluation.confinement`,
`Evaluation.environment`, `Evaluation.forRunner`, `landlock.c`, and their two callers.

### Building a runner runs nothing that can reach the network

`up` evaluates the runner once, to a `.drv`, and asks nix what building it would build. If that
includes a fixed-output derivation, an impure one or one marked `__noChroot`, each of which a
builder can reach the network from, `up` refuses, naming each and saying how to build it by hand
after reviewing it (`BuildPlan.check`, `BuildPlan.describe`). A plan in a form igloo does not read
stops the launch too. Then it builds that same `.drv`, not a second evaluation, with `fallback` off,
so a substitution that fails cannot turn into a build (`Vm.ts`'s `build`). A derivation whose output
is already valid or can be substituted runs no builder, so it is not refused. A new source is the
user's to build.

Everything else builds in nix's sandbox, without the network, which holds where Nix has
`sandbox = true`. `igloo doctor` checks that (`Preflight.run`); `up` does not.

**Held by:** `Vm.ts`'s `instantiate` and `build`, `BuildPlan.check`.

### A credential's value goes only where its mode sends it

`Secrets` fetches each value on the host and returns none: it writes each to a file on the runtime
tmpfs, mode 0600 in a 0700 directory, and `down` removes them, or fails saying it could not
(`Secrets.write`, `Vm.down`). A source the guest could have written, a file or a command named by
its path inside the workspace or the home through any symlink, is refused (`Secrets.ts`'s
`outsideGuest`). A command runs in the directory of the layer that declared it (`Spec.fromConfig`),
and a file source has to be an absolute path outside the store (`Config.ts`'s `readSource`). An
error names the credential and its source, never the value or anything the source printed
(`SecretsError`).

A brokered value reaches the broker by `LoadCredential=`, from the file's path, and so never on a
command line: a unit's `credentials` has no field that could carry a value (`Systemd.Unit`). QEMU's
unit cannot see the directory it is written to (`Vm.launch`), and no VM's broker can: its root holds
nothing of the host's but the store, the resolver's files, its own socket directory and its programs
(`Systemd.CredentialHolder`, `Vm.ts`'s `ensureBroker`). The broker holds it in memory, sends it only
in the header its profile's upstream takes (`upstreamHeaders`), and logs credentials by name, never
by value (`audit`). A delivered value reaches the guest through QEMU's `fw_cfg` device, which is
given the file's path rather than the value (`mkRunner`'s `credentialArgs`), and lands on a tmpfs in
the guest. From there it is the guest's.

The broker's TLS key is not a credential's value but is held as one. `Tls.ensure` makes it on the
host and keeps it in `.igloo/tls/`, mode 0600 in a 0700 directory, outside both shares, as the
host's SSH key is kept in `.igloo/ssh/`. It reaches the broker by `LoadCredential=` under a name no
secret may take (`Config.ts`'s `composeSecrets`), and the broker takes it out of the credentials its
grants name before it serves anything, so no grant can send it upstream (`broker.ts`'s `main`). The
upstream proxy's password is held the same way, under a name of its own, and sent only to the proxy:
as `Proxy-Authorization`, or by SOCKS5's user name and password (`dial`).

**Held by:** `Secrets.ts`, `Systemd.startArgs`, `Systemd.CredentialHolder`, `Vm.launch`, `Vm.ts`'s
`ensureBroker`, `broker.ts`'s `upstreamHeaders`, `audit` and `main`, `mkRunner`'s `credentialArgs`,
`Tls.ensure`.

### QEMU sees the store, its VM's runtime directory, its disk and two devices, and nothing else of the host

QEMU's unit has an empty, read-only root holding the store, read-only; its VM's runtime directory,
writable, with the brokered credentials' directory in it hidden; the file that is its VM's disk, for
a VM with one, writable and bound alone, so nothing else of the project's `.igloo/` comes with it;
and `/dev/kvm` and `/dev/vhost-vsock`. Its namespaces are its own: user, mount, PID, network and
IPC. It may open Unix sockets and no other kind, so neither IP nor vsock; its guest's vsock it
drives through the device. It has no capabilities and no memory both writable and executable. The
whole store is readable to it, as it is to every user of the host.

Its runtime directory is writable to it, so a fresh `up` removes that directory before writing into
it, and `down` removes it too. QEMU can take its owner's write permission away from any directory
there, so a removal that fails is tried again once the owner has every permission on each directory
left, given without following a link, and a directory that survives that stops the launch (`Vm.ts`'s
`removeAll`). Its environment is the launch's `PATH` and systemd's own variables, and none of the
user manager's, which holds whatever the session put there (`Systemd.start`). QEMU loads a kernel
and an initrd that content chose into the guest, so one that resolves outside the store, or to a
store path the runner was not built from, fails the runner's build (`mkRunner`'s `checkBootFile`).

**Held by:** `Systemd.Hypervisor`, `Systemd.start`, `Vm.launch`, `Vm.down`, `mkRunner`'s
`checkBootFile`.

### Each virtio-fs daemon serves the guest from virtiofsd's own sandbox

`Virtiofs.argv` asks for it by name, `--sandbox=namespace` and `--seccomp=kill`: the worker serving
the guest has user, mount, PID and network namespaces of its own, its share as its root, and a
seccomp filter that kills it for any call serving does not need. A daemon that cannot enter the
sandbox exits rather than serve without it.

A file the guest makes in its workspace or its home is the user's on the host, in the group the user
makes files with: the daemon can give it no other owner and no other group. So that no such file
runs as the user for someone else on the host, each daemon's unit refuses a mode with a set-user-id
or set-group-id bit (`RestrictSUIDSGID=`), on a file or directory being made and on one that is
there, and the guest's call fails with `EPERM`. That includes a `chmod` that only keeps a bit a file
already had, such as on a set-group-id directory the project came with. The filter cannot read a
mode passed in memory, so it takes `openat2(2)` from the daemon, which then opens with `openat(2)`
and without the limits on path resolution the newer call adds; its worker's root is the share either
way. The units are not otherwise confined, since the sandbox is made of namespaces a confined unit
could not create.

**Held by:** `Virtiofs.argv`, `Systemd.FileServer`, `Vm.launch`.

### The tether and ports units see the store, the user database and their key, and little else

Both are `ssh` clients facing the guest's sshd, which the guest's root controls. Each unit has an
empty, read-only root holding the store, `/etc/passwd` and any of its programs that is outside the
store, and the tether's also holds the broker's socket directory. The project's key arrives by
`LoadCredential=`, so nothing of the project is in either root. Each has user, mount, PID and IPC
namespaces of its own and no capabilities. The tether also has its own network, with no IP. The
ports unit keeps the host's network to listen on its loopback, under `igloo-landlock`, which lets it
bind the ports it publishes, connect to nothing over TCP, and make none of the sockets Landlock does
not govern; each port is bound on `127.0.0.1` alone.

Left open: a `listen()` on a socket never bound still gets a port the kernel picks, which Landlock
does not see, as the broker's does; and UDP, for the ports unit. Both units keep `AF_VSOCK`, which
reaches every CID: other VMs' sshd, which refuses them without that project's key, and any vsock
service on the host.

**Held by:** `Systemd.Forwarder`, `Vm.ts`'s `forwardUnit`, `Vm.portsArgv`, `Vm.portsOptions`,
`landlock.c`.

### The runner is igloo's own, and only its `microvm-run` runs

`mkRunner` builds the runner with microvm.nix's `buildRunner`, from the configuration it checked
against the pins, but with igloo's own QEMU and igloo's own `pkgs` as the package set its scripts
come from, whatever the merged configuration holds; the pins on both refuse a content module that
names another. It reads neither `microvm.runner` nor `microvm.declaredRunner`, which a content
module could set. The options the runner's host-side scripts are built from — `preStart`,
`extraArgsScript`, `credentialFiles` and `volumes` — are pinned empty, but for the one volume a
`disk` gives, which the scripts leave alone. Of the runner, the host reads the share metadata,
refused unless it names exactly the shares the launch asked for (`Virtiofs.match`), and runs
`bin/microvm-run` under QEMU's confinement. The virtio-fs daemons are igloo's own binary with
igloo's own arguments (`Virtiofs.argv`): the runner's virtiofsd is pinned only so that binary is in
its closure, which the store's daemon needs, and a launch refuses a runner whose closure lacks it.

`down` sends the power event over QMP itself, to the QEMU unit's `MainPID` alone, checked on the
connection with `SO_PEERCRED` (`Qmp.powerdown`), and then waits on the unit rather than the socket.

**Held by:** `mkRunner`'s `runner` and `pins`, `Vm.launch`, `Virtiofs.match`, `Qmp.powerdown`,
`Vm.down`.

### The CLI does not own a VM's lifetime

A VM is a set of transient systemd user units in one slice (`Vm.launch`). The broker, the tether and
the ports are bound to QEMU's unit with `BindsTo=`, so none of them outlives its guest
(`Systemd.startArgs`). `down` stops the slice, which kills every process in it (`Vm.down`). The
NixOS module enables lingering for igloo's users, so their user manager, and the VMs it runs,
outlive a logout.

**Held by:** `Vm.launch`, `Vm.down`, `Systemd.startArgs`, `nixosModules.default`.

### A project's identity is its canonical root path

`Project.find` resolves the starting directory through its symlinks before walking up to the marker,
and everything a VM is known by derives from the root it finds there: the CID, a pure function of
that path (`Cid.forIdentity`), and the id that names the VM's slice and units (`Project.forRoot`).
The user layer's `projects` lists are matched against it. `--cid` replaces the derived CID for one
command. A change to `Cid.forIdentity` moves every project's CID, and strands every VM running under
the old one.

**Held by:** `Project.find`, `Project.forRoot`, `Cid.forIdentity`.

## Outside the invariants

- What the README's [threat model](README.md#what-it-protects-against) says igloo does not protect.
- **`attach`, and the readiness checks `up` makes,** run `ssh` to the guest's sshd as the user,
  without a unit's confinement.
- **`igloo report`'s redaction.** It replaces what identifies by the fields igloo writes, by the
  values it knows and by the shapes of addresses and URLs (`Report.render`), so of text igloo does
  not write, Nix's errors and the guest's console among it, it can promise nothing more than that.
- **A variable the user manager gains after a launch** reaches a broker, tether or ports unit that
  systemd starts again on its own, since the names a unit unsets are the ones the manager held when
  igloo started it (`Systemd.start`).
- Each limit an invariant above states.
