# Getting started

This page assumes igloo is [installed](install.md) and `igloo doctor` passes.

## A first project

```sh
igloo init ~/projects/demo
cd ~/projects/demo
echo '{ network = "internet"; }' > igloo-policy.nix
igloo up
igloo attach
```

`init` creates the project. The `echo` writes its policy, which lets the VM reach any public site.
Without it the VM reaches nothing, and [Network](network.md#network-modes) has what lies between.
`up` builds the VM and boots it. The first build takes minutes on a cold store, and later ones reuse
what is already built. `attach` opens a shell in the VM, landing in `/workspace`. Leaving the shell
leaves the VM running. From the project directory on the host:

```sh
igloo ls     # what is running, and how much memory each VM holds; --all adds stopped projects
igloo down   # power this project's VM off
```

The workspace is an ordinary directory on the host. To work on an existing repository, clone it into
`workspace/` before the first `up`. The VM has only the guest core's packages until a layer adds
more, so it has no agent yet: [Configuration](configuration.md) covers adding packages, and
[Credentials](credentials.md) covers giving an agent a model to call.

## What a project is

A project is a directory holding the marker `.igloo/project.json`. Every command except `init` finds
its project by walking up from the current directory, the way `git` finds a repository, so they work
from any subdirectory. A project cannot be inside another project's `workspace/` or `.igloo/home/`:
that project's guest writes there, so it could write the marker and a policy beside it. Every
command refuses one, `init` included. For the same reason a project's `workspace/` and
`.igloo/home/` have to be directories, not symlinks to somewhere else: the guest writes wherever the
link leads. `init`, `up` and `attach` refuse one.

```text
demo/
├── igloo.nix              the project's content layer (optional)
├── igloo-policy.nix       the project's policy layer (optional)
├── .igloo/                igloo's own state; not shared with the guest
│   ├── project.json       the marker
│   ├── .gitignore         `*`, so none of this is committed
│   ├── home/              the guest's /root
│   ├── disk.img           the guest's disk, if the policy gives it one
│   ├── ssh/               the key the host connects to the guest with
│   ├── runner/            the generated flake that builds this VM
│   ├── runners/current    a garbage-collector root for the VM's closure
│   ├── runners/inputs/    one for the source of each of igloo's flake inputs
│   ├── launched-from.json what the running VM was launched from
│   └── logs/              one directory per launch, and `latest`
└── workspace/             the guest's /workspace
```

`init` creates the marker, `.igloo/` with `home/` and its `.gitignore`, and `workspace/`. It does
not create either layer file. A project with neither is normal, and gets the guest core plus your
user layer. [Configuration](configuration.md) describes both files, and
[templates](configuration.md#templates), which are files of your own that `init` writes into each
new project.

A project's identity is its canonical root path, with symlinks resolved. The guest's CID — the
address of its management channel — is derived from that path, and so is the name of each systemd
unit the VM runs as. Moving or renaming a project directory makes it a different project, so run
`igloo down` before moving one. A VM left running under the old path still shows in `igloo ls` and
stops with `igloo down --all`.

A project's _label_ is its directory's name. It is what `igloo ls` shows and what the guest's
hostname is made from, with anything other than lowercase letters, digits and `-` replaced by `-`.
Two projects can share a label.

To remove a project, `igloo down` it and delete the directory.

## What the guest sees

| Guest path   | Host source       | Notes                                            |
| ------------ | ----------------- | ------------------------------------------------ |
| `/workspace` | `workspace/`      | Read-write. Where a login shell starts.          |
| `/root`      | `.igloo/home/`    | Read-write, and kept across boots.               |
| `/nix/store` | the host's store  | Read-only, and holding only this VM's closure.   |
| `/persist`   | `.igloo/disk.img` | Only with `disk` set. A disk of the guest's own. |

Everything else is a tmpfs, built fresh on every boot. A file written outside `/workspace` and
`/root` is gone after `igloo down`, and so is anything installed imperatively. Packages come from
the layers instead.

A project whose policy sets [`disk`](configuration.md#policy-settings) has one more place that is
kept: `/persist`, a filesystem of the guest's own, for what the two shares hold badly, such as
[a Nix store the guest adds to](configuration.md#a-store-the-guest-adds-to) and
[container images](configuration.md#containers).

`/root` is where state that should outlive a boot lives: shell configuration in `~/.bash_profile`,
each agent's configuration and history, and the guest's SSH host keys. It is also written by
whatever runs in the guest, so treat its contents as untrusted on the host.

The guest has no network card. What it can reach goes through the broker on the host, as
[Network](network.md) describes.

Some things do not work inside the guest:

- **Nix builds.** The store is read-only, so `nix build`, `nix profile install` and `nix-env` fail,
  unless the project has [a store the guest adds to](configuration.md#a-store-the-guest-adds-to).
  Add packages to a layer and run `igloo restart`.
- **Containers**, unless the project turns them [on](configuration.md#containers).
- **An agent's own self-update.** It installs a second copy into `/root`, which then shadows the one
  the layer provides and no longer changes when the layer does. Update agents through the layer.

## Commands

Every command except `init` acts on the project found from the current directory. `--cid` applies to
all of them, and is described [below](#--cid).

### `igloo init [dir] [--template name] [--set name=value]…`

Create the project skeleton in `dir`, or in the current directory if `dir` is omitted. `dir` is
created if it does not exist. `init` is idempotent: an existing marker is left alone. It prints the
project's label, root and CID, and the paths of the two layer files. If the project is somewhere
other than the current directory, it prints the `cd` that reaches it.

When it creates a project, `init` also writes a set of your [templates](configuration.md#templates)
into it, and prints a line for each:

```
$ igloo init ~/projects/atlas --set language=en-GB
igloo: atlas initialised at /home/you/projects/atlas (cid 1125672963)
templates (default)
  wrote    .vscode/settings.json
  wrote    igloo-policy.nix
  linked   workspace/AGENTS.md -> CLAUDE.md
  skipped  workspace/CLAUDE.md (exists)
```

`--template name` chooses the set. Without it, `init` writes the set named `default`, or none if
there is no such set, and then names the sets there are. A name no set has fails `init`, and then
nothing is created, not even `dir`.

`--set name=value` gives a template the value it spells `@name@`, and is repeated for more than one.
A template that names a value `init` was not given fails it, and then nothing is created. In a
directory that is already a project `init` writes no template.

### `igloo up`

Build the VM and start it, then wait until it answers on its management channel. A launch reads the
layers, fetches the project's credentials, builds the VM, starts its shares, boots it, and starts
the broker and the published ports if the project has any. Each step is recorded in a
[boot record](troubleshooting.md#boot-records).

A credential source that asks for a passphrase or a hardware-key touch asks on the terminal that ran
`up`, before the build.

`up` against a VM that is already running builds nothing and starts nothing beyond restarting a
broker or a published port that has stopped. If the configuration changed since the VM was launched,
it lists what changed; see [the drift report](troubleshooting.md#the-drift-report).

The VM does not belong to the `igloo` process. It runs as transient systemd user units in a slice of
its own, so closing the terminal or killing `igloo` does not touch it.

### `igloo attach`

Open a shell in the VM, running `up` first if the VM is not running. Each `attach` is a new session,
so several terminals can attach to one VM. Exiting the shell ends the session and leaves the VM
running. The exit status is the shell's.

### `igloo restart`

Build the VM from the layers as they are now, then stop it, start it again and open a shell, as
`attach` does. The exit status is the shell's. This is how a changed layer reaches a running VM.

The new VM is built, and its disk checked, before the old one stops. A layer that fails to evaluate
or build, or a `disk` smaller than the disk already is, fails `restart` and leaves the running VM as
it was. A VM that is not running is started, as `attach` starts it.

The credentials are fetched after the build rather than before it, since the running VM holds the
previous values until it stops. A source that asks for a passphrase asks once the build is done.

### `igloo down [--all]`

Power the guest off and stop its units. The guest gets a power-button event and 30 seconds to shut
down cleanly, so writes it has cached against the shares are flushed. After that its units are
killed. Credential values held for the VM on the host are removed at the same time.

`down` reads no configuration, so a mistake in a layer file never makes a running VM unstoppable.

`--all` stops every VM your user manager is running, concurrently, including ones whose project
directory has since moved or been deleted.

### `igloo ls [--all] [--verbose]`

List the VMs your user manager is running, with their status, uptime, memory, broker and project
root. Status is `running`, `starting`, or `broken`. A broken VM is a half-started one: its virtio-fs
daemons are running and its QEMU is not. `igloo down` clears it. Memory is shown for every VM
because a VM nobody has attached to for days still holds what its guest is using, file cache
included. The broker column is `-` for a VM without one, and otherwise says whether it is up, how
often it has been restarted, and how many of the VM's processes were killed for memory; see
[Troubleshooting](troubleshooting.md#when-the-broker-is-killed).

`--verbose` adds each VM's CID, systemd slice and runtime directory.

`--all` lists projects instead, stopped ones included: those directly under each directory
[`programs.igloo.projectRoots`](configuration.md#project-roots) names, and any other whose VM is
running, marked as outside them.

```
$ igloo ls --all
NAME   STATUS   LAST LAUNCH      DISK  TEMPLATES                   PROJECT
atlas  running  3h 12m ago       4.1G  default: 3 same, 1 differs  /home/you/projects/atlas
notes  stopped  never            -     default: 4 same             /home/you/projects/notes
parse  stopped  12d 4h ago       812M  rust: 5 same                /home/you/projects/parse
```

- **`LAST LAUNCH`** is when the newest launch on record began, with `failure` or `interrupted` if it
  ended that way. `unfinished` is one still going, or killed before it could say how it ended.
- **`DISK`** is what the VM's disk takes on the host, which is less than the size it was given.
- **`TEMPLATES`** compares the project's files with the set of templates it was made from, as the
  set is now. A file is the `same`, `differs`, is `missing`, or is `not checked`, for a template
  that takes a value given as `--set`, which igloo does not keep. A file differs whether the project
  changed it or the template did.

`--all --verbose` adds a line for each file. The listing only reads: a template is still written
once, by `init`. It evaluates nothing, so it does not say whether a running VM's configuration has
changed; `igloo up` in the project does.

### `igloo log`

Show the broker's log: what the guest asked to reach, and what was refused and why. It is the first
place to look when an agent cannot reach something.

```
$ igloo log
2026-01-12 09:14:02  tunnels   to pypi.org
2026-01-12 09:14:02  started   the broker, holding GITHUB_TOKEN
2026-01-12 09:14:31  opened    pypi.org:443 at 151.101.0.223
2026-01-12 09:15:07  REFUSED   example.com:443: example.com is not a destination this VM may reach (403)
```

Without a flag it prints the newest log there is and ends, whether or not the VM is running. A VM
with `network = "none"` and no brokered credential has no broker, and no log.

- **`--follow`**, or `-f`, goes on to what is written next, across a restarted broker and a new
  boot, until you stop it.
- **`--refused`** shows only what the broker refused.
- **`--host name`** shows only what was asked of that host or a name beneath it: `github.com` takes
  in `api.github.com`.
- **`--credential name`** shows only requests made with that credential.
- **`--event name`** shows only that event, by its name in the
  [log itself](credentials.md#pointing-an-agent-at-the-broker): `allow`, `deny`, `tunnel-deny` and
  so on.

The last three may each be given more than once, for any of the values. Different flags narrow one
another. Times are in this machine's time zone. The guest chose much of what the log holds, such as
the names it asked for, so `igloo log` leaves out control characters, which reading the file with
`cat` or `tail` does not.

Inside the guest, `igloo-refused` lists what the broker refused most recently and why, and an
interactive shell's prompt says when something new was:
[what was refused, from inside the guest](credentials.md#what-was-refused-from-inside-the-guest).

### `igloo fallback`

Open a sandbox on the host with the same `/workspace` and `/root`, for when the VM will not boot.
See [Troubleshooting](troubleshooting.md#igloo-fallback).

### `igloo profile check <name>`

Check a broker profile against its service's spec: what each set allows there, by group, the rules
that match nothing, the writes nothing allows, and what each host comes to. The profile is named as
`up` would find it, igloo's, the user layer's or the project's, or given as JSON with `--file`. See
[Credentials](credentials.md#reviewing-a-profile-against-its-spec).

### `igloo doctor`

Check the host's prerequisites. See [Install](install.md#check-the-host).

### `igloo report [record]`

Print what a bug report needs, as markdown: the version, `doctor`'s output and the latest launch's
boot record, or the one named by its id or directory, with what identifies you and your machine
replaced. See [Troubleshooting](troubleshooting.md#reporting-a-bug-with-igloo-report).

### `--cid`

```sh
igloo up --cid 70000
```

Override the guest's CID, which is otherwise derived from the project's path. Use it only when two
projects' derived CIDs collide, which shows as the second VM's QEMU exiting during boot. The
override is not remembered, so pass the same `--cid` to every command for that project: `up`,
`attach`, `down` and `fallback`. Pick a value from 65536 to 4294967294. `ls` cannot read a smaller
one back, and shows such a VM with no CID. `init`, `ls`, `doctor`, `report` and `down --all` ignore
`--cid`.

### Built-in flags

The CLI library adds flags to every command: `--help` (`-h`), `--version` (`-v`),
`--completions <bash|zsh|fish|sh>` to print a shell completion script, `--wizard` to build a command
interactively, and `--log-level`.

## Known limits

- The only way into a VM is `igloo attach`. Nothing sets up SSH configuration for other tools to
  connect with.
- A changed layer applies only when the VM next boots. `up` says when that is pending, but does not
  apply it.
- A CID collision between two projects is possible, if unlikely, and is resolved by hand with
  `--cid`.
