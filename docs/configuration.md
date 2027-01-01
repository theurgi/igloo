# Configuration

A VM is configured in three layers, each building on the one before:

1. **The guest core**, igloo's own: the floor every VM starts from.
2. **The user layer**, from `programs.igloo` in your home-manager configuration. It applies to every
   VM you run.
3. **The project layer**: two optional files in the project's root directory, beside `workspace/`
   and not inside it.

Each layer has two halves, and the split between them is the core of igloo's design:

- **Content** says what is _in_ the VM: packages, services, files. It is a NixOS module, it reaches
  the guest, and the layers compose by ordinary module semantics, so a project's module overrides
  yours and yours overrides the core.
- **Policy** says what the VM is _allowed to do_: how much memory and CPU it gets, what it can
  reach, which credentials it can use. It is an attribute set the host reads. It never reaches the
  guest, and igloo composes it under rules of its own, set per key.

| Layer   | Content                                        | Policy                           |
| ------- | ---------------------------------------------- | -------------------------------- |
| Core    | the [guest core](#the-guest-core)              | the [defaults](#policy-settings) |
| User    | `programs.igloo.guest.modules` and `.packages` | `programs.igloo.policy`          |
| Project | `igloo.nix`                                    | `igloo-policy.nix`               |

The options under `programs.igloo` are described in [Install](install.md#the-home-manager-module).

## Content

### The project's `igloo.nix`

A NixOS module, like any other:

```nix
{ pkgs, ... }:
{
  environment.systemPackages = with pkgs; [
    nodejs_22
    pnpm
  ];
  imports = [ ./workspace/nix/guest.nix ];
}
```

`pkgs` is igloo's own nixpkgs, which tracks `nixos-unstable` at the revision igloo's `flake.lock`
pins, with unfree packages allowed. A package from anywhere else belongs in
`programs.igloo.guest.packages`, which can take any package your home-manager configuration can
reach.

A project can leave out one of the packages `guest.packages` gives every VM. Each is named by its
package name, as `lib.getName` gives it, so `claude-code` for `pkgs.claude-code`, and a project's
`igloo.nix` turns one off by that name:

```nix
{
  igloo.userPackages.claude-code.enable = false;
}
```

The rest of your packages and the guest core's stay. A list such as `environment.systemPackages`
can't have one element taken out by another module, only be replaced whole, which would take every
other module's packages with it. A name that no layer gives a package is a warning rather than an
error, since the file may have been written beside a user layer that lists other packages.

The module is evaluated on the host under confinement, because a project's configuration may be one
somebody else wrote. The evaluation can read the module itself, the Nix store and the project's
workspace, and nothing else on the host but igloo's own files. It can fetch only the inputs igloo
itself is locked to. Nix runs under Landlock, so that holds for what Nix reads on the evaluation's
behalf as well. In practice:

- Importing from the workspace works, as in the example, so a repository can carry its own guest
  configuration.
- Importing a file that sits beside `igloo.nix`, outside the workspace, fails.
- `builtins.fetchTarball`, `builtins.getFlake` and the like fail for anything but a path in the
  workspace or an input igloo pins.
- Import from derivation fails, naming the option `allow-import-from-derivation`.

A file at `workspace/igloo.nix` is not read: igloo prints a note saying so and goes on. Import it
from the project's `igloo.nix` if you mean to use it. Remember that the guest can edit anything in
the workspace, so a VM built from such a file is configured by whatever ran in the last one. That is
also why igloo won't fetch a new source such a file names, as the next section explains.

### What igloo builds

Building a VM runs on the host, and some derivations reach the network when built. A fixed-output
derivation, which is what `fetchurl`, `fetchFromGitHub` and the other fetchers produce, downloads
its output, and Nix checks only the hash afterwards. Content can come from the workspace, so
building one could send what the evaluation can read anywhere, whatever the project's `network`
says.

So igloo builds nothing that can reach the network. Before building, `igloo up` asks Nix what the
build would run:

- A fixed output that is already in your store, or that a binary cache has, runs no builder, and is
  used as usual. That covers nixpkgs packages, and normally the sources of a nixpkgs package you
  rebuild with different options.
- A fixed output nothing has cached, such as a new `fetchurl` or an overridden `src`, stops `up`
  before anything is built. So does an impure derivation, or one with `__noChroot`. The message
  names each derivation. Review it with `nix derivation show <drv>`, build it yourself with the
  command the message gives, and run `igloo up` again.
- A download from a binary cache that fails is not retried by building, whatever your `nix.conf`
  says about `fallback`. Run `igloo up` again.

This applies to every layer, because igloo can't tell which layer a derivation came from. Your own
packages are normally built already by home-manager.

### What content cannot set

Content cannot change policy. The settings policy decides are applied at a priority no module can
reach by ordinary means, and the build compares the result against what policy asked for. A module
that overrides one fails the build:

```text
igloo: a content module overrode policy that mkRunner owns: microvm.mem.
Policy is set by mkRunner's arguments, from outside the workspace. A content module cannot set it.
```

The options owned this way are the VM's memory and its balloon, CPUs, shares, whether the store
comes from a disk image instead of its share, network interfaces, forwarded ports, devices, volumes,
credential files, hypervisor and its arguments, the virtio-fs daemons' arguments, the control
socket, vsock CID and SSH setting, the host-side binaries and scripts that run the VM, the guest's
hostname, root's authorised SSH keys, and the guest's NTP servers.

### The guest core

Every VM starts from `nixosModules.guest`. Any of it can be overridden by a content module.

- **Packages:** `bash`, `cacert`, `coreutils`, `diffutils`, `findutils`, `gawk`, `gnugrep`,
  `gnused`, `gnutar`, `gzip`, `less`, `ncurses`, `openssh`, `which` and `xz`, plus terminfo for
  Ghostty and kitty. `git` is installed only when the VM has a grant with git's reader, as a
  [`github` grant](credentials.md#github) choosing `fetch` or `push` does.
- **`programs.nix-ld`** is enabled, so prebuilt binaries a language toolchain downloads — rustup's,
  uv's Python, an `npm i -g` package — can run.
- **Unfree packages** are allowed.
- **SSH** is reachable only through the vsock management channel, as root, with a key.
- **The clock** is kept in step with the host's through the KVM PTP device, so a host suspend does
  not leave the guest behind.
- **A login shell** starts in `/workspace`.

### A store the guest adds to

The guest's `/nix/store` is the host's store, read-only, showing only the VM's closure. A project
whose VM has a [`disk`](#policy-settings) can give it a store it adds to:

```nix
{ ... }:
{
  igloo.writableStore.enable = true;
  programs.direnv.enable = true;
}
```

Then `nix build`, `nix develop`, `nix profile install` and a flake's devshell work in the guest.
What they fetch and build is kept on the disk, under `/persist/nix`, with Nix's database, so it is
still there after `igloo down` and `igloo up`. Flakes and the `nix` command are enabled; set
`nix.settings.experimental-features` to change that. Without a disk, `igloo up` stops with a message
saying to set one.

- **The share stays read-only.** The guest's store is an overlay: the share below and the disk
  above, which is where everything the guest adds is written. The host's store gains nothing from
  the guest.
- **direnv is separate.** `programs.direnv.enable` installs it with nix-direnv and hooks it into
  bash. In a project whose `.envrc` is `use flake`, run `direnv allow` once, and the devshell loads
  on `cd`. The first load fetches the devshell's toolchain, several hundred MB for a small one; a
  later load takes well under a second.
- **Agents.** The hook runs at an interactive prompt only. An agent started from a shell that has
  loaded the devshell has it; otherwise run a command in it with `direnv exec . <command>`.
- **After a layer change.** A path the guest fetched may refer to one the VM's closure supplied,
  such as glibc. When a layer change takes that path out of the closure, the next boot fetches it
  from the cache once the tunnel is open, a second or two after the guest is up. Until then a
  devshell that needs it fails to load. `journalctl -u igloo-store-reconcile` shows what was
  fetched, and what could not be: a path the host built rather than fetched is in no cache.
- **What it reaches.** Nix fetches through the [tunnel](network.md#the-tunnel). Under a list of
  sites, list `cache.nixos.org`. A flake input from GitHub needs `github.com` and
  `codeload.github.com`, and `api.github.com` as well when it names a branch rather than a revision.
  A nixpkgs revision the cache holds comes from the cache, and needs none of the three.
- **It is the guest's.** Root in the guest can change any file in its store, the closure's included:
  the change is written to the disk, and is still there after `igloo down` and `igloo up`. It
  reaches nothing outside this VM. To start again, run `igloo down` and delete `.igloo/disk.img`,
  which empties all of `/persist`.

### Containers

A project whose VM has a [`disk`](#policy-settings) can run containers:

```nix
{ ... }:
{
  igloo.containers.enable = true;
}
```

Then `podman` works in the guest, and so do `docker`, `docker compose` and `/var/run/docker.sock`,
all of them podman's. Pulling, running, building and composing need no proxy settings of their own.
Without a disk, `igloo up` stops with a message saying to set one.

- **Images are kept.** Images, containers, volumes and networks are on the disk, under
  `/persist/containers`, and are still there after `igloo down` and `igloo up`. A container that was
  running is stopped. `docker system prune` frees what is no longer used.
- **What it reaches.** An image is pulled, and a container connects, through the
  [tunnel](network.md#the-tunnel), so both reach what the guest reaches. Under a list of sites,
  Docker Hub needs [`@docker-hub`](network.md#named-lists), and whatever a build downloads needs its
  own hosts listed.
- **The proxy's address is another one.** `127.0.0.1` in a container is the container's own, so with
  this option `HTTPS_PROXY` is `http://192.0.2.1:3129`, in the guest and in every container. It is
  the same tunnel. A container does not reach the broker's own port, `127.0.0.1:3128`, and so no
  [model server](credentials.md#model-servers-on-this-machine), unless it is run with
  `--network=host`.
- **Ports.** A port a container publishes, as `docker run -p 8080:80` does, is a port of the
  guest's. List it in [`ports`](#policy-settings) to reach it from the host.
- **It is podman, not Docker.** There is no Docker daemon, and `docker build` is podman's builder
  rather than BuildKit, so a build that needs something only BuildKit does may fail. Docker's own
  client is not installed. Over the socket it can run containers, but its builds start a BuildKit
  container that igloo does not set up to use the tunnel.

#### Package mirrors over plain HTTP

The tunnel carries HTTPS alone. Debian's and Ubuntu's images name `http://` mirrors, so `apt-get`
fails in them until the mirrors are changed, and the images may hold no certificates to check an
`https://` one with. igloo mounts the guest's certificates in every container and build step, at
`/run/igloo/ca-certificates.crt`, which `apt` can use until `ca-certificates` is installed:

```dockerfile
RUN find /etc/apt -name '*.sources' -o -name '*.list' | xargs sed -i 's|http://|https://|' \
 && echo 'Acquire::https::CaInfo "/run/igloo/ca-certificates.crt";' >/etc/apt/apt.conf.d/99igloo \
 && apt-get update && apt-get install -y --no-install-recommends ca-certificates \
 && rm /etc/apt/apt.conf.d/99igloo
```

Alpine's mirrors are `https://` and need nothing.

#### Names the broker answers

The broker answers some names itself, such as `github.com` and `api.github.com` for a
[`github` grant](credentials.md#github), with a certificate from an authority the guest trusts and
an image does not. Connecting to one from a container fails on the certificate unless the client is
given the mounted file:

- **Running a container**, igloo gives it: `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS` name the file,
  which curl, Python's own `ssl` and Node read. A client that reads neither needs its own setting,
  such as `REQUESTS_CA_BUNDLE` for Python's requests, or `GIT_SSL_CAINFO` for git.
- **Building an image**, these variables are not set. Declare the one the step needs:

  ```dockerfile
  ARG SSL_CERT_FILE
  RUN curl -fsSLO https://github.com/…
  ```

  and build with `--build-arg SSL_CERT_FILE=/run/igloo/ca-certificates.crt`. The Dockerfile still
  builds elsewhere without it, and the image keeps neither the variable nor the file.

## Policy

### Where policy comes from

The user layer's policy is `programs.igloo.policy`. A project's is `igloo-policy.nix` in its root
directory: a plain attribute set, not a function and not a NixOS module.

```nix
{
  network = [
    "@github"
    "@npm"
  ];
  ports = [ 5173 ];
  mem = 16384;
}
```

The file is evaluated under the same confinement as content, more tightly still: it can read itself
and the Nix store, and nothing else. There is no `lib`, no `config` and no `pkgs` in scope, so write
absolute paths out in full.

**Policy never comes from the workspace.** A file at `workspace/igloo-policy.nix` is refused, and
the launch stops:

```text
igloo: /…/demo/workspace/igloo-policy.nix is in the workspace, which the guest can write, so policy may not come from there. Move it to /…/demo/igloo-policy.nix.
```

The guest can write the workspace, so policy read from there would let the VM widen its own
boundary. Ignoring the file instead would leave you believing a setting applied that never did.

Every key is checked against the layer it is allowed in. A key in the wrong layer, an unknown key,
or a value of the wrong shape stops the launch with a message that names the file, the key, and
where it belongs. A message about the user layer names `programs.igloo.policy` rather than the
generated file.

### Policy settings

| Key             | Allowed in       | Default         | What it decides                                                 |
| --------------- | ---------------- | --------------- | --------------------------------------------------------------- |
| `mem`           | user and project | `4096`          | Guest memory, in MiB.                                           |
| `vcpu`          | user and project | `4`             | Guest CPUs.                                                     |
| `brokerMem`     | user and project | unset: no bound | The most memory the VM's broker may use, in MiB.                |
| `disk`          | user and project | unset: no disk  | The size of the VM's own disk, in MiB.                          |
| `network`       | user and project | `"none"`        | What the VM can reach: `"none"`, a list of sites, `"internet"`. |
| `ports`         | project          | `[ ]`           | Guest ports published on the host's loopback.                   |
| `context`       | project          | none            | Host folders the guest reads, at `/context/<name>`.             |
| `secrets`       | user and project | none            | Credentials, brokered or delivered.                             |
| `profiles`      | user and project | igloo's own     | What a brokered credential may do at a service.                 |
| `modelServers`  | user and project | none            | Model servers on this machine the broker may call.              |
| `upstreamProxy` | user and project | unset: direct   | The proxy the host side's connections go through.               |

**`mem`** and **`vcpu`** are positive whole numbers. Set in the user layer, they are the default for
every project. Set in a project, they replace it for that project alone, larger or smaller, so the
one project that builds something heavy can have more without every VM holding more. Nothing bounds
a project's value: its `igloo-policy.nix` is outside the workspace, so you wrote it, for your own
machine. `mem = 2048` is refused: QEMU hangs at exactly 2 GiB, with no output and no exit. Use 2047
or 4096.

`mem` is a ceiling, not a reservation. The host gives the VM memory as the guest first uses it, and
the guest hands back what it frees a few seconds later, so a VM holds roughly what its guest is
using. The guest's file cache counts as in use: after reading large files, a guest keeps them
cached, and the host holds that memory for as long as the guest keeps the cache.

**`brokerMem`** bounds the broker, the host process that holds a VM's brokered credentials and
carries its requests, as a positive whole number of MiB. A bounded broker uses no swap, so the bound
is all the memory it has. Like `mem`, a project's value replaces the user layer's. Unset in both,
the broker has no bound, as an agent running on the host would have none. Its memory grows with how
many requests and tunnels the guest has open at once, not with how much they carry, but for a call
to a model server whose `models` are listed, which it holds whole while it reads it: up to about 30
MiB for one at the 8 MiB limit. A bound set too low fails the requests that reach it. Either way, if
memory runs out the kernel kills the broker before anything else, and its unit starts it again. See
[Troubleshooting](troubleshooting.md#when-the-broker-is-killed).

**`disk`** gives the VM a disk of its own, mounted in the guest at `/persist`, as a positive whole
number of MiB: `disk = 20 * 1024;` is 20 GiB. Like `mem`, a project's value replaces the user
layer's. Unset in both, the VM has none, and `/workspace` and `/root` are the only places where what
the guest writes outlives a stop. Those two are directories of yours that the guest reaches through
the host, which is slow for many small files and keeps every file owned by you. The disk is an
ordinary filesystem that belongs to the guest, so it suits what the shares do not:
[a package store](#a-store-the-guest-adds-to), a database's files, container images.

The disk is one file, `.igloo/disk.img` in the project, which igloo creates at the next `igloo up`.
The guest formats it the first time it boots with it.

- **It takes the space the guest uses, not its size.** The file is sparse, and space the guest frees
  goes back to the host. `ls -l` shows its size, and `du -h .igloo/disk.img` what it takes.
- **A larger `disk` grows it** at the next `igloo up`, keeping what it holds. A smaller one is
  refused, since a disk cannot be cut short without losing what was at the end.
- **To start again with an empty disk**, run `igloo down` and delete `.igloo/disk.img`. Removing
  `disk` from the policy leaves the file where it is, unused, until you delete it.
- **What is on it is the guest's.** Like `/root`, it is written by whatever runs in the guest and is
  still there after `igloo down`. If you want a VM with nothing left over from the last one, delete
  the file as well.

**`network`** is `"none"`, `"internet"`, or a list of the sites the VM may reach, as in
`network = [ "@pypi" "docs.example.com" ];`, each a hostname or a
[named list](network.md#named-lists) of them. Set in the user layer, it is the default for every
project; set in a project, it replaces that default, a list included. The default is `"none"`, so
that whatever a VM reaches is something you wrote down: an agent needs `"internet"`, or a list,
before it can reach its model. `[ ]` reaches only what a brokered credential or a model server does.
[Network](network.md#network-modes) describes what each reaches, and
[listing sites](network.md#listing-sites) the rules a site follows.

**`sites`** defines named lists of sites, each a list of hostnames and other lists' `"@name"`s, as
`sites.base = [ "@github" "@nix" ];`, for a `network` to name as `"@base"`. Defining one lets
nothing through. igloo's own, such as `@npm` and `@pypi`, sit beneath both layers. The user layer
may define its own or replace one of igloo's by its name, as `sites.pypi = [ "pypi.example.com" ];`
does for a mirror; a project may define its own, for itself, and replace neither igloo's nor the
user layer's. [Named lists](network.md#named-lists) lists igloo's, and what `@github` lets out.

**`ports`** publishes guest ports on the host's loopback, as a number for the same port on both
sides or as `{ guest = 5173; host = 5174; }`. It is the project's alone.
[Network](network.md#published-ports) has the details.

**`context`** gives the guest a read-only view of folders on this machine, each at
`/context/<name>`:

```nix
context.notes = "/home/you/notes";               # the guest reads /context/notes
context.api = "/home/you/projects/api/workspace"; # another project's workspace
```

It is for context: another project's code, a subfolder of one, notes, documentation, without copying
them into the workspace and without putting two projects in one VM. It is the project's alone. A
link in the workspace does not do the same: the guest follows a link in its own filesystem, where a
folder of the host's is not. A name is letters, digits and `-`, at most 20 long, and a folder is an
absolute path, written as a string: a path written as `./notes` is copied into the Nix store when
the policy is evaluated, and is refused.

- **The guest cannot write it.** The host side serves it read-only, whatever the guest does with its
  mount, and a write fails with `EROFS`. You can keep editing it on the host.
- **It is live, almost.** A change on the host shows in the guest within about a second. A program
  in the guest that watches for changes, such as a test watcher or a dev server, is not told of one;
  it sees the new contents when it next reads them.
- **The guest reads all of it, and can send what it reads** anywhere the project's `network` lets it
  reach. A `.env` file, a token in a `.git/config`, or anything else under the folder goes with it.
- **Another project's workspace carries what that project's agent wrote.** If that project is the
  less careful of the two, what its agent wrote there reaches this one's as context, instructions
  included.
- **Some folders are refused**, at `igloo up`: one that does not exist or is not a folder, one in
  the Nix store, one inside a project's `.igloo/`, and one that holds a project anywhere beneath it,
  links not followed. A project's `.igloo/` holds the key the host reaches its VM with, and its
  guest's home, where its agents keep their logins; name that project's `workspace/`, or a folder in
  it, instead. The check is made at each launch, so a project made beneath a view while the VM runs
  is not caught until the next.
- **A change to `context` takes a restart.** Each folder is a share of the VM, so `igloo restart`
  applies a change, and `igloo up` against a running VM lists it.

**`secrets`** declares credentials. A project's own go to that project. The user layer's go to the
projects each one lists. [Credentials](credentials.md) covers both. A brokered credential names its
`profile`, the sets it allows for the whole account in `allow`, for a profile with repositories such
as `github` the sets it allows for each repository in `repos`, as
`repos."owner/repo" = [ "fetch" "read" ];`, and the hosts those sets reach in `hosts`, which have to
be exactly those: a profile whose update moves a host is refused rather than sending the key there.

**`profiles`** defines broker profiles by name, each the hosts a service's key goes to, how it is
sent at each, the variables its clients read a key from, and named sets of rules
([Profiles](credentials.md#profiles)). Defining one grants nothing: a credential chooses its sets.
igloo's own sit beneath both layers. The user layer may define its own, import one, or replace one
of igloo's by its name; a project may define its own, for itself, and replace neither igloo's nor
the user layer's.

**`modelServers`** names model servers listening on this machine's loopback, such as llama-server or
Ollama, that the VM may call through the broker. Like `secrets`, a project's own go to that project,
and the user layer's to the projects each one lists. A server's `models` limits the models a call to
it may name, for a server such as llama-swap that loads whichever model is asked for.
[Model servers on this machine](credentials.md#model-servers-on-this-machine) covers them.

**`upstreamProxy`** is the proxy the broker reaches everything but a model server through, and Nix's
evaluation its downloads, for a network that lets nothing out any other way: a URL such as
`"http://proxy.example:3128"` or `"socks5h://proxy.example:1080"`, or, for one that authenticates,
`{ url; user; password; }` with the password read as a credential's `source` is. Like `mem`, a
project's value replaces the user layer's, and a project's `null` connects directly.
[Network](network.md#an-upstream-proxy) has the schemes and what each one changes.

### A user layer's policy

```nix
{ config, ... }:
{
  programs.igloo.policy = {
    mem = 8192;
    vcpu = 6;
    sites.base = [
      "@github"
      "@nix"
    ];
    network = [ "@base" ];
    secrets.openrouter = {
      source.command = [
        "pass"
        "show"
        "openrouter/api-key"
      ];
      mode = "broker";
      profile = "openrouter";
      hosts = [ "openrouter.ai" ];
      allow = [ "models" ];
      projects = [ "${config.home.homeDirectory}/projects/demo" ];
    };
  };
}
```

## Templates

Templates are the files each of your projects starts with: editor settings, a starter
`igloo-policy.nix`, the instructions your agents read. You declare them in named sets, each a
directory or a list of them, and `igloo init` writes one set into each project it creates:

```nix
programs.igloo.templates = {
  default = ./igloo/templates/base;
  rust = [ ./igloo/templates/base ./igloo/templates/rust ];
  no-agents = [ ./igloo/templates/base ./igloo/templates/no-agents ];
};
```

`igloo init --template rust` writes the set named `rust`, and `igloo init` alone writes the one
named `default`. With no set named `default`, `init` alone writes none and names the sets there are.
A name no set has fails `init` before it creates anything, naming the sets, and so does `--template`
when you declare no templates. A set's name is made of letters, digits, `_`, `.` and `-`, and starts
with a letter, a digit or `_`.

A lone directory is the set named `default`, so this declares one set:

```nix
programs.igloo.templates = ./igloo/templates;
```

Each directory is laid out like a project's root, so each file's path in it is its path in the
project:

```
igloo/templates/base/
├── .vscode/
│   └── settings.json
├── igloo-policy.nix
└── workspace/
    ├── CLAUDE.md
    └── AGENTS.md -> CLAUDE.md
```

So a set can carry the project's two layer files, and each kind of project can start from a
configuration of its own. The `no-agents` set above might hold an `igloo.nix` that
[leaves out](#the-projects-igloonix) an agent your user layer gives every VM:

```nix
# igloo/templates/no-agents/igloo.nix
{
  igloo.userPackages.claude-code.enable = false;
}
```

A set that is a list is made of [layers](#layers), which is how several sets share a file.

A template is written once. From then on the file is the project's, to edit or delete, and a later
change to the template reaches new projects only.

`igloo ls --all` shows how each project's files
[compare](getting-started.md#igloo-ls---all---verbose) with the set it was made from.

### Layers

A set can be a list of directories, its layers, and holds the files of all of them. Your
configuration makes them one directory when it is built, so `igloo init` and `igloo ls --all` see
one set like any other.

- **A later layer's file replaces an earlier one's** at the same path, and so does a link. The file
  is replaced whole: nothing is merged inside it.
- **A link is replaced, not followed.** Where one layer has `AGENTS.md -> CLAUDE.md` and a later one
  a file `AGENTS.md`, the set holds that file, and `CLAUDE.md` is as it was.
- **A directory and a file do not replace each other.** A path that is a directory in one layer and
  a file or a link in another fails the build, which names the set and the path.
- **A layer cannot remove a file.** If a set needs all of `base` but one file, move that file to a
  directory of its own, and list it in the sets that want it.

Modules that define the same set join their layers, so one host's configuration can add to a set
that all of them share:

```nix
# In the laptop's own module
programs.igloo.templates.default = lib.mkAfter [ ./igloo/templates/laptop ];
```

`lib.mkAfter` puts the layer last, so its files win. Without it, the order follows the order your
modules are imported in, which is easy to change without meaning to.

### Values

A template can leave a value to be filled in, written as a name between two `@`:

```jsonc
// igloo/templates/base/.vscode/settings.json
{
  "window.title": "@project_name@",
  "terminal.integrated.cwd": "@project_root@/workspace",
  "cSpell.language": "@language@",
}
```

| Placeholder      | Filled in with                                         |
| ---------------- | ------------------------------------------------------ |
| `@project_root@` | The project's root, as an absolute path.               |
| `@project_name@` | The project's label, which is its directory's name.    |
| `@at@`           | `@` itself, for text that would read as a placeholder. |
| any other `@…@`  | The value given as `--set name=value` to `igloo init`. |

```
$ igloo init ~/projects/atlas --set language=en-GB
igloo: atlas initialised at /home/you/projects/atlas (cid 1125672963)
templates (default)
  wrote    .vscode/settings.json
  wrote    igloo-policy.nix
  linked   workspace/AGENTS.md -> CLAUDE.md
  wrote    workspace/CLAUDE.md
```

A name is made of letters, digits and `_`, and does not start with a digit. Anything else between
two `@` is left as it is, an email address and `@scope/package@1.2.3` included. Text that does have
that shape and is not meant as a placeholder, such as the handle `@you@example.com`, is written
`@at@you@at@example.com`.

Every template of the set is filled in before anything is created. One that names a value `init` was
not given fails it, with the template and the name, and then nothing is created, the project's
directory included. A value given with `--set` when `init` writes no set fails it too.

A value your configuration knows, such as a package's store path, needs no placeholder left for
`init`. Build the directory with it already in place, here for a `settings.json` holding
`"nix.formatterPath": "@nixfmt@"`:

```nix
{ lib, pkgs, ... }:
{
  programs.igloo.templates.default = pkgs.runCommand "igloo-templates" { } ''
    cp -r ${./igloo/templates/base} $out
    chmod -R u+w $out
    substituteInPlace $out/.vscode/settings.json \
      --replace-fail '@nixfmt@' '${lib.getExe pkgs.nixfmt}'
  '';
}
```

### What `init` writes, and what it leaves

- **Only into a project it creates.** In a directory that is already a project, `init` writes no
  template, and says so.
- **Never over what exists.** The directory may already hold files of yours. A template whose target
  is there already is skipped, and `init` prints `skipped` for it. A link counts as there even when
  it leads nowhere.
- **Never through a link.** If a directory in the project that a template would be written into is a
  link, `init` fails before it creates anything.
- **Files are written with mode 0644**, less what your umask takes, whatever the template's mode. A
  template in the store is read-only, and its copy has to be editable. A template that is executable
  is not executable in the project.
- **A link is made as a link**, with the same target, which is how `AGENTS.md` above stays the same
  file as `CLAUDE.md`. Build the directory with `cp`, as above, rather than `pkgs.linkFarm`, whose
  every file is a link into the store.
- **Only text is filled in.** A file that is not UTF-8, or that holds a NUL byte, is copied byte for
  byte, and so is any file with no placeholder in it.
- **A directory is made for the files in it.** An empty one in the templates is not created.

## Project roots

igloo keeps no list of your projects: a project is a directory with a marker in it, so one that is
moved or deleted leaves nothing behind to go stale. For `igloo ls --all` to list them, name the
directories they are in:

```nix
programs.igloo.projectRoots = [ "~/projects" ];
```

Each is a string, an absolute path or one starting with `~/`, and the projects directly under it are
listed. One further down is not: name the directory it is in as well. This decides what is listed
and nothing else. A project outside every root works the same.

## Applying a change

The layers are read every time a VM boots, and only then. A VM that is already running keeps the
configuration it booted with: run `igloo down` and then `igloo up` to apply a change. `up` against a
running VM lists what has changed since it was launched; see
[the drift report](troubleshooting.md#the-drift-report).

## Known limits

- A project's `igloo.nix` can import from the workspace but not from beside itself.
- Content is evaluated without network access, so a package from another flake has to come through
  `programs.igloo.guest.packages`.
- A source no binary cache has must be built by you before `igloo up` will use it. Nothing roots it
  afterwards, so garbage collection can remove it, and the next build that needs it stops again.
- `programs.igloo.policy` is freeform, so home-manager accepts a misspelt key and igloo refuses it
  at the next launch.
