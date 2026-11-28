/**
 * Properties of what the broker reads from the guest, each tested against
 * input fast-check generates: hostile request targets, headers, CONNECT
 * lines, addresses, GraphQL documents, ClientHellos and MCP messages. A
 * property is stated against a reference written here rather than against
 * the broker's own helpers, so that a test compares two readings.
 *
 * `IGLOO_PROPERTY_RUNS` sets the runs per property, and `IGLOO_PROPERTY_SEED`
 * replays the seed a failure prints.
 */
import { assert, describe, it } from '@effect/vitest'
import { Result } from 'effect'
import * as fc from 'fast-check'
import { Kind, OperationTypeNode, parse, visit } from 'graphql'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'

import * as Broker from './broker.ts'
import * as Profiles from './Profiles.ts'

const seed = process.env['IGLOO_PROPERTY_SEED']
fc.configureGlobal({
  numRuns: Number(process.env['IGLOO_PROPERTY_RUNS'] ?? '200'),
  ...(seed === undefined || seed === '' ? {} : { seed: Number(seed) }),
})

/** The profiles igloo ships, from the JSON `IGLOO_PROFILES` names, as the CLI reads them. */
const shippedProfile = (name: string): Profiles.Profile => {
  const file = process.env['IGLOO_PROFILES']
  if (file === undefined || file === '') {
    throw new Error('IGLOO_PROFILES is not set: run the tests in `nix develop`')
  }
  const read = Profiles.read(file, JSON.parse(readFileSync(file, 'utf8')))
  if (Result.isFailure(read)) throw new Error(read.failure)
  const profile = read.success.get(name)
  if (profile === undefined) throw new Error(`igloo ships no ${name} profile`)
  return profile
}

/** `you/api` fetched and read, `you/web` with every set, and GraphQL. */
const github: Broker.ProfileGrant = {
  credential: 'GITHUB_TOKEN',
  ...Profiles.grantOf('github', shippedProfile('github'), ['graphql'], {
    'you/api': ['fetch', 'read'],
    'you/web': Profiles.repoSets(shippedProfile('github')),
  }),
}

const runpod: Broker.ProfileGrant = {
  credential: 'RUNPOD_API_KEY',
  ...Profiles.grantOf(
    'runpod',
    shippedProfile('runpod'),
    Object.keys(shippedProfile('runpod').allow),
  ),
}

const modelServer: Broker.Grant = { name: 'llama-swap', port: 8080, profile: 'model-server' }

const grants: readonly Broker.Grant[] = [github, runpod, modelServer]

const withoutGit = (repo: string): string => (repo.endsWith('.git') ? repo.slice(0, -4) : repo)

// What a request target is made of.

/** A character as a client might write it: as it is, escaped in either case, or escaped twice. */
const spelled = (char: string): fc.Arbitrary<string> => {
  const hex = [...new TextEncoder().encode(char)]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')
  const escaped = (upper: boolean) =>
    (hex.match(/../g) ?? []).map(pair => `%${upper ? pair.toUpperCase() : pair}`).join('')
  return fc.oneof(
    { arbitrary: fc.constant(char), weight: 30 },
    fc.constant(escaped(true)),
    fc.constant(escaped(false)),
    fc.constant(escaped(true).replaceAll('%', '%25')),
  )
}

/** A segment, each of its characters spelled one way or another. */
const segment = (word: string): fc.Arbitrary<string> =>
  word === ''
    ? fc.constant('')
    : fc.tuple(...Array.from(word, spelled)).map(chars => chars.join(''))

const words = [
  'repos',
  'you',
  'api',
  'web',
  'You',
  'WEB',
  'api.git',
  'someone',
  'else',
  'user',
  'issues',
  'pulls',
  '1',
  'codespaces',
  'comments',
  'git',
  'refs',
  'ref',
  'heads',
  'main',
  'tags',
  'v1',
  'releases',
  'assets',
  'actions',
  'runs',
  'rerun',
  'jobs',
  'contents',
  'info',
  'git-upload-pack',
  'git-receive-pack',
  'graphql',
  'v2',
  'pods',
  'exec',
  'local',
  'llama-swap',
  'chat',
  'completions',
  'models',
  'slots',
  '.',
  '..',
  '',
  'a b',
  'é',
  'heads/main',
  'a\\b',
  '?',
  '#',
  '%',
  ';',
  '@',
]

const word = fc.oneof(
  { arbitrary: fc.constantFrom(...words), weight: 6 },
  fc.string({ maxLength: 6, unit: 'binary' }),
)

const separator = fc.constantFrom('/', '/', '/', '/', '/', '/', '%2F', '%5C', '//')

/** Words as a path: each spelled, joined by `/`, an escaped one, or a doubled one. */
const spelledPath = (path: fc.Arbitrary<readonly string[]>): fc.Arbitrary<string> =>
  path.chain(each =>
    fc
      .tuple(...each.map(text => fc.tuple(segment(text), separator)))
      .map(parts =>
        parts.map(([text, between], at) => (at === 0 ? text : between + text)).join(''),
      ),
  )

const pathOf = spelledPath(fc.array(word, { maxLength: 9 }))

const ownerWord = fc.constantFrom('you', 'You', 'YOU', 'someone')
const repoWord = fc.constantFrom('api', 'web', 'WEB', 'api.git', 'web.git', 'else')
const anyTail = fc.array(word, { maxLength: 5 })

/** What follows a repository in GitHub's API: a rule's shape, a deny rule's among them, or any words. */
const apiTail = fc.oneof(
  fc.constantFrom(
    ['pulls', '1', 'codespaces'],
    ['pulls', '1', 'merge'],
    ['issues', '1', 'comments'],
    ['git', 'refs', 'heads', 'main'],
    ['git', 'refs', 'heads/main'],
    ['actions', 'runs', '1', 'rerun'],
    ['actions', 'runs', '1/x', 'rerun'],
    ['statuses', 'abc'],
    ['releases', '1', 'assets'],
  ),
  anyTail,
)

