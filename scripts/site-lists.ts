#!/usr/bin/env bun
// Check igloo's lists of sites against the tools they are for: run each
// list's tasks through a proxy that records every host a tool connects to,
// and fail on a host outside the lists the task may use, on a port other
// than 443, on a plain HTTP request, or on a task that fails.
//
//   bun scripts/site-lists.ts [--keep] [name]...
//
// Without a name, every list with tasks is checked. Run it in `nix develop`,
// which sets `IGLOO_SITES` to the lists the package carries; the tools come
// from the flake's own nixpkgs, built or fetched before the proxy is in
// their way. Each task runs in an empty directory that is its home too, so
// nothing cached is used. Where the environment names an `HTTPS_PROXY`, as
// in an igloo guest, the proxy sends each connection through it.
// Where it names a `GITHUB_TOKEN`, the task that reaches GitHub's API is
// given it, since the API limits anonymous requests by address.

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import * as net from 'node:net'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

import * as Sites from '../src/Sites.ts'

interface Task {
  /** What the task does, for the report. */
  readonly does: string
  /** Packages of the flake's nixpkgs whose `bin` the task runs with. */
  readonly tools: readonly string[]
  /** Other lists the task reaches through, such as npm's for a tool fetched from npm. */
  readonly through?: readonly string[]
  /** A bash script, run in the task's directory. */
  readonly script: string
  /**
   * Whether the task is given `GITHUB_TOKEN`, where this script is: GitHub's
   * API limits anonymous requests by address, which a CI runner shares.
   */
  readonly githubToken?: boolean
}

/**
 * nix in the task's own directory: a store of its own, so every path is
 * fetched, and a configuration of its own, so the machine's caches and
 * tokens are not used. A task given `GITHUB_TOKEN` has nix send it to
 * GitHub.
 */
const nixSetup = [
  'mkdir -p etc',
  'printf "experimental-features = nix-command flakes\\n" >etc/nix.conf',
  'if [ -n "${GITHUB_TOKEN:-}" ]; then printf "access-tokens = github.com=%s\\n" "$GITHUB_TOKEN" >>etc/nix.conf; fi',
  'export NIX_CONF_DIR="$PWD/etc" NIX_REMOTE="local?root=$PWD/root"',
].join(' && ')

/**
 * Each list's tasks: what a project naming the list does with it, kept small
 * enough to run every day, and chosen to reach every way the tool downloads.
 */
const tasks: Readonly<Record<string, readonly Task[]>> = {
  cargo: [
    {
      does: 'cargo adds and fetches crates',
      script: 'cargo init --vcs none probe && cd probe && cargo add serde anyhow && cargo fetch',
      tools: ['cargo'],
    },
    {
      does: 'rustup installs a toolchain',
      script: 'rustup toolchain install stable --profile minimal --no-self-update',
      tools: ['rustup'],
    },
  ],
  'docker-hub': [
    {
      does: 'skopeo copies an image from Docker Hub',
      script:
        'skopeo copy --insecure-policy docker://docker.io/library/alpine:latest oci:alpine:latest',
      tools: ['skopeo'],
    },
  ],
  github: [
    {
      does: 'git clones a repository',
      script: 'git clone --depth 1 https://github.com/octocat/Hello-World.git clone',
      tools: ['git'],
    },
    {
      does: "curl downloads a release's file and a repository's archive",
      script: [
        'curl -fsSL -o checksums.txt https://github.com/cli/cli/releases/download/v2.40.0/gh_2.40.0_checksums.txt',
        'curl -fsSL -o archive.tar.gz https://github.com/octocat/Hello-World/archive/refs/heads/master.tar.gz',
      ].join(' && '),
      tools: ['curl'],
    },
    {
      does: 'nix fetches a flake from GitHub',
      githubToken: true,
      script: `${nixSetup} && nix flake prefetch github:numtide/flake-utils`,
      through: ['nix'],
      tools: ['nix'],
    },
  ],
  go: [
    {
      does: 'go adds modules and installs a command',
      script:
        'export GOTOOLCHAIN=local && go mod init probe && go get github.com/google/uuid golang.org/x/text && go install golang.org/x/tools/cmd/stringer@latest',
      tools: ['go'],
    },
  ],
  nix: [
    {
      does: 'nix builds a package from nixpkgs',
      script: `${nixSetup} && nix build --no-link nixpkgs#hello`,
      tools: ['nix'],
    },
  ],
  npm: [
    {
      does: 'npm installs packages, one of which installs a binary',
      script: 'npm init -y && npm install express esbuild sharp && npx esbuild --version',
      tools: ['nodejs'],
    },
    {
      does: 'bun adds a package',
      script: 'bun init -y && bun add zod',
      tools: ['bun'],
    },
  ],
  playwright: [
    {
      does: 'playwright installs Firefox',
      script: 'npx --yes playwright@latest install firefox',
      through: ['npm'],
      tools: ['nodejs'],
    },
  ],
  pypi: [
    {
      does: 'uv installs packages, one of which is a wheel with a binary',
      script:
        'uv venv --python "$(command -v python3)" && uv pip install requests numpy && uvx --python "$(command -v python3)" ruff --version',
      tools: ['uv', 'python3'],
    },
  ],
  'uv-python': [
    {
      does: 'uv downloads a Python',
      script: 'uv python install 3.12',
      tools: ['uv'],
    },
  ],
}

