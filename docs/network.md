# Network

## No network card

No guest has a network card, under any network mode. Its only way out is the _broker_: one process
per VM, running on the host, which the guest reaches through two ports on its own loopback. Those
ports are forwarded over the VM's management channel, so there is no network between the host and
the guest for anything else to use.

| Guest address    | What answers there                                                                                 |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| `127.0.0.1:3128` | The broker itself, which makes requests with [credentials](credentials.md) the guest never holds.  |
| `127.0.0.1:3129` | The tunnel: an HTTPS proxy to the destinations policy allows, and to the names the broker answers. |

A VM gets a broker only if it has a brokered credential, a
[model server](credentials.md#model-servers-on-this-machine) or somewhere to tunnel to. One with
none of them has nothing listening on either port, and reaches nothing at all.

When the VM can tunnel, or its broker answers a name, every login session in the guest gets:

```sh
HTTPS_PROXY=http://127.0.0.1:3129
https_proxy=http://127.0.0.1:3129
NODE_USE_ENV_PROXY=1
NO_PROXY=127.0.0.1,localhost,::1
no_proxy=127.0.0.1,localhost,::1
```

Both spellings are set because tools disagree on which they read. `NODE_USE_ENV_PROXY` is needed
because Node's built-in `fetch` ignores the proxy variables without it. `NO_PROXY` keeps loopback
direct, where the broker and any server the guest runs for itself are listening.

With [`igloo.containers`](configuration.md#containers) on, both proxy variables name
`http://192.0.2.1:3129` instead: a second address of the guest's own for the same tunnel, which a
container can reach where `127.0.0.1` would be its own loopback.

The guest resolves no names itself. The tunnel resolves each destination on the host, as the broker
resolves every name it reaches: from the host's `/etc/hosts`, and through the nameservers in its
`/etc/resolv.conf`, which under systemd-resolved is resolved's stub. It does not go through nscd or
any NSS module the host configures. On a host that replaces `/etc/resolv.conf` when its network
changes, rather than rewriting it, a running broker keeps the nameservers it started with until
`igloo down` and `igloo up`.

## Network modes

`network` is `"none"`, `"internet"`, or a list of sites. They differ only in what the broker allows.

| `network`       | The tunnel reaches  | Brokered credentials and model servers |
| --------------- | ------------------- | -------------------------------------- |
| `"none"`        | nothing             | refused                                |
| `[ "@pypi" … ]` | the sites listed    | allowed                                |
| `[ ]`           | nothing             | allowed                                |
| `"internet"`    | any public hostname | allowed                                |

The default is `"none"`: a VM reaches nothing until you say otherwise. To let one project's VM reach
the internet, write this in its `igloo-policy.nix`:

```nix
{
  network = "internet";
}
```

or, for every project, set it in your home-manager configuration:

```nix
{
  programs.igloo.policy.network = "internet";
}
```

`igloo up` says so when a VM reaches nothing because neither file chose. Writing `network = "none";`
makes that the choice, and ends the note.

- **`"none"`** reaches nothing. A project with a brokered credential or a model server under
  `"none"` is refused, so that nobody believes a VM can reach something it cannot. A delivered
  credential is allowed.
- **A list of sites** reaches the sites listed and whatever the VM's brokered grants allow
  ([listing sites](#listing-sites)). A brokered credential's upstream does not need to be listed,
  because the broker reaches it itself rather than through the tunnel. The hosts a granted profile's
  chosen sets reach, such as `github.com`, `api.anthropic.com`, `openrouter.ai` or `api.runpod.io`,
  are reached through the tunnel but answered by the broker, so they need no listing either; each
  one listed also lets through the reads the grant does not cover there, with no credential. A model
  server is reached the same way as an upstream, so `network = [ ];` with a model server reaches
  that server and nothing else. With no sites, no brokered credential and no model server, `[ ]`
  reaches nothing, and igloo prints a note saying `"none"` says so more plainly.
- **`"internet"`** reaches any public hostname.

A project's `network` replaces the user layer's, whole: a list in a project is not added to the user
layer's list, it is used instead of it. With neither set, a VM gets `"none"`.

### What a list stops, and what it doesn't

The danger a list guards against is something the agent read, a web page or a package's README,
telling it to send your files somewhere. Under `"internet"` one `curl` to any address does it; a
list stops that `curl`.

It doesn't stop an attacker who plans for the list, because several useful hosts accept uploads from
anyone with an account, and the instructions can carry the attacker's own key: a push to their
repository on `github.com`, a package published to `registry.npmjs.org`. And a list bounds the VM's
own connections, not what a provider does for a model: a model call may use the provider's own
tools, such as web search, web fetch or an MCP connector, and through them workspace data can reach
any address ([what the broker checks](credentials.md#what-the-broker-checks)). A list makes taking
data harder and visible in [the broker's log](#seeing-what-was-refused); it doesn't make it
impossible.

## The tunnel

The tunnel is an HTTP proxy that accepts `CONNECT` to a hostname on port 443, and nothing else. The
connection inside it is end-to-end TLS between the guest and the destination, so the tunnel cannot
read it, and polices only where it goes.

The exception is a name the broker answers: each host of a granted
[profile](credentials.md#profiles) that its chosen sets reach: `github.com`, `api.github.com` and
`uploads.github.com` for [`github`](credentials.md#github), `api.anthropic.com` for
`anthropic-messages`, `openrouter.ai` for `openrouter`, `api.runpod.io` and `api.runpod.ai` for
[`runpod`](credentials.md#runpod), `mcp.runpod.io` for [`runpod-mcp`](credentials.md#runpod-mcp),
and those of a profile you define. A host no chosen set reaches is not answered. Each is answered by
its name alone; there is no path of the broker's port that reaches one. A `CONNECT` to one reaches
the broker rather than the host, under every mode, and the broker is the other end of the TLS, with
a certificate from an authority the guest trusts. A read the grant does not cover is sent on to the
host with no credential where the tunnel would have reached that name: under `"internet"`, or
listed.

- **Port 443 only.** No other port, no plain HTTP, no SSH, no UDP, no DNS and no ICMP, so `ping`,
  `dig` and `git` over SSH do not work. A [`github` grant](credentials.md#github) choosing `fetch`
  or `push` rewrites GitHub's SSH remotes to HTTPS, which the broker answers.
- **Hostnames only.** A `CONNECT` to an IP address is refused.
- **Under a list, the TLS session is for the name listed.** A CDN serves many sites from the same
  addresses and picks one by the server name in the TLS handshake, so a listed name on a CDN could
  otherwise carry a site that is not listed. The tunnel reads that name before anything is sent on,
  and closes a session whose name is another host, or that names none. Two things it does not stop:
  a site named only in the HTTP `Host` header inside the encryption, which many CDNs refuse anyway,
  and a connection that is not TLS at all, such as `ssh` to `ssh.github.com:443`, which is let
  through to the listed name. A connection using Encrypted Client Hello is held to its visible name,
  so listing a CDN's ECH front, such as `cloudflare-ech.com`, reaches every site behind it. Under
  `"internet"`, which reaches any public name anyway, the tunnel reads no server name.
- **Public addresses only, under every mode.** The tunnel resolves the name on the host and checks
  every address it gets back. It refuses loopback, the private ranges, link-local addresses —
  including the cloud metadata address — carrier-grade NAT, the benchmarking range, multicast and
  reserved addresses, their IPv6 equivalents, any of them carried in an IPv6 address — mapped,
  translated or behind NAT64 — every IPv6 address outside global unicast, 6to4 and Teredo, and every
  address of the host's own. So under `internet` too, the guest cannot reach the host or its LAN.
  The connection is made to the address that was checked, so a name that changes its answer between
  two lookups gains nothing.
- **Clients have to use the proxy.** Anything that ignores `HTTPS_PROXY` has no route out. Most
  package managers and HTTP libraries honour it; a tool with its own proxy setting may need it set
  there.

What the address check cannot cover: a listed name that resolves to a publicly routable address that
is private to a VPN the host is connected to. By every test available on the host it is a public
address, so it is reachable.

## Listing sites

A list in `network` names each site the VM may reach, in either layer, as a hostname or as a
[named list](#named-lists) of them, `"@name"`. In your home-manager configuration it is the list for
every project that sets no `network` of its own:

```nix
{
  programs.igloo.policy.network = [ "@github" "@npm" ];
}
```

and a project lists what it uses in its `igloo-policy.nix`, in place of that one:

```nix
{
  network = [
    "@github"
    "@pypi"
    "docs.example.com"
  ];
}
```

A site is a hostname alone: no scheme, no port and no wildcard. It matches exactly, ignoring case.
There is no suffix matching, so `pypi.org` allows neither `www.pypi.org` nor
`files.pythonhosted.org`. A registry's downloads often come from a different host than its index,
and both have to be listed, which is what igloo's named lists do for you.

[`@github`](#github) lets data out unless a GitHub grant answers GitHub's names: read its entry
before you list it.

### Named lists

A named list is a shorthand: `network = [ "@pypi" "docs.example.com" ];` means
`[ "pypi.org" "files.pythonhosted.org" "docs.example.com" ]`. igloo ships these:

| List          | Hosts                                                                                         | For                                                                                 |
| ------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `@cargo`      | `index.crates.io`, `static.crates.io`, `static.rust-lang.org`                                 | cargo's crates, and the toolchains rustup installs                                  |
| `@docker-hub` | `registry-1.docker.io`, `auth.docker.io`, `production.cloudfront.docker.com`                  | pulling an image from Docker Hub, as podman or docker does                          |
| `@github`     | `github.com`, `api.github.com`, `codeload.github.com`, `release-assets.githubusercontent.com` | cloning, archives, releases' files, and the API nix's `github:` inputs and `gh` use |
| `@go`         | `proxy.golang.org`, `sum.golang.org`                                                          | Go modules, and the checksum database                                               |
| `@nix`        | `cache.nixos.org`, `channels.nixos.org`, `releases.nixos.org`                                 | the binary cache, and nixpkgs as the flake registry names it                        |
| `@npm`        | `registry.npmjs.org`                                                                          | npm, bun, pnpm and yarn, and packages that install a binary as another package      |
| `@playwright` | `cdn.playwright.dev`, `playwright.download.prss.microsoft.com`                                | Playwright's Firefox and WebKit, not Chromium                                       |
| `@pypi`       | `pypi.org`, `files.pythonhosted.org`                                                          | uv and pip                                                                          |
| `@uv-python`  | `releases.astral.sh`                                                                          | the Pythons uv downloads                                                            |

Each list is checked by running its tools through a proxy that records every host they reach
(`scripts/site-lists.ts`, run on a schedule in igloo's CI), and a host outside the list fails the
check. One host is left out on purpose: `storage.googleapis.com`, where anyone with a Google account
can put a file, with a key the instructions an agent read can carry. A large Go module comes from
there, and so does a toolchain that `GOTOOLCHAIN` downloads, and Playwright's Chromium. A project
that needs one lists `storage.googleapis.com` itself, knowing what it allows; Go from the guest's
own packages, with `GOTOOLCHAIN=local`, downloads no toolchain. A flake whose inputs are on GitHub
needs `@github` beside `@nix`.

The lists are in igloo's `nix/sites/`, and the flake exports them as `siteLists`. When an igloo
release adds a host to one, every project naming it reaches that host after the upgrade, so the
release notes say so.

#### Your own lists

`sites` defines lists by name, in either layer. An entry is a hostname, or another list's `"@name"`:

```nix
{
  programs.igloo.policy = {
    sites.base = [ "@github" "@nix" ];
    network = [ "@base" ];
  };
}
```

A project's `network` replaces the user layer's whole, so to start from a list you share, name it:

```nix
# a Rust project's igloo-policy.nix
{
  network = [ "@base" "@cargo" ];
}
```

- **The user layer may replace one of igloo's** by defining a list of its name, as
  `sites.pypi = [ "pypi.example.com" ];` does for a mirror. Every project naming `@pypi` then gets
  the mirror, and so does a list naming it.
- **A project may define its own and replace neither igloo's nor the user layer's**, so that a name
  means the same in every project. The user layer's `network` cannot name a project's list.
- **The `@` is required.** A bare word, such as `wiki`, is a hostname.
- **A list may name other lists.** A name no list has is refused, saying which lists there are, and
  so is a list that contains itself, through any number of others.
- **Defining a list lets nothing through.** A VM reaches a list's hosts only where a `network` names
  it.

The broker never sees a name: igloo expands every list before it starts the VM, so the broker is
given hostnames, as if you had written them out.

#### `@github`

Almost no project works without GitHub, but listing it has a cost. **Without a GitHub grant,
`@github` lets data out**: a listed `github.com` is a tunnel igloo cannot see into, so a push to
anyone's repository with that person's token, which instructions the agent read can carry, looks
like a clone. The same goes for `api.github.com`.

A [`github` grant](credentials.md#github) is the safer way to use GitHub. With one, the broker
answers `github.com` and `api.github.com` itself wherever the grant's chosen sets reach them: a read
the grant does not cover is sent with no credential, and a write the grant does not cover is refused
([what the broker checks](credentials.md#what-the-broker-checks)), so listing `@github` adds only
the reads and downloads the grant does not. A grant choosing only `fetch` reaches `github.com`, so
`api.github.com` stays a plain tunnel; one that also chooses `read` reaches both.

## An upstream proxy

On a network where every connection out has to go through a proxy, name it in `upstreamProxy`. The
broker then makes its connections through it: the requests it sends with a brokered credential, the
reads it sends on without one, and every tunnel. So does the Nix evaluation `igloo up` runs on the
host, when it downloads an input the store does not have yet. A model server on this machine is
still reached directly.

```nix
{
  programs.igloo.policy.upstreamProxy = "http://proxy.example:3128";
}
```

Set in the user layer, it is the default for every project. A project's `igloo-policy.nix` replaces
it with a proxy of its own, or with `upstreamProxy = null;` to connect directly. Neither the broker
nor the evaluation takes a proxy from your environment: `HTTPS_PROXY` in your session does not reach
them, and this setting is the only one they use.

| Scheme       | What the broker speaks to the proxy | Who looks up a destination's name   |
| ------------ | ----------------------------------- | ----------------------------------- |
| `http://`    | HTTP `CONNECT`                      | the proxy                           |
| `https://`   | HTTP `CONNECT`, over TLS to it      | the proxy                           |
| `socks5://`  | SOCKS5                              | the broker, which sends the address |
| `socks5h://` | SOCKS5                              | the proxy                           |

The URL is a scheme, a host and a port, which is required, and nothing else. An IPv6 address goes in
brackets: `http://[2001:db8::1]:3128`. An `https://` proxy's certificate is checked against Bun's
own list of authorities, so one from a company's own authority is not accepted, and a proxy that
decrypts what it carries is not supported.

A proxy that asks for a user name and password takes them in an attribute set. The password is read
from a file or a command, as a credential's [`source`](credentials.md) is, and never written in the
URL, which is refused if it carries one: the user layer is in the Nix store, and the URL is on the
broker's command line, both of which every user on the machine can read.

```nix
{
  programs.igloo.policy.upstreamProxy = {
    url = "socks5h://proxy.example:1080";
    user = "you";
    password = {
      command = [ "pass" "show" "proxy" ];
    };
  };
}
```

An HTTP proxy is sent them as `Proxy-Authorization: Basic`, and a SOCKS5 proxy by its user name and
password method. Each is 1 to 255 bytes, and a user name cannot hold a `:`.

With a proxy set, the broker may connect to the proxy's port in place of 443, so a connection that
tried to go around the proxy is refused by the host's kernel. A proxy on port 443 leaves 443 open,
and then only the broker keeps to the route. The broker still looks up names itself over port 53:
the proxy's own, and a destination's under `socks5://`.

The evaluation may connect to the proxy's port in place of 443 in the same way. It is not given the
password, which Nix could take only where every process of yours could read it, so a proxy that
insists on one refuses its downloads. A launch needs none when the store already has igloo's inputs,
and igloo keeps them there once a launch has succeeded. Before the first launch, and after an igloo
upgrade that moves them, download them yourself:

```sh
https_proxy="http://you:$(pass show proxy)@proxy.example:3128" \
  nix flake archive github:theurgi/igloo/v0.12.0
```

**The build is the host's to configure.** `igloo up` hands the build to the Nix daemon, which
downloads from binary caches with the host's own proxy settings and never sees `upstreamProxy`. On
NixOS, `networking.proxy.default` sets the daemon's. A daemon that cannot reach its caches plans to
build everything from source, and `igloo up` then stops at the sources that would have to be
downloaded, saying that the runner needs derivations built that can reach the network.

A proxy changed while the VM runs is reported at the next `igloo up`, as the broker's upstream
proxy, and `igloo restart` applies it.

### What a proxy that looks up names changes

Under `socks5://`, the tunnel looks up each name on the host and checks every address, as it does
with no proxy, and sends the proxy an address that passed. Under `http://`, `https://` and
`socks5h://`, the proxy looks up the name on its own network, and the tunnel never sees an address,
so the [check that only public addresses are reached](#the-tunnel) is not made:

- **Under a list of sites**, the guest still reaches only the names listed, but a listed name
  reaches whatever address it has at the proxy.
- **Under `internet`**, the guest reaches any name the proxy can. Behind a company's proxy, that
  includes the company's internal sites.
- **`localhost`**, and every name ending in `.localhost`, is refused, since it names the proxy's own
  machine. Another name that leads there is not caught: with the proxy on this machine, under
  `internet`, the guest can reach this machine's own services on port 443.

Use `socks5://` where the host can look up the names itself and the check matters. The broker's own
requests go only to the hosts of its grants, so they lose nothing either way.

## Published ports

`ports` in a project's `igloo-policy.nix` publishes guest ports on the host:

```nix
{
  ports = [
    3000
    {
      guest = 5173;
      host = 5174;
    }
  ];
}
```

A number publishes that guest port on the same host port. `{ guest; host; }` publishes it on a
different host port, for when two projects' servers use the same one. Ports are 1 to 65535. A host
port below 1024 needs privileges a normal user does not have, so publish it on a higher one.

- The host side listens on `127.0.0.1` only, so nothing off the machine reaches a published port.
- The guest side connects to the guest's own `127.0.0.1`. A development server listening on loopback
  inside the guest works as it is; it does not have to listen on `0.0.0.0`.
- Two entries on one host port are refused when the file is read. A host port that something else
  already holds stops the launch with a message naming the port.

Ports are the project's alone. The file that declares them is outside the workspace, so it is
written by the same person the ports are published to.

## Seeing what was refused

`igloo log --refused` lists what the broker refused, each with its reason, and `--follow` shows a
refusal as it happens. See [`igloo log`](getting-started.md#igloo-log).

## Known limits

- The tunnel carries HTTPS on port 443 and nothing else.
- [An upstream proxy](#an-upstream-proxy) is one proxy for every connection. There is no proxy
  auto-configuration (PAC), no proxy per destination, and no proxy that decrypts what it carries.
- `upstreamProxy` does not reach the Nix daemon, whose proxy is the host's to set, and Nix's
  evaluation cannot download through a proxy that insists on a password.
- Sites match exactly, with no wildcards.
- `internet` reaches the whole public internet. Anything the guest can read, it can send there.
- A list stops at the provider. A brokered model call can ask the provider to fetch a URL, search
  the web or connect to an MCP server, and the provider reaches any address it likes, so workspace
  data can leave that way. Turn those tools off in the provider's settings or the agent's own if
  that matters.
- A list stops at a model server too. What the server does for a request is its own, which model it
  loads among it unless the server's `models` are listed, and some servers fetch for one, from this
  machine's network: see
  [what a model server can still reach](credentials.md#what-a-model-server-can-still-reach).
- [`igloo fallback`](troubleshooting.md#igloo-fallback) runs on the host's own network, with none of
  this applied.