/** Paths shaped like the rules of igloo's profiles, so that some are allowed. */
const ruledPath = {
  api: spelledPath(
    fc
      .tuple(ownerWord, repoWord, apiTail)
      .map(([who, what, rest]) => ['repos', who, what, ...rest]),
  ),
  git: spelledPath(
    fc
      .tuple(
        ownerWord,
        repoWord,
        fc.constantFrom(['info', 'refs'], ['git-upload-pack'], ['git-receive-pack']),
      )
      .map(([who, what, endpoint]) => [who, what, ...endpoint]),
  ),
  runpod: spelledPath(
    fc
      .tuple(fc.constantFrom('pods', 'templates', 'clusters', 'serverless', 'graphql'), anyTail)
      .map(([kind, rest]) => ['v2', kind, ...rest]),
  ),
  uploads: spelledPath(
    fc
      .tuple(ownerWord, repoWord, anyTail)
      .map(([who, what, rest]) => ['repos', who, what, 'releases', '1', ...rest]),
  ),
}

const queryOf = fc.oneof(
  fc.constant(''),
  fc.constantFrom('?service=git-upload-pack', '?service=git-receive-pack', '?service=x'),
  fc
    .array(fc.tuple(fc.constantFrom('service', 'page', 'a', 'q'), fc.string({ maxLength: 4 })), {
      maxLength: 3,
    })
    .map(pairs => `?${new URLSearchParams(pairs).toString()}`),
)

const methodOf = fc.constantFrom('GET', 'HEAD', 'POST', 'DELETE', 'PATCH', 'PUT', 'OPTIONS', 'get')

const hostOf = fc.constantFrom(
  'api.github.com',
  'github.com',
  'uploads.github.com',
  'API.GitHub.com',
  'github.com.',
  'api.runpod.io',
)

const reachOf = fc.constantFrom<Broker.TunnelScope>([], 'any', ['api.github.com'])

const requestOf = fc.oneof(
  fc.record({ host: hostOf, method: methodOf, path: pathOf, query: queryOf, reach: reachOf }),
  fc.record({
    host: fc.constantFrom('api.github.com', 'API.GitHub.com'),
    method: methodOf,
    path: ruledPath.api,
    query: queryOf,
    reach: reachOf,
  }),
  fc.record({
    host: fc.constantFrom('github.com', 'github.com.', 'GitHub.com'),
    method: fc.constantFrom('GET', 'POST', 'HEAD'),
    path: ruledPath.git,
    query: queryOf,
    reach: reachOf,
  }),
  fc.record({
    host: fc.constant('api.runpod.io'),
    method: methodOf,
    path: ruledPath.runpod,
    query: queryOf,
    reach: reachOf,
  }),
  fc.record({
    host: fc.constant('uploads.github.com'),
    method: methodOf,
    path: ruledPath.uploads,
    query: queryOf,
    reach: reachOf,
  }),
)

/**
 * The segments an upstream reads in a URL's path: each decoded, then `.` and
 * `..` resolved, and where `split`, an escaped `/` or `\` read as a separator.
 */
const upstreamReads = (url: string, split: boolean): readonly string[] => {
  const read: string[] = []
  const { pathname } = new URL(url)
  for (const each of pathname === '/' ? [] : pathname.split('/').slice(1)) {
    let decoded = each
    try {
      decoded = decodeURIComponent(each)
    } catch {
      // Left as it is, as a lenient server leaves an escape it cannot read.
    }
    for (const piece of split ? decoded.split(/[/\\]/) : [decoded]) {
      if (piece === '.') continue
      if (piece === '..') read.pop()
      else read.push(piece)
    }
  }
  return read
}

/**
 * Whether a rule's path matches segments: `*` one, a last `**` any number,
 * `{repo}` the repository's own segments exactly.
 */
const ruleMatches = (
  pattern: string,
  path: readonly string[],
  repo: string | undefined,
): boolean => {
  const parts = (pattern === '' ? [] : pattern.split('/')).flatMap(part =>
    part === '{repo}' ? (repo ?? '\u0000').split('/') : [part],
  )
  const open = parts.at(-1) === '**'
  const fixed = open ? parts.slice(0, -1) : parts
  if (open ? path.length < fixed.length : path.length !== fixed.length) return false
  return fixed.every((part, at) => part === '*' || part === path[at])
}

const ruleOf = (text: string): { readonly methods: readonly string[]; readonly path: string } => {
  const [methods = '', path = ''] = text.split(' ')
  return { methods: methods.split(','), path: path === '/' ? '' : path }
}