function fail(message: string): never {
  process.stderr.write(`site-lists: ${message}\n`)
  process.exit(2)
}

const args = process.argv.slice(2)
const keep = args.includes('--keep')
const named = args.filter(arg => arg !== '--keep')
const sitesFile = process.env['IGLOO_SITES']
if (sitesFile === undefined || sitesFile === '')
  fail('IGLOO_SITES is not set: run in `nix develop`')
const read = Sites.read(sitesFile, JSON.parse(readFileSync(sitesFile, 'utf8')))
if (read._tag === 'Failure') fail(read.failure)
const lists = read.success
for (const name of named) {
  if (!lists.has(name)) fail(`igloo ships no list named ${name}`)
  if (tasks[name] === undefined) fail(`${name} has no tasks to check it with`)
}
const untasked = [...lists.keys()].filter(name => tasks[name] === undefined)
if (named.length === 0 && untasked.length > 0) {
  fail(`no tasks check ${untasked.join(', ')}: add some to scripts/site-lists.ts`)
}

/** The hosts `name` holds, its own and those of the lists it names. */
const hostsOf = (name: string): readonly string[] => {
  const expanded = Sites.expand(sitesFile, name, [`@${name}`], lists)
  return expanded._tag === 'Failure' ? fail(expanded.failure) : expanded.success
}

/** The proxy this one sends its connections through, if the environment names one. */
const upstream = ((): { readonly host: string; readonly port: number } | undefined => {
  const raw = process.env['HTTPS_PROXY'] ?? process.env['https_proxy']
  if (raw === undefined || raw === '') return undefined
  const url = new URL(raw)
  return { host: url.hostname, port: Number(url.port === '' ? 80 : url.port) }
})()

/** What the tasks reached since the last `reset`: each `host:port`, and each plain HTTP request. */
let reached = new Set<string>()
let plain = new Set<string>()
const reset = () => {
  reached = new Set()
  plain = new Set()
}