describe('Broker.decideAddressed, on any request target', () => {
  it('sends a profile request only where a chosen rule matches it as the upstream reads it', () => {
    fc.assert(
      fc.property(requestOf, ({ host, method, path, query, reach }) => {
        const target = `https://${host}/${path}${query}`
        let decision: Broker.Decision
        try {
          decision = Broker.decideAddressed(grants, method, target, reach)
        } catch (error) {
          throw new Error(`decideAddressed threw on ${method} ${target}`, { cause: error })
        }
        if (decision._tag !== 'Profile' || decision.git !== undefined) return
        const grant = decision.profile === 'github' ? github : runpod
        const at = grant.hosts[decision.host]
        assert.isDefined(at)
        assert.strictEqual(new URL(decision.upstream).host, decision.host)
        const rule = ruleOf(decision.rule)
        assert.include(rule.methods, method)
        for (const split of [false, true]) {
          const read = upstreamReads(decision.upstream, split)
          assert.isTrue(
            ruleMatches(rule.path, read, decision.repo),
            `${decision.rule} at ${read.join('/')}`,
          )
          for (const denied of at?.deny ?? []) {
            const applies = denied.method === '*' || denied.method.includes(method)
            assert.isFalse(
              applies && ruleMatches(denied.path, read, undefined),
              `deny ${denied.path}`,
            )
          }
        }
        if (decision.repo !== undefined) {
          const sets = Object.entries(grant.repos ?? {}).find(
            ([repo]) => withoutGit(repo) === decision.repo,
          )?.[1]
          assert.include(sets ?? [], decision.set)
        }
      }),
    )
  })

  it('lets a deny rule win, whatever set allows the request and however it is spelled', () => {
    const denied = spelledPath(
      fc
        .tuple(ownerWord, repoWord, fc.constantFrom('1', '22'))
        .map(([who, what, pull]) => ['repos', who, what, 'pulls', pull, 'codespaces']),
    )
    fc.assert(
      fc.property(
        denied,
        fc.constantFrom('POST', 'PUT', 'PATCH', 'DELETE'),
        queryOf,
        reachOf,
        (path, method, query, reach) => {
          const decision = Broker.decideAddressed(
            grants,
            method,
            `https://api.github.com/${path}${query}`,
            reach,
          )
          assert.notStrictEqual(decision._tag, 'Profile', `${method} ${path}`)
        },
      ),
    )
  })

  it('sends upstream the request that was decided on, but for the repository’s spelling', () => {
    fc.assert(
      fc.property(requestOf, ({ host, method, path, query, reach }) => {
        const target = `https://${host}/${path}${query}`
        const decision = Broker.decideAddressed(grants, method, target, reach)
        if (decision._tag !== 'Profile' || decision.git !== undefined) return
        const asked = upstreamReads(target, false)
        const sent = upstreamReads(decision.upstream, false)
        assert.strictEqual(sent.length, asked.length)
        const start = ruleOf(decision.rule).path.split('/').indexOf('{repo}')
        for (const [at, each] of sent.entries()) {
          const repo = start >= 0 && (at === start || at === start + 1)
          const spelling = repo ? withoutGit(asked[at] ?? '').toLowerCase() : asked[at]
          assert.strictEqual(repo ? each.toLowerCase() : each, spelling, `segment ${String(at)}`)
        }
        const sentQuery = [...new URL(decision.upstream).searchParams]
        const askedQuery = [...new URL(target).searchParams]
        assert.deepStrictEqual(sentQuery, decision.graphql === undefined ? askedQuery : [])
      }),
    )
  })

  it('pushes, or advertises for a push, only a repository listed for push', () => {
    fc.assert(
      fc.property(requestOf, ({ host, method, path, query, reach }) => {
        const target = `https://${host}/${path}${query}`
        const decision = Broker.decideAddressed(grants, method, target, reach)
        if (decision._tag !== 'Profile' || decision.git === undefined) return
        const pushes = decision.git === 'push' || decision.git === 'push-refs'
        const listed = github.repos?.[decision.repo ?? ''] ?? []
        assert.include(listed, pushes ? 'push' : 'fetch')
        assert.strictEqual(decision.set, pushes ? 'push' : 'fetch')
        const asked = upstreamReads(target, false)
        const service = new URL(target).searchParams.get('service')
        const endpoint = {
          fetch: ['git-upload-pack'],
          'ls-refs': ['info', 'refs'],
          push: ['git-receive-pack'],
          'push-refs': ['info', 'refs'],
        }[decision.git]
        assert.deepStrictEqual(asked.slice(-endpoint.length), endpoint)
        if (decision.git === 'push-refs') assert.strictEqual(service, 'git-receive-pack')
        if (decision.git === 'push') assert.strictEqual(method, 'POST')
        const repo = asked.slice(0, -endpoint.length).join('/')
        assert.strictEqual(withoutGit(repo).toLowerCase(), decision.repo?.toLowerCase())
      }),
    )
  })

  it('sends a read without a credential only where the tunnel reaches its host', () => {
    fc.assert(
      fc.property(requestOf, ({ host, method, path, query, reach }) => {
        const decision = Broker.decideAddressed(
          grants,
          method,
          `https://${host}/${path}${query}`,
          reach,
        )
        if (decision._tag !== 'Anonymous') return
        assert.isTrue(reach === 'any' || reach.includes(decision.host))
        // Refused with nowhere to send it anonymously, it is refused for its escape or not at all.
        const unreached = Broker.decideAddressed(
          grants,
          method,
          `https://${host}/${path}${query}`,
          [],
        )
        assert.isFalse(
          unreached._tag === 'Deny' && unreached.escaped === true,
          unreached._tag === 'Deny' ? unreached.reason : '',
        )
        assert.include(['GET', 'HEAD', 'POST'], method)
        if (method === 'POST') assert.strictEqual(decision.operation, 'fetch')
      }),
    )
  })

  it('sends a model server’s request only to an endpoint it lists', () => {
    fc.assert(
      fc.property(methodOf, pathOf, (method, path) => {
        const decision = Broker.decide(grants, method, `/local/${path}`)
        if (decision._tag !== 'ModelServer') return
        const sent = new URL(decision.upstream)
        assert.strictEqual(sent.host, '127.0.0.1:8080')
        assert.include(
          [
            '/v1/chat/completions',
            '/v1/embeddings',
            '/v1/models',
            '/v1/rerank',
            '/v1/responses',
            '/v1/systemone',
          ],
          sent.pathname,
        )
        assert.deepStrictEqual(
          upstreamReads(`http://x/local/${path}`, true).slice(2),
          sent.pathname.split('/').slice(1),
        )
      }),
    )
  })
})

describe('The repository slot, at GitHub', () => {
  const name = fc
    .stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,6}$/)
    .filter(each => !each.endsWith('.git'))
  const repoOf = fc.tuple(name, name).map(([owner, repo]) => `${owner}/${repo}`)
  /** A spelling of `repo` as a client might write it: any case, and `.git` or not. */
  const spellingOf = (repo: string) =>
    fc
      .tuple(
        fc.array(fc.boolean(), { maxLength: repo.length, minLength: repo.length }),
        fc.boolean(),
      )
      .map(
        ([upper, git]) =>
          Array.from(repo)
            .map((char, at) => (upper[at] === true ? char.toUpperCase() : char.toLowerCase()))
            .join('') + (git ? '.git' : ''),
      )
  const askedOf = fc.tuple(repoOf, repoOf).chain(([granted, other]) =>
    fc.record({
      asked: fc.oneof(spellingOf(granted), spellingOf(other)),
      granted: fc.constant(granted),
    }),
  )

  it('takes two spellings for one repository exactly when GitHub does', () => {
    fc.assert(
      fc.property(askedOf, ({ asked, granted }) => {
        const grant: Broker.ProfileGrant = {
          credential: 'GITHUB_TOKEN',
          ...Profiles.grantOf('github', shippedProfile('github'), [], {
            [granted]: ['fetch', 'read'],
          }),
        }
        // GitHub takes a repository in any case, and with `.git` in git's URLs alone.
        const same = withoutGit(asked).toLowerCase() === granted.toLowerCase()
        const sameInApi = asked.toLowerCase() === granted.toLowerCase()
        const read = Broker.decideAddressed(
          [grant],
          'GET',
          `https://api.github.com/repos/${asked}/issues`,
        )
        const fetched = Broker.decideAddressed(
          [grant],
          'GET',
          `https://github.com/${asked}/info/refs?service=git-upload-pack`,
        )
        for (const [decision, expected] of [
          [read, sameInApi],
          [fetched, same],
        ] as const) {
          assert.strictEqual(decision._tag === 'Profile', expected, `${asked} for ${granted}`)
          if (decision._tag === 'Profile') assert.strictEqual(decision.repo, granted)
        }
        if (read._tag === 'Profile') {
          assert.strictEqual(read.upstream, `https://api.github.com/repos/${granted}/issues`)
        }
      }),
    )
  })
})

// Headers.

const headerName = fc.oneof(
  fc.constantFrom(
    'Authorization',
    'authorization',
    'Cookie',
    'Proxy-Authorization',
    'X-Api-Key',
    'Host',
    'Content-Length',
    'Transfer-Encoding',
    'Connection',
    'Keep-Alive',
    'Upgrade',
    'TE',
    'Forwarded',
    'X-Forwarded-For',
    'X-Forwarded-Host',
    'X-HTTP-Method-Override',
    'X-Original-URL',
    'X-Rewrite-URL',
    'Content-Type',
    'Content-Encoding',
    'Git-Protocol',
    'Accept',
    'User-Agent',
    'Accept-Encoding',
    'Anthropic-Version',
    'X-Custom',
    'x-key',
  ),
  fc.stringMatching(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,12}$/),
)
const headerValue = fc.oneof(
  fc.constantFrom('version=2', 'gzip', 'keep-alive, X-Custom, authorization', 'Bearer guest', 'x'),
  fc.stringMatching(/^[\x21-\x7e]([\x20-\x7e]{0,14}[\x21-\x7e])?$/),
)
const guestHeaders = fc.array(fc.tuple(headerName, headerValue), { maxLength: 10 }).map(pairs => {
  const headers = new Headers()
  for (const [name, value] of pairs) headers.append(name, value)
  return headers
})

/** What no request carries upstream from the guest: credentials, framing, and where a front end looks for another method, path or origin. */
const neverCarried = [
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-http-method-override',
  'x-original-url',
  'x-rewrite-url',
]

describe('Broker.upstreamHeaders, with any headers the guest sends', () => {
  const sends: readonly Broker.Send[] = [
    'bearer',
    { header: 'x-api-key' },
    { header: 'X-Key' },
    { basic: 'user' },
  ]
  const profile = (send: Broker.Send, sendsBody: boolean): Broker.Decision => ({
    _tag: 'Profile',
    credential: 'K',
    host: 'api.example.com',
    profile: 'example',
    rule: 'POST v1/**',
    send,
    sendsBody,
    set: 'write',
    upstream: 'https://api.example.com/v1/items',
  })
  /** The header the key goes in, and the value it carries there. */
  const keyed = (send: Broker.Send, token: string): readonly [string, string] =>
    send === 'bearer'
      ? ['authorization', `Bearer ${token}`]
      : 'header' in send
        ? [send.header.toLowerCase(), token]
        : ['authorization', `Basic ${btoa(`${send.basic}:${token}`)}`]

  it('sets the key as the profile sends it, and carries no other value in its place', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...sends),
        fc.boolean(),
        guestHeaders,
        (send, sendsBody, guest) => {
          const decision = profile(send, sendsBody)
          if (decision._tag === 'Deny') return
          const sent = Broker.upstreamHeaders(decision, 'sk-test', guest)
          const [name, value] = keyed(send, 'sk-test')
          assert.strictEqual(sent.get(name), value)
          for (const each of neverCarried) {
            if (each !== name) assert.isNull(sent.get(each), each)
          }
          if (!sendsBody) {
            assert.isNull(sent.get('content-type'))
            assert.isNull(sent.get('content-encoding'))
          }
          assert.strictEqual(sent.get('accept-encoding'), 'identity')
          const hopByHop = (guest.get('connection') ?? '')
            .split(',')
            .map(each => each.trim().toLowerCase())
          for (const [each, carried] of guest) {
            const set = each === name || each === 'accept-encoding'
            const dropped =
              set ||
              neverCarried.includes(each) ||
              hopByHop.includes(each) ||
              (!sendsBody && (each === 'content-type' || each === 'content-encoding')) ||
              [
                'x-forwarded-port',
                'x-forwarded-prefix',
                'x-forwarded-proto',
                'x-http-method',
                'x-method-override',
                'x-real-ip',
                'expect',
                'proxy-connection',
                'trailer',
              ].includes(each)
            if (!dropped) assert.strictEqual(sent.get(each), carried, each)
          }
        },
      ),
    )
  })

  it('builds a git request’s headers, carrying of the guest’s only a protocol version', () => {
    const decisions = [
      ['GET', 'https://github.com/you/web/info/refs?service=git-upload-pack'],
      ['GET', 'https://github.com/you/web/info/refs?service=git-receive-pack'],
      ['POST', 'https://github.com/you/web/git-upload-pack'],
      ['POST', 'https://github.com/you/web/git-receive-pack'],
    ].map(([method, url]) => Broker.decideAddressed(grants, method ?? '', url ?? ''))
    const built = new Set([
      'accept',
      'accept-encoding',
      'authorization',
      'content-encoding',
      'content-type',
      'git-protocol',
      'user-agent',
    ])
    fc.assert(
      fc.property(fc.constantFrom(...decisions), guestHeaders, (decision, guest) => {
        if (decision._tag !== 'Profile') throw new Error(`${decision._tag}: not git's`)
        const sent = Broker.upstreamHeaders(decision, 'ghp-test', guest)
        for (const [name] of sent) assert.isTrue(built.has(name), name)
        assert.strictEqual(sent.get('authorization'), `Basic ${btoa('x-access-token:ghp-test')}`)
        assert.strictEqual(sent.get('user-agent'), 'igloo-broker')
        const protocol = guest.get('git-protocol')
        assert.strictEqual(
          sent.get('git-protocol'),
          protocol !== null && /^version=[0-9]$/.test(protocol) ? protocol : null,
        )
        const encoding = sent.get('content-encoding')
        assert.isTrue(encoding === null || encoding === 'gzip')
      }),
    )
  })
})