/** Open a connection to `host:port`, directly or through `upstream`. */
const open = (
  host: string,
  port: number,
  ready: (socket: net.Socket) => void,
  refuse: () => void,
) => {
  if (upstream === undefined) {
    const socket = net.connect(port, host, () => ready(socket))
    socket.once('error', refuse)
    return
  }
  const socket = net.connect(upstream.port, upstream.host, () => {
    socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`)
  })
  socket.once('error', refuse)
  let head = Buffer.alloc(0)
  const onData = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk])
    const end = head.indexOf('\r\n\r\n')
    if (end === -1) return
    socket.off('data', onData)
    if (!/^HTTP\/1\.[01] 200/.test(head.subarray(0, end).toString('latin1'))) {
      socket.destroy()
      refuse()
      return
    }
    const rest = head.subarray(end + 4)
    if (rest.length > 0) socket.unshift(rest)
    ready(socket)
  }
  socket.on('data', onData)
}

const proxy = net.createServer(client => {
  let head = Buffer.alloc(0)
  client.once('error', () => client.destroy())
  const onData = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk])
    const end = head.indexOf('\r\n\r\n')
    if (end === -1) return
    client.off('data', onData)
    const line = head.subarray(0, head.indexOf('\r\n')).toString('latin1')
    const connect = /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.[01]$/.exec(line)
    if (connect === null) {
      const target = /^[A-Z]+ (http:\/\/[^/\s]+)/.exec(line)?.[1] ?? line
      plain.add(target)
      client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    const host = (connect[1] ?? '').toLowerCase()
    const port = Number(connect[2])
    reached.add(`${host}:${port}`)
    const rest = head.subarray(end + 4)
    open(
      host,
      port,
      server => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n')
        if (rest.length > 0) server.write(rest)
        server.once('error', () => client.destroy())
        client.once('error', () => server.destroy())
        server.once('close', () => client.destroy())
        client.once('close', () => server.destroy())
        client.pipe(server)
        server.pipe(client)
      },
      () =>
        client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'),
    )
  }
  client.on('data', onData)
})

const listening = await new Promise<number>(resolve => {
  proxy.listen(0, '127.0.0.1', () => {
    const address = proxy.address()
    resolve(typeof address === 'object' && address !== null ? address.port : 0)
  })
})
const proxyUrl = `http://127.0.0.1:${listening}`

/** The `bin` directories of `tools`, from the flake's nixpkgs, built or fetched as the machine is set up to. */
const binsOf = (tools: readonly string[]): readonly string[] => {
  const built = spawnSync(
    'nix',
    [
      '--extra-experimental-features',
      'nix-command flakes',
      'build',
      '--no-link',
      '--print-out-paths',
      '--inputs-from',
      path.join(import.meta.dir, '..'),
      ...tools.map(tool => `nixpkgs#${tool}`),
      'nixpkgs#bash',
      'nixpkgs#coreutils',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  )
  if (built.status !== 0) fail(`cannot build ${tools.join(', ')}`)
  return built.stdout
    .split('\n')
    .filter(line => line !== '')
    .map(out => `${out}/bin`)
}

/** Run `task` in `dir`, its tools alone on `PATH` and this proxy in the proxy variables. Asynchronous, so the proxy goes on answering. */
const run = (task: Task, dir: string): Promise<number> => {
  const bins = binsOf(task.tools)
  const proxied = {
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    http_proxy: proxyUrl,
  }
  const env: Record<string, string> = {
    HOME: dir,
    PATH: bins.join(':'),
    TMPDIR: path.join(dir, 'tmp'),
    XDG_CACHE_HOME: path.join(dir, '.cache'),
    XDG_RUNTIME_DIR: path.join(dir, 'run'),
    ...proxied,
    ALL_PROXY: proxyUrl,
    NODE_USE_ENV_PROXY: '1',
  }
  for (const name of [
    'SSL_CERT_FILE',
    'NIX_SSL_CERT_FILE',
    'TERM',
    ...(task.githubToken === true ? ['GITHUB_TOKEN'] : []),
  ]) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  const child = Bun.spawn(
    ['bash', '-euo', 'pipefail', '-c', `mkdir -p tmp && mkdir -m 700 run && ${task.script}`],
    {
      cwd: dir,
      env,
      stderr: 'inherit',
      stdout: 'inherit',
    },
  )
  return child.exited
}

let failed = false
for (const name of named.length > 0 ? named : Object.keys(tasks)) {
  const own = hostsOf(name)
  for (const task of tasks[name] ?? []) {
    const allowed = new Set([...own, ...(task.through ?? []).flatMap(hostsOf)])
    const dir = mkdtempSync(path.join(tmpdir(), `site-lists-${name}-`))
    reset()
    process.stdout.write(`\n== @${name}: ${task.does}\n`)
    const status = await run(task, dir)
    if (keep) process.stdout.write(`kept ${dir}\n`)
    else {
      // Go's module cache and a nix store are read-only, which keeps their
      // owner from deleting them too.
      spawnSync('chmod', ['-R', 'u+w', dir])
      rmSync(dir, { force: true, recursive: true })
    }
    const problems = [
      ...(status === 0 ? [] : [`the task exited ${status}`]),
      ...[...reached]
        .filter(target => !target.endsWith(':443') || !allowed.has(target.slice(0, -4)))
        .map(target =>
          target.endsWith(':443')
            ? `${target.slice(0, -4)} is outside the lists`
            : `${target} is not port 443`,
        ),
      ...[...plain].map(target => `${target} was asked for in plain HTTP`),
    ]
    process.stdout.write(`-- reached: ${[...reached].toSorted().join(' ') || 'nothing'}\n`)
    for (const problem of problems) process.stdout.write(`-- FAIL: ${problem}\n`)
    if (problems.length === 0) process.stdout.write('-- ok\n')
    failed ||= problems.length > 0
  }
}
proxy.close()
process.exit(failed ? 1 : 0)