// The tunnel.

/** Whether a host is a name, by a reading of RFC 1123's labels written here. */
const isName = (host: string): boolean => {
  const labels = host.split('.')
  return (
    host.length <= 253 &&
    isIP(host) === 0 &&
    !/^\d+$/.test(labels.at(-1) ?? '') &&
    labels.every(label => label.length <= 63 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))
  )
}

const connectLine = fc.oneof(
  fc
    .record({
      host: fc.oneof(
        fc.constantFrom(
          'example.com',
          'EXAMPLE.com',
          'example.com.',
          'example.com..',
          'a.b-c.d',
          '-a.com',
          'a-.com',
          '127.0.0.1',
          '[::1]',
          '::1',
          '10.0.0.1',
          '0x7f.1',
          '2130706433',
          '*.example.com',
          'a_b.com',
          'ex ample.com',
          'example.com/x',
          'user@example.com',
          'example.com#',
          'a.123',
          '',
          'localhost',
        ),
        fc.domain(),
        fc.string({ maxLength: 12 }),
      ),
      method: fc.constantFrom('CONNECT', 'connect', 'GET', 'CONNECTX'),
      port: fc.constantFrom(
        '443',
        '0443',
        '443.0',
        '4.43e2',
        '0x1bb',
        '+443',
        '80',
        '',
        '443 ',
        '1e3',
        '443x',
      ),
      tail: fc.constantFrom('', '', ' ', ' x', '\t'),
      version: fc.constantFrom('HTTP/1.1', 'HTTP/1.0', 'HTTP/2', 'http/1.1', 'HTTP/1.1 '),
    })
    .map(({ host, method, port, tail, version }) => `${method} ${host}:${port} ${version}${tail}`),
  fc.string({ maxLength: 40 }),
)

describe('The tunnel’s CONNECT line', () => {
  it('opens only a hostname on port 443, written as one', () => {
    fc.assert(
      fc.property(connectLine, line => {
        const tunnel = Broker.parseConnect(line)
        if (tunnel._tag !== 'Open') return
        const written = /^CONNECT ([^ ]+):443 HTTP\/1\.[01]$/.exec(line)
        assert.isNotNull(written, line)
        assert.strictEqual(tunnel.port, 443)
        assert.strictEqual(tunnel.host, (written?.[1] ?? '').toLowerCase().replace(/\.$/, ''))
        assert.isTrue(isName(tunnel.host), tunnel.host)
      }),
    )
  })

  it('opens only a name the list holds, and reads only names into a list', () => {
    fc.assert(
      fc.property(
        connectLine,
        fc.array(
          fc.oneof(
            fc.domain(),
            fc.string({ maxLength: 10 }),
            fc.constantFrom('EXAMPLE.com', '1.2.3.4', '*.x.com'),
          ),
          { maxLength: 4 },
        ),
        (line, listed) => {
          const read = Broker.parseTunnelHosts(JSON.stringify(listed))
          if ('message' in read) return
          const hosts = read.hosts
          if (hosts === 'any') throw new Error('a list read as any')
          for (const host of hosts) assert.isTrue(isName(host), host)
          const tunnel = Broker.allowTunnel(hosts, Broker.parseConnect(line))
          if (tunnel._tag === 'Open') assert.include(hosts, tunnel.host)
        },
      ),
    )
  })

  it('consumes the whole head and passes every byte after it on as it came', () => {
    const headLine = fc.string({ maxLength: 30 }).filter(each => !each.includes('\r\n'))
    fc.assert(
      fc.property(
        headLine,
        fc.array(
          fc.string({ maxLength: 20, minLength: 1 }).filter(each => !each.includes('\r')),
          { maxLength: 3 },
        ),
        fc.uint8Array({ maxLength: 64 }),
        (line, headers, rest) => {
          const head = new TextEncoder().encode([line, ...headers].join('\r\n') + '\r\n\r\n')
          const received = new Uint8Array([...head, ...rest])
          const split = Broker.splitHead(received)
          assert.isDefined(split)
          assert.strictEqual(split?.line, new TextDecoder().decode(new TextEncoder().encode(line)))
          assert.deepStrictEqual([...(split?.rest ?? [])], [...rest])
          assert.isUndefined(Broker.splitHead(head.subarray(0, head.length - 1)))
        },
      ),
    )
  })
})

// Addresses.

const v4Private: readonly (readonly [number, number, number])[] = [
  // [first octet, second octet's low bound, high bound], or the whole first octet where both are 0 and 255.
  [0, 0, 255],
  [10, 0, 255],
  [127, 0, 255],
  [169, 254, 254],
  [172, 16, 31],
  [192, 168, 168],
  [100, 64, 127],
  [198, 18, 19],
]

/** Whether an IPv4 address is public, by the ranges written here. */
const v4Public = ([a, b]: readonly number[]): boolean =>
  (a ?? 0) < 224 &&
  !v4Private.some(([first, low, high]) => a === first && (b ?? 0) >= low && (b ?? 0) <= high)

const octets = fc.tuple(
  fc.oneof(fc.constantFrom(0, 10, 100, 127, 169, 172, 192, 198, 224, 255), fc.nat(255)),
  fc.oneof(fc.constantFrom(0, 16, 18, 19, 31, 32, 64, 127, 128, 168, 254), fc.nat(255)),
  fc.nat(255),
  fc.nat(255),
)

const hex = (value: number, width: number): string => value.toString(16).padStart(width, '0')

describe('Broker.isReachableAddress, in any spelling', () => {
  it('judges an IPv4 address carried in IPv6 as that address', () => {
    fc.assert(
      fc.property(
        octets,
        fc.constantFrom(
          'dotted',
          'mapped',
          'mappedHex',
          'full',
          'compat',
          'compatHex',
          'nat64',
          'nat64Full',
          'translated',
        ),
        fc.boolean(),
        fc.constantFrom('', '%eth0', '%1'),
        (quad, form, upper, zone) => {
          const [a, b, c, d] = quad
          const dotted = quad.join('.')
          const high = hex((a << 8) | b, 1)
          const low = hex((c << 8) | d, 1)
          const written = {
            compat: `::${dotted}`,
            compatHex: `::${high}:${low}`,
            dotted,
            full: `0000:0:0:0:0:ffff:${dotted}`,
            mapped: `::ffff:${dotted}`,
            mappedHex: `::ffff:${high}:${low}`,
            nat64: `64:ff9b::${dotted}`,
            nat64Full: `64:ff9b:0:0:0:0:${high}:${low}`,
            translated: `::ffff:0:${dotted}`,
          }[form]
          const address =
            (upper ? written.toUpperCase() : written) + (form === 'dotted' ? '' : zone)
          // `::` and `::1` are carried forms of 0.0.0.0 and 0.0.0.1.
          assert.strictEqual(Broker.isReachableAddress(address), v4Public(quad), address)
        },
      ),
    )
  })

  const group = fc.oneof(
    fc.constantFrom(0, 0xffff, 0x2001, 0x2002, 0x64, 0xff9b, 0xfe80, 0xfc00, 0x3fff),
    fc.nat(0xffff),
  )
  const groups = fc.array(group, { maxLength: 8, minLength: 8 })

  /** Whether eight groups are public, by the prefixes written here. */
  const v6Public = (g: readonly number[]): boolean => {
    const zero = (from: number, to: number) => g.slice(from, to).every(each => each === 0)
    const carried = [(g[6] ?? 0) >> 8, (g[6] ?? 0) & 0xff]
    if (zero(0, 6)) return v4Public(carried)
    if (zero(0, 5) && g[5] === 0xffff) return v4Public(carried)
    if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4Public(carried)
    if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4Public(carried)
    const first = g[0] ?? 0
    return (
      first >= 0x2000 && first <= 0x3fff && !(first === 0x2001 && g[1] === 0) && first !== 0x2002
    )
  }

  /** Eight groups written out: in full, or with one run of zeros as `::`, in either case. */
  const writtenOf = (g: readonly number[]) =>
    fc
      .tuple(fc.boolean(), fc.boolean(), fc.nat(7), fc.nat(8))
      .map(([padded, upper, from, length]) => {
        const each = g.map(value => hex(value, padded ? 4 : 1))
        const to = Math.min(8, from + length)
        const elidable = to > from && g.slice(from, to).every(value => value === 0)
        const text = elidable
          ? `${each.slice(0, from).join(':')}::${each.slice(to).join(':')}`
          : each.join(':')
        return upper ? text.toUpperCase() : text
      })

  it('judges an IPv6 address by its bits, however it is written', () => {
    fc.assert(
      fc.property(
        groups.chain(g => fc.tuple(fc.constant(g), writtenOf(g))),
        ([g, address]) => {
          assert.strictEqual(Broker.isReachableAddress(address), v6Public(g), address)
        },
      ),
    )
  })

  it('reaches nothing that is not an address', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 20 }),
          fc.stringMatching(/^[0-9a-fA-F:.%]{1,24}$/),
          octets.map(quad =>
            quad.map(each => (each < 100 ? `0${String(each)}` : String(each))).join('.'),
          ),
        ),
        address => {
          if (Broker.isReachableAddress(address))
            assert.notStrictEqual(isIP(address.split('%')[0] ?? ''), 0, address)
        },
      ),
    )
  })
})

// GraphQL.

/** What may come between two tokens, as GraphQL reads it: ignored, every one of them. */
const ignored = fc.constantFrom(
  ' ',
  '\n',
  '\t',
  ',',
  '\r\n',
  '\r',
  ' # } mutation {\n',
  '﻿',
  '  ,\n',
)

/** Field names, the withheld one among them less often than the rest. */
const fieldName = fc.oneof(
  {
    arbitrary: fc.constantFrom(
      'a',
      'viewer',
      'repository',
      'mutation',
      'query',
      'subscription',
      'fragment',
      'on',
      '__typename',
      'node',
      'apiKeysX',
    ),
    weight: 30,
  },
  fc.constant('apiKeys'),
)

const graphqlValue = fc.constantFrom(
  '1',
  '-2.5e3',
  'true',
  'null',
  'ENUM',
  '$v',
  '"}"',
  '"{ mutation }"',
  '"\\"}"',
  '"\\u007d"',
  '"""a { """',
  '"""\\""" }"""',
  '{a: {b: "}"}}',
  '[1, {c: 2}, "]"]',
  '{}',
  '[]',
)

/** A selection set as a list of tokens. */
const { selections } = fc.letrec<{ selection: string[]; selections: string[] }>(tie => ({
  selection: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    {
      arbitrary: fc
        .tuple(
          fc.option(fieldName, { nil: undefined }),
          fieldName,
          fc.option(fc.tuple(fieldName, graphqlValue), { nil: undefined }),
          fc.option(tie('selections'), { nil: undefined }),
        )
        .map(([alias, name, argument, body]) => [
          ...(alias === undefined ? [] : [alias, ':']),
          name,
          ...(argument === undefined ? [] : ['(', argument[0], ':', argument[1], ')']),
          ...(body ?? []),
        ]),
      weight: 12,
    },
    { arbitrary: fc.constant<string[]>(['...', 'F']), weight: 2 },
    { arbitrary: fc.constant<string[]>(['...', 'apiKeys']), weight: 1 },
    {
      arbitrary: fc
        .tuple(fc.constantFrom('Query', 'Mutation', 'T'), tie('selections'))
        .map(([type, body]) => ['...', 'on', type, ...body]),
      weight: 2,
    },
  ),
  selections: fc
    .array(tie('selection'), { maxLength: 3, minLength: 1 })
    .map(each => ['{', ...each.flat(), '}']),
}))

/** An operation of one of `kinds`, `''` being a bare selection set, which is a query. */
const operation = (kinds: fc.Arbitrary<string>): fc.Arbitrary<string[]> =>
  fc
    .tuple(
      kinds,
      fc.oneof(
        { arbitrary: fc.constantFrom('', 'Op', 'mutation'), weight: 8 },
        fc.constant('apiKeys'),
      ),
      fc.constantFrom('', '($v: Int = 1)', '($v: In = {x: "}"})', '($v: [S!]! = ["{"])'),
      fc.constantFrom('', '@d', '@d(x: "{")'),
      selections,
    )
    .map(([kind, name, variables, directive, body]) =>
      kind === '' ? body : [kind, name, variables, directive, ...body].filter(each => each !== ''),
    )

const fragment = fc
  .tuple(
    fc.oneof({ arbitrary: fc.constantFrom('F', 'G'), weight: 8 }, fc.constantFrom('on', 'apiKeys')),
    fc.constantFrom('Query', 'Mutation', 'T'),
    selections,
  )
  .map(([name, type, body]) => ['fragment', name, 'on', type, ...body])

/**
 * A GraphQL document as a list of tokens: any definitions, or a query beside
 * a write, in either order.
 */
const document = fc.oneof(
  fc
    .array(
      fc.oneof(
        operation(
          fc.oneof(
            { arbitrary: fc.constantFrom('query', 'mutation', 'subscription', ''), weight: 8 },
            fc.constantFrom('Query', 'MUTATION'),
          ),
        ),
        fragment,
      ),
      { maxLength: 3, minLength: 1 },
    )
    .map(definitions => definitions.flat()),
  fc
    .tuple(
      operation(fc.constantFrom('query', '')),
      operation(fc.constantFrom('mutation', 'subscription')),
      fc.boolean(),
    )
    .map(([read, write, first]) => (first ? [...write, ...read] : [...read, ...write])),
)

/** A document's tokens joined by what GraphQL ignores, or now and then by nothing, which can join two names into one. */
const documentText = fc
  .oneof(
    { arbitrary: fc.constant(ignored), weight: 4 },
    fc.constant(fc.oneof(ignored, fc.constant(''))),
  )
  .chain(gap =>
    document.chain(tokens =>
      fc
        .array(gap, { maxLength: tokens.length, minLength: tokens.length })
        .map(gaps => tokens.map((token, at) => token + (gaps[at] ?? '')).join('')),
    ),
  )

describe('Broker.graphqlRefusal, against the reference parser', () => {
  const withheld = new Set(['apiKeys'])

  it('sends no document the reference parser reads as a write, or as naming a withheld field', () => {
    fc.assert(
      fc.property(fc.oneof(documentText, fc.string({ maxLength: 40 })), text => {
        let ast: ReturnType<typeof parse>
        try {
          ast = parse(text)
        } catch {
          return
        }
        const writes = ast.definitions.some(
          definition =>
            definition.kind === Kind.OPERATION_DEFINITION &&
            definition.operation !== OperationTypeNode.QUERY,
        )
        let names = false
        visit(ast, {
          Field: node => {
            if (withheld.has(node.name.value)) names = true
          },
        })
        if (writes || names) assert.isDefined(Broker.graphqlRefusal(text, withheld), text)
      }),
    )
  })
})

// The ClientHello.

const u16 = (value: number): number[] => [value >> 8, value & 0xff]
const u24 = (value: number): number[] => [value >> 16, (value >> 8) & 0xff, value & 0xff]

const serverNameExtension = (names: readonly string[]): readonly [number, number[]] => {
  const list = names.flatMap(name => {
    const bytes = [...Buffer.from(name, 'latin1')]
    return [0, ...u16(bytes.length), ...bytes]
  })
  return [0, [...u16(list.length), ...list]]
}

/** A ClientHello's handshake message, its extensions as given. */
const helloMessage = (
  sessionId: readonly number[],
  extensions: readonly (readonly [number, readonly number[]])[] | undefined,
): number[] => {
  const body = [
    3,
    3,
    ...Array.from({ length: 32 }, () => 7),
    sessionId.length,
    ...sessionId,
    ...u16(2),
    0x13,
    0x01,
    1,
    0,
  ]
  if (extensions !== undefined) {
    const written = extensions.flatMap(([type, data]) => [
      ...u16(type),
      ...u16(data.length),
      ...data,
    ])
    body.push(...u16(written.length), ...written)
  }
  return [1, ...u24(body.length), ...body]
}

/** A message cut into handshake records at `cuts`, each at most 2^14 bytes. */
const recordsOf = (message: readonly number[], cuts: readonly number[]): Uint8Array => {
  const bounds = [
    ...new Set([0, ...cuts.map(cut => cut % message.length), message.length]),
  ].toSorted((x, y) => x - y)
  const out: number[] = []
  for (let at = 0; at + 1 < bounds.length; at++) {
    const chunk = message.slice(bounds[at], bounds[at + 1])
    if (chunk.length === 0) continue
    out.push(22, 3, 1, ...u16(chunk.length), ...chunk)
  }
  return new Uint8Array(out)
}

const helloOf = fc.record({
  cuts: fc.array(fc.nat(), { maxLength: 4 }),
  name: fc.option(fc.oneof(fc.domain(), fc.string({ maxLength: 20 })), { nil: undefined }),
  others: fc.uniqueArray(fc.integer({ max: 0xffff, min: 1 }), { maxLength: 5 }),
  sessionId: fc.array(fc.nat(255), { maxLength: 32 }),
})

describe('Broker.readClientHello, on any hello cut into any records', () => {
  it('reads the server name of a whole hello, and nothing of one not yet whole', () => {
    fc.assert(
      fc.property(helloOf, fc.nat(), ({ cuts, name, others, sessionId }, cut) => {
        const extensions = [
          ...others.map((type): readonly [number, readonly number[]] => [type, [type & 0xff]]),
          ...(name === undefined ? [] : [serverNameExtension([name])]),
        ]
        const bytes = recordsOf(
          helloMessage(sessionId, extensions.length === 0 ? undefined : extensions),
          cuts,
        )
        assert.deepStrictEqual(Broker.readClientHello(bytes), {
          _tag: 'Hello',
          serverName:
            name === undefined ? undefined : Buffer.from(name, 'latin1').toString('latin1'),
        })
        assert.deepStrictEqual(Broker.readClientHello(bytes.subarray(0, cut % bytes.length)), {
          _tag: 'More',
        })
      }),
    )
  })

  it('refuses a hello sending an extension twice, or naming two hosts', () => {
    fc.assert(
      fc.property(helloOf, fc.domain(), fc.domain(), ({ cuts, sessionId }, first, second) => {
        for (const extensions of [
          [serverNameExtension([first]), serverNameExtension([second])],
          [serverNameExtension([first, second])],
          [[5, [1]] as const, serverNameExtension([first]), [5, [2]] as const],
        ]) {
          const read = Broker.readClientHello(recordsOf(helloMessage(sessionId, extensions), cuts))
          assert.strictEqual(read._tag, 'Malformed')
        }
      }),
    )
  })

  it('never throws, whatever the bytes', () => {
    fc.assert(
      fc.property(
        helloOf,
        fc.array(fc.tuple(fc.nat(), fc.nat(255)), { maxLength: 3 }),
        fc.uint8Array({ maxLength: 80 }),
        ({ cuts, name, sessionId }, flips, noise) => {
          const bytes = recordsOf(
            helloMessage(sessionId, name === undefined ? undefined : [serverNameExtension([name])]),
            cuts,
          )
          for (const [at, byte] of flips) bytes[at % bytes.length] = byte
          Broker.readClientHello(bytes)
          Broker.readClientHello(noise)
          Broker.readClientHello(new Uint8Array([22, ...noise]))
        },
      ),
    )
  })
})

// MCP.

type Json = string | number | boolean | null | readonly Json[] | Pairs
/** An object as its text holds it: its keys in order, a key possibly twice. */
interface Pairs {
  readonly pairs: readonly (readonly [string, Json])[]
}

const isPairs = (value: Json): value is Pairs =>
  typeof value === 'object' && value !== null && 'pairs' in value

/** A value as an object's keys and values, or none for anything else. */
const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}

/** The value as a parser that keeps the first, or the last, of a repeated key reads it. */
const reading = (value: Json, keep: 'first' | 'last'): unknown => {
  if (Array.isArray(value)) return value.map(each => reading(each, keep))
  if (!isPairs(value)) return value
  const object: Record<string, unknown> = {}
  for (const [key, each] of value.pairs) {
    if (keep === 'last' || !Object.hasOwn(object, key)) object[key] = reading(each, keep)
  }
  return object
}

/** A string as JSON writes it, each character possibly as a `\u` escape. */
const jsonString = (text: string, escapes: readonly boolean[]): string =>
  `"${Array.from(text)
    .map((char, at) =>
      escapes[at % Math.max(1, escapes.length)] === true
        ? `\\u${hex(char.charCodeAt(0), 4)}`
        : JSON.stringify(char).slice(1, -1),
    )
    .join('')}"`

const written = (value: Json, escapes: readonly boolean[]): string => {
  if (typeof value === 'string') return jsonString(value, escapes)
  if (Array.isArray(value)) return `[${value.map(each => written(each, escapes)).join(',')}]`
  if (!isPairs(value)) return JSON.stringify(value)
  return `{${value.pairs.map(([key, each]) => `${jsonString(key, escapes)} : ${written(each, escapes)}`).join(',\n')}}`
}

const pairsOf = (
  entries: fc.Arbitrary<readonly (readonly [string, Json])[]>,
): fc.Arbitrary<Pairs> => entries.map(pairs => ({ pairs }))

const nameValue = fc.oneof(
  { arbitrary: fc.constant<Json>('allowed'), weight: 4 },
  fc.constantFrom<Json>('evil', 'Allowed', 1, null, 'allowed\u0000'),
)

const params = pairsOf(
  fc.array(
    fc.oneof(
      { arbitrary: fc.tuple(fc.constantFrom('name', 'uri'), nameValue), weight: 3 },
      fc.tuple(
        fc.constantFrom('arguments', '_meta', 'x'),
        fc.constantFrom<Json>({ pairs: [['name', 'evil']] }, 'evil', []),
      ),
    ),
    { maxLength: 4 },
  ),
)

const message = pairsOf(
  fc
    .tuple(
      fc.constantFrom<Json>('2.0', '2.0', '1.0', 2),
      fc.option(fc.oneof(fc.nat(), fc.constantFrom('a', '')), { nil: undefined }),
      fc.constantFrom<Json>(
        'tools/call',
        'prompts/get',
        'resources/read',
        'ping',
        'tools/list',
        'notifications/x',
        'x',
        'tools/call',
      ),
      params,
      fc.oneof(
        { arbitrary: fc.constant([]), weight: 3 },
        fc.array(
          fc.tuple(
            fc.constantFrom('method', 'jsonrpc', 'params', 'id', 'result', 'error', 'x'),
            fc.oneof(nameValue, params, fc.constantFrom<Json>('tools/call', 'ping', '2.0')),
          ),
          { maxLength: 2 },
        ),
      ),
      fc.nat(5),
    )
    .map(([jsonrpc, id, method, body, extra, at]) => {
      const pairs: (readonly [string, Json])[] = [
        ['jsonrpc', jsonrpc],
        ['method', method],
        ['params', body],
        ...(id === undefined ? [] : [['id', id] as const]),
      ]
      pairs.splice(at % (pairs.length + 1), 0, ...extra)
      return pairs
    }),
)

describe('Broker.mcpMessage, on any message, keys repeated or escaped', () => {
  const choices: readonly Broker.McpChoice[] = [
    {
      names: { prompts: ['allowed'], resources: ['allowed'], tools: ['allowed'] },
      rule: 'POST mcp',
      set: 'read',
    },
  ]
  const named: Readonly<Record<string, string>> = {
    'prompts/get': 'name',
    'resources/read': 'uri',
    'tools/call': 'name',
  }

  it('allows only what a parser keeping either the first or the last of a key reads as allowed', () => {
    fc.assert(
      fc.property(
        message,
        fc.array(fc.boolean(), { maxLength: 7 }),
        fc.boolean(),
        (raw, escapes, batch) => {
          const text = batch ? `[${written(raw, escapes)}]` : written(raw, escapes)
          const verdict = Broker.mcpMessage(new TextEncoder().encode(text), choices)
          if (!('choice' in verdict)) return
          assert.isFalse(batch)
          for (const keep of ['first', 'last'] as const) {
            const read = fieldsOf(reading(raw, keep))
            assert.strictEqual(read['jsonrpc'], '2.0', text)
            if (!Object.hasOwn(read, 'method')) continue
            assert.strictEqual(read['method'], verdict.method, text)
            const field = named[String(read['method'])]
            if (field === undefined || !Object.hasOwn(read, 'id')) continue
            const asked = fieldsOf(read['params'])[field]
            assert.strictEqual(asked, verdict.name, text)
            assert.strictEqual(asked, 'allowed', text)
          }
        },
      ),
    )
  })
})
