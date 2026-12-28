/**
 * The per-VM credential broker: one process, holding one project's credentials,
 * listening on a Unix socket that only its own VM can reach through a forward
 * the host opened.
 *
 * What it will do is a list of grants, passed as an argument. A broker with no
 * grants refuses everything, and that is a configuration rather than a stub: it
 * holds no upstream it is authorized to construct a request to.
 *
 * Code for protocols, data for services. A **profile** grant is a service as
 * data: the hosts its key goes to, how the key is sent at each, what a
 * repository is in its paths, and the rules of the sets a credential chose
 * there, for the whole account or per repository, which this file reads and
 * never runs (`ProfileGrant`). What is code is what many services share: git's
 * smart HTTP (`gitReader`), GraphQL's reader (`graphqlQuery`), MCP's
 * (`mcpMessage`), and the repository slot (`grantedRepo`); and one exception named for whose behaviour
 * it is, GitHub's page links (`pagesOf`). Beside them, a `model-server` grant
 * calls a model server on this host's loopback, at a port the grant names. In
 * each case the upstream request is *constructed* — from the grant's own copy
 * of what it permits — so nothing a guest sends reaches the upstream URL, and
 * the credential header, where there is one, is always this file's. A git
 * request's other headers are built here too; any other request carries the
 * guest's, less its credentials and what describes its connection. That makes
 * absolute-form targets, a `Host` that disagrees with the URL and a colliding
 * `Authorization` into consequences of the shape rather than checks that could
 * be forgotten.
 *
 * A request is authorized by its path, and on the TLS listener by the name it
 * was addressed to as well, which stands as the path's first segment; a
 * profile's hosts are answered by name alone. Its body is streamed upstream as
 * it arrives and never read: what a service does with it, the tools a provider
 * runs on a model's behalf included, is the service's. Three bodies are read:
 * a GraphQL request at a rule with GraphQL's reader, where a query and a
 * mutation share a path, so only the body can say which it is
 * (`graphqlQuery`); a message to an MCP server's endpoint at a rule with
 * MCP's reader, where every tool is called at one path, so only the body can
 * say which (`mcpMessage`); and a call to a model server whose grant lists
 * its models, which names the model the server loads only in its body
 * (`modelCall`).
 *
 * No other body's size is limited. A body is streamed, so the broker holds
 * little of it at once however large it is, and the upstream's own limit is
 * the one that applies: a service's refusal reaches the guest as the service
 * gave it. A body that never ends is ended by `headerTimeoutMs`, or by an
 * upstream that answers before it has all of it. The three bodies read are held
 * whole, and so are held to `graphqlBodyLimit`, `mcpBodyLimit` and
 * `modelBodyLimit`.
 *
 * Deliberately free of dependencies. It is packaged from this file alone, so its
 * closure is the runtime and nothing else, and a compromise reaches no library
 * this repository did not write. Every decision is pure and exported so it can
 * be asserted, and each listener is exported so it can be started on a socket
 * of a test's choosing; nothing runs on import.
 *
 * A credential value is never logged, never written, and never placed in an
 * error. Names are, because a name is what an operator needs to see.
 *
 * The guest can ask what was refused, and why: the plain listener answers
 * `refusedPath` with the most recent refusals, each only what the guest sent
 * and the reason it was refused (`Refusals`), so that an agent whose client
 * reported no more than a failed connection can learn the rest.
 */

import { Buffer, isUtf8 } from 'node:buffer'
import { createSocket } from 'node:dgram'
import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'

const usage =
  'usage: broker <socket-path> [--grants <json>] [--proxy <socket-path>] [--tunnel <json>] [--tls <socket-path>] [--upstream-proxy <json> --bridge <socket-path>]'

/**
 * Call a model server on this host's loopback, at the port the grant names.
 *
 * The one upstream a grant places, and it places no more than a port: the
 * address is always loopback, so a grant cannot send a request off this
 * machine, and the port comes from policy, which the guest cannot write. What
 * listens there is whatever the user runs, which is why the endpoints served
 * are only those every OpenAI-compatible server shares.
 *
 * `credential` is the key sent as a bearer token, absent for a server that
 * takes none. At most one per name: the name is what a request chooses by.
 *
 * `models`, where it is set, are the only models a call may name: a call's
 * body is read and refused unless its `model` is one of them, compared
 * exactly, and the listing names only those (`modelCall`, `listedModels`).
 * A server that loads whichever model a call names, and stops another to do
 * it, is held to those by the broker, since nothing in such a server limits
 * one client to some of its models. Absent, a call's body is streamed unread.
 */
export interface ModelServerGrant {
  readonly credential?: string
  readonly models?: readonly string[]
  /** What the guest calls it, in the path that reaches it, and what the log says. */
  readonly name: string
  readonly port: number
  readonly profile: 'model-server'
}

/**
 * How a profile's key is sent at one of its hosts: as `Authorization: Bearer`,
 * as the whole value of one named header, or as `Authorization: Basic` with a
 * fixed username. Never in a query or a path, which a server can echo into an
 * error or a log.
 */
export type Send = 'bearer' | { readonly basic: string } | { readonly header: string }

/**
 * What a repository is in a profile's paths: `segments` path segments, as
 * `owner/repo` is two, compared ignoring case where the service matches them
 * so. A rule writes `{repo}` where a path names one, and a grant
 * lists the repositories each set applies to.
 */
export interface Repository {
  readonly ignoreCase: boolean
  readonly segments: number
}

/** The segment a rule's path writes where it names a repository. */
export const repoSegment = '{repo}'

/**
 * What a rule matches: a request by one of `method`, `'*'` for any, at a path
 * of segments, where `*` is any one segment, a last `**` any number of them,
 * none included, `""` the host's root, and `{repo}` a repository the grant
 * lists for the rule's set. Fixed segments are compared as they are written,
 * since services match them by case.
 *
 * `graphql` makes it a GraphQL request's rule: the body is read, and sent only
 * if it holds queries alone and names no field in `withheld` (`graphqlQuery`).
 * `mcp` makes it the rule of an MCP server's endpoint: the body is read, and
 * sent only if it is one message that the rule's names allow (`mcpMessage`).
 * `length: 'kept'` sends a body with the length the guest stated and holds it
 * to that (`uploadLength`), for a service that takes an upload only with one.
 */
export interface PathRule {
  readonly graphql?: { readonly withheld: readonly string[] }
  readonly length?: 'kept'
  readonly mcp?: McpNames
  readonly method: '*' | readonly string[]
  readonly path: string
}

/**
 * What an MCP rule lets a message name, each compared exactly with what the
 * message says: the tools it may call and the prompts it may get, by name,
 * and the resources it may read, by URI.
 */
export interface McpNames {
  readonly prompts: readonly string[]
  readonly resources: readonly string[]
  readonly tools: readonly string[]
}

/** The lists an MCP rule may set, of which `tools` is the one it must. */
const mcpLists: ReadonlySet<string> = new Set(['prompts', 'resources', 'tools'])

/** One of an MCP rule's lists, each name once, or `undefined` if it is not one; `[]` if unset. */
const mcpList = (value: unknown): readonly string[] | undefined =>
  value === undefined
    ? []
    : Array.isArray(value) && value.every(name => typeof name === 'string' && name !== '')
      ? [...new Set(value as readonly string[])]
      : undefined

/**
 * An MCP rule's names, read from the `mcp` a rule sets, or `undefined` for a
 * value that is not one: an object of `tools` and, if it likes, `prompts`
 * and `resources`, each a list of non-empty strings.
 */
export const readMcpNames = (raw: unknown): McpNames | undefined => {
  if (!isObject(raw) || Array.isArray(raw)) return undefined
  if (Object.keys(raw).some(key => !mcpLists.has(key)) || raw['tools'] === undefined) {
    return undefined
  }
  const prompts = mcpList(raw['prompts'])
  const resources = mcpList(raw['resources'])
  const tools = mcpList(raw['tools'])
  return prompts === undefined || resources === undefined || tools === undefined
    ? undefined
    : { prompts, resources, tools }
}

/**
 * git's smart HTTP, for `{repo}` at the rule's host: `fetch`, the ref
 * advertisement and the fetch, or `push`, the advertisement a push asks for
 * and the push. The reader fixes each request's method and path
 * (`gitReader`).
 */
export interface GitRule {
  readonly git: 'fetch' | 'push'
}

export type Rule = GitRule | PathRule

/** A rule a grant allows, under the name of the set it was chosen as part of. */
export type ChosenRule = Rule & { readonly set: string }

/**
 * One host of a profile grant: how its key is sent there, the rules that hold
 * there, and two options a forge's API needs. `redirects: 'return'` passes
 * the host's redirects back to the guest unfollowed, for a signed URL
 * elsewhere that needs no credential. `pages: 'github'` puts a `Link` naming
 * a repository by its number back under the repository the request named
 * (`pagesOf`).
 */
export interface ProfileHost {
  readonly allow: readonly ChosenRule[]
  readonly deny: readonly PathRule[]
  readonly pages?: 'github'
  readonly redirects?: 'return'
  readonly send: Send
}

/**
 * A service's key, sent to the hosts a profile names under the rules of the
 * sets the grant chose. Data rather than code: the hosts, the way the key is
 * sent and every rule are the grant's own, written by whoever defined the
 * profile and pinned to those hosts by whoever holds the key.
 *
 * Only the sets a grant chose reach the broker, and only at the hosts they
 * reach, so a host no chosen rule names is not one of `hosts` and is not
 * answered. `deny` holds whatever is chosen. Answered by name alone, over the
 * TLS listener: there is no path form for a profile's host. At most one per
 * profile, and a host is one grant's: a request is routed by the name it was
 * addressed to.
 *
 * A profile with a `repository` has its grant list repositories in `repos`,
 * each with the sets that apply there. A rule naming `{repo}` applies to a
 * repository whose list holds its set; a rule naming none applies once its
 * set is chosen at all. `repos` is the broker's own copy of what is
 * permitted, compared against a request and never built from one: the
 * upstream names a repository as `repos` spells it.
 */
export interface ProfileGrant {
  readonly credential: string
  readonly hosts: Readonly<Record<string, ProfileHost>>
  readonly profile: string
  readonly repos?: Readonly<Record<string, readonly string[]>>
  readonly repository?: Repository
}

export type Grant = ModelServerGrant | ProfileGrant

/** Anything whose fields can be read by name: a non-null object, an array included. */
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

export const isProfileGrant = (grant: Grant): grant is ProfileGrant => 'hosts' in grant

export const isModelServerGrant = (grant: Grant): grant is ModelServerGrant =>
  !isProfileGrant(grant)

/**
 * The names a broker holding `grants` answers TLS for: each host of a profile
 * grant's, once. A guest's client reaches each by its own name, through the
 * tunnel, which hands the connection to the broker's TLS listener rather than
 * to the host. A remote then reads as the repository's own URL, which is how
 * a client that reads remotes recognises one, and a URL an API gives in an
 * answer, a release's for its assets among them, leads back to the broker,
 * which is where a client that follows one goes.
 */
export const tlsNames = (grants: readonly Grant[]): readonly string[] => [
  ...new Set(grants.filter(isProfileGrant).flatMap(grant => Object.keys(grant.hosts))),
]

/**
 * The names whose clients read an error's reason from the `message` of a JSON
 * body: each host of a profile grant. A refusal the broker writes for one of
 * them is written that way, but at one of git's endpoints (`isGitPath`).
 */
const jsonNames = (grants: readonly Grant[]): readonly string[] => tlsNames(grants)

/**
 * What a profile may be called: lowercase letters, digits and `-`, as a
 * credential's `profile` names it and the log records it. A set is named the
 * same way.
 */
export const isProfileNameForm = (value: string): boolean => /^[a-z0-9][a-z0-9-]*$/.test(value)

/**
 * A variable a profile's clients read a key from, which the guest holds the
 * placeholder in: a name with the form of a key's, so that no profile can set
 * `PATH` or `LD_PRELOAD`.
 */
export const isPlaceholderName = (value: string): boolean =>
  /^[A-Z][A-Z0-9_]*_(?:KEY|TOKEN)$/.test(value)

/** The methods a rule may name. */
export const ruleMethods: ReadonlySet<string> = new Set([
  'DELETE',
  'GET',
  'HEAD',
  'OPTIONS',
  'PATCH',
  'POST',
  'PUT',
])

/**
 * Headers the broker drops, sets or frames a request by, which a key sent as
 * a named header would collide with: each would be dropped before it was sent,
 * replaced by the broker's own, or read as describing the connection or the
 * body rather than as holding a key.
 */
const unsendableHeaders: ReadonlySet<string> = new Set([
  'accept-encoding',
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'expect',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** An HTTP header's name: a token, as RFC 9110 has it. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

/** The shapes `send` takes, for a message refusing one. */
const SEND_SHAPES = 'send is "bearer", { header = "<name>"; } or { basic = "<username>"; }'

/** Why `send` cannot send a key, or `undefined` if it can. */
export const sendProblem = (send: unknown): string | undefined => {
  if (send === 'bearer') return undefined
  if (!isObject(send) || Array.isArray(send)) return SEND_SHAPES
  const keys = Object.keys(send)
  const [only] = keys
  if (keys.length !== 1 || (only !== 'header' && only !== 'basic')) return SEND_SHAPES
  const value = send[only]
  if (only === 'header') {
    if (typeof value !== 'string' || !HEADER_NAME.test(value)) {
      return `${JSON.stringify(value)} is not a header's name`
    }
    if (unsendableHeaders.has(value.toLowerCase())) {
      return `${value} is a header the broker drops, sets or frames a request by, so it cannot carry a key`
    }
    return undefined
  }
  // A Basic username is everything before the first `:`.
  // oxlint-disable-next-line no-control-regex -- control characters are what it refuses.
  return typeof value === 'string' && /^[^:\u0000-\u001f\u007f]+$/.test(value)
    ? undefined
    : `${JSON.stringify(value)} is not a username: one with no ":" and no control characters`
}

/** Whether `send` is a way a key can be sent, as `sendProblem` reads it. */
export const isSend = (send: unknown): send is Send => sendProblem(send) === undefined

/** One fixed segment of a rule's path: what a URL's path may hold, less `%`. */
const RULE_SEGMENT = /^[A-Za-z0-9._~!$&'()+,;=:@-]+$/

/** Why `path` is not a rule's path, or `undefined` if it is. */
export const rulePathProblem = (path: string): string | undefined => {
  if (path === '') return undefined
  if (path.startsWith('/') || path.endsWith('/')) {
    return `${JSON.stringify(path)} is written with no leading or trailing /, and the host's root as ""`
  }
  const segments = path.split('/')
  if (segments.filter(segment => segment === repoSegment).length > 1) {
    return `${JSON.stringify(path)} names ${repoSegment} twice, and a request names one repository`
  }
  for (const [at, segment] of segments.entries()) {
    if (segment === '') return `${JSON.stringify(path)} has an empty segment`
    if (segment === '**') {
      if (at === segments.length - 1) continue
      return `${JSON.stringify(path)} has ** before its last segment, the one place it means any number of segments`
    }
    if (segment === '*' || segment === repoSegment) continue
    if (segment.includes('*')) {
      return `${JSON.stringify(path)} has * inside a segment, where it is a segment of its own`
    }
    if (segment === '.' || segment === '..') {
      return `${JSON.stringify(path)} has a ${segment} segment, which no path it is matched against keeps`
    }
    if (!RULE_SEGMENT.test(segment)) {
      return `${JSON.stringify(path)} has ${JSON.stringify(segment)}, which no path it is matched against holds`
    }
  }
  return undefined
}

/** Whether `rule` names a repository: a git rule, or a path with `{repo}` in it. */
export const namesRepo = (rule: Rule): boolean =>
  'git' in rule || rule.path.split('/').includes(repoSegment)

/** A GraphQL name, which `graphql.withheld` lists fields by. */
const GRAPHQL_FIELD = /^[_A-Za-z][_0-9A-Za-z]*$/

/**
 * A rule as the broker reads it, from its fields as the grant has them, or
 * why it is not one. `chosen` for an `allow` rule, which carries its set and
 * may carry a reader; `slotted` for a grant whose profile has a repository,
 * the only kind whose rules may name one.
 */
const readRule = (
  raw: unknown,
  chosen: boolean,
  slotted: boolean,
): { readonly rule: ChosenRule | PathRule } | { readonly message: string } => {
  if (!isObject(raw) || Array.isArray(raw)) return { message: 'a rule is an object' }
  const fields = new Set(
    chosen ? ['git', 'graphql', 'length', 'mcp', 'method', 'path', 'set'] : ['method', 'path'],
  )
  const unread = Object.keys(raw).find(key => !fields.has(key))
  if (unread !== undefined) {
    return {
      message: `a${chosen ? 'n allow' : ' deny'} rule sets ${unread}, which this broker does not read`,
    }
  }
  const { git, graphql, length, mcp, method, path, set } = raw
  const named = (rule: Rule): { readonly rule: ChosenRule } | { readonly message: string } =>
    typeof set === 'string' && isProfileNameForm(set)
      ? { rule: { ...rule, set } }
      : { message: `the rule ${ruleText(rule)} names no set it was chosen as part of` }

  if (git !== undefined) {
    if (Object.keys(raw).some(key => key !== 'git' && key !== 'set')) {
      return { message: 'a git rule takes git alone, which fixes its methods and paths' }
    }
    if (git !== 'fetch' && git !== 'push') {
      return { message: `git is "fetch" or "push", not ${JSON.stringify(git)}` }
    }
    if (!slotted) return { message: 'a git rule is for a repository, and the grant has none' }
    return named({ git })
  }

  if (typeof path !== 'string') return { message: 'a rule has no path' }
  const problem = rulePathProblem(path)
  if (problem !== undefined) return { message: problem }
  if (path.split('/').includes(repoSegment) && !(chosen && slotted)) {
    return {
      message: chosen
        ? `the rule at ${JSON.stringify(path)} names ${repoSegment}, and the grant has no repository`
        : `the deny rule at ${JSON.stringify(path)} names ${repoSegment}, which a rule of no set cannot`,
    }
  }
  let methods: PathRule['method']
  if (method === '*') {
    methods = '*'
  } else if (
    Array.isArray(method) &&
    method.length > 0 &&
    method.every(each => typeof each === 'string' && ruleMethods.has(each))
  ) {
    methods = [...new Set(method as readonly string[])]
  } else {
    return {
      message: `${JSON.stringify(method)} at ${JSON.stringify(path)} is not "*" or a list of methods`,
    }
  }
  let reader: PathRule['graphql']
  if (graphql !== undefined) {
    if (methods === '*' || methods.length !== 1 || methods[0] !== 'POST') {
      return { message: `the GraphQL rule at ${JSON.stringify(path)} is for POST alone` }
    }
    const withheld = isObject(graphql) ? graphql['withheld'] : undefined
    if (
      !isObject(graphql) ||
      Array.isArray(graphql) ||
      Object.keys(graphql).some(key => key !== 'withheld') ||
      !Array.isArray(withheld) ||
      !withheld.every(name => typeof name === 'string' && GRAPHQL_FIELD.test(name))
    ) {
      return {
        message: `the GraphQL rule at ${JSON.stringify(path)} takes withheld, a list of field names, and nothing else`,
      }
    }
    reader = { withheld: withheld as readonly string[] }
  }
  if (length !== undefined && length !== 'kept') {
    return { message: `length at ${JSON.stringify(path)} is "kept", not ${JSON.stringify(length)}` }
  }
  if (length !== undefined && reader !== undefined) {
    return {
      message: `the GraphQL rule at ${JSON.stringify(path)} sends the body it wrote, so no length the guest stated`,
    }
  }
  let names: McpNames | undefined
  if (mcp !== undefined) {
    if (methods === '*' || methods.length !== 1 || methods[0] !== 'POST') {
      return { message: `the MCP rule at ${JSON.stringify(path)} is for POST alone` }
    }
    if (reader !== undefined || length !== undefined) {
      return {
        message: `the MCP rule at ${JSON.stringify(path)} reads its body, so it takes no graphql and no length`,
      }
    }
    if (path.split('/').includes(repoSegment)) {
      return {
        message: `the MCP rule at ${JSON.stringify(path)} is one endpoint, not a repository's`,
      }
    }
    names = readMcpNames(mcp)
    if (names === undefined) {
      return {
        message: `the MCP rule at ${JSON.stringify(path)} takes tools, and prompts and resources if it likes, each a list of names, and nothing else`,
      }
    }
  }
  const rule: PathRule = {
    ...(reader === undefined ? {} : { graphql: reader }),
    ...(length === undefined ? {} : { length }),
    ...(names === undefined ? {} : { mcp: names }),
    method: methods,
    path,
  }
  return chosen ? named(rule) : { rule }
}

/** The rules of one host of a profile grant, or why they are not rules. */
const readRules = (
  where: string,
  list: unknown,
  chosen: boolean,
  slotted: boolean,
): { readonly rules: readonly (ChosenRule | PathRule)[] } | { readonly message: string } => {
  if (!Array.isArray(list)) return { message: `${where} lists no rules` }
  const rules: Array<ChosenRule | PathRule> = []
  for (const each of list as unknown[]) {
    const read = readRule(each, chosen, slotted)
    if ('message' in read) return { message: `${where}: ${read.message}` }
    rules.push(read.rule)
  }
  return { rules }
}

/** The most segments a repository may span: GitLab's groups nest, and none goes deeper. */
const maxRepoSegments = 20

/** Why `raw` is not what a repository is, or the shape it gives. */
const readRepository = (
  raw: unknown,
): { readonly repository: Repository } | { message: string } => {
  if (
    !isObject(raw) ||
    Array.isArray(raw) ||
    Object.keys(raw).some(key => key !== 'ignoreCase' && key !== 'segments') ||
    typeof raw['ignoreCase'] !== 'boolean' ||
    typeof raw['segments'] !== 'number' ||
    !Number.isInteger(raw['segments']) ||
    raw['segments'] < 1 ||
    raw['segments'] > maxRepoSegments
  ) {
    return {
      message: `a repository is { segments; ignoreCase; }, segments a whole number from 1 to ${String(maxRepoSegments)}`,
    }
  }
  return { repository: { ignoreCase: raw['ignoreCase'], segments: raw['segments'] } }
}

/** A profile grant as the broker reads it, or why it is not one. */
const readProfileGrant = (
  entry: Record<string, unknown>,
): { readonly grant: ProfileGrant } | { readonly message: string } => {
  const { credential, hosts, profile } = entry
  // Not the name the broker's own model server grant is read by.
  if (typeof profile !== 'string' || !isProfileNameForm(profile) || profile === 'model-server') {
    return { message: `${JSON.stringify(profile)} is not a profile's name` }
  }
  const unread = Object.keys(entry).find(
    key => !['credential', 'hosts', 'profile', 'repos', 'repository'].includes(key),
  )
  if (unread !== undefined) {
    return { message: `the ${profile} grant sets ${unread}, which this broker does not read` }
  }
  if (typeof credential !== 'string' || credential === '') {
    return { message: 'a grant needs a credential name' }
  }
  let repository: Repository | undefined
  if (entry['repository'] !== undefined) {
    const read = readRepository(entry['repository'])
    if ('message' in read) return { message: `the ${profile} grant: ${read.message}` }
    repository = read.repository
  }
  if (!isObject(hosts) || Array.isArray(hosts) || Object.keys(hosts).length === 0) {
    return { message: `the ${profile} grant reaches no host` }
  }
  const read: Record<string, ProfileHost> = {}
  for (const [host, raw] of Object.entries(hosts)) {
    // A name with a dot, in the form the TLS listener compares it in: never
    // an address, which the tunnel judges as one, and never a single label.
    if (!isHostname(host) || !host.includes('.')) {
      return {
        message: `${JSON.stringify(host)} in the ${profile} grant is not a lowercase hostname with a dot`,
      }
    }
    const where = `the ${profile} grant's ${host}`
    if (!isObject(raw) || Array.isArray(raw)) return { message: `${where} is not an object` }
    const field = Object.keys(raw).find(
      key => !['allow', 'deny', 'pages', 'redirects', 'send'].includes(key),
    )
    if (field !== undefined) {
      return { message: `${where} sets ${field}, which this broker does not read` }
    }
    const { pages, redirects, send } = raw
    if (!isSend(send)) return { message: `${where}: ${sendProblem(send) ?? ''}` }
    if (redirects !== undefined && redirects !== 'return') {
      return { message: `${where}: redirects is "return", not ${JSON.stringify(redirects)}` }
    }
    if (pages !== undefined && pages !== 'github') {
      return { message: `${where}: pages is "github", not ${JSON.stringify(pages)}` }
    }
    if (pages !== undefined && repository === undefined) {
      return { message: `${where}: pages puts a link under a repository, and the grant has none` }
    }
    const allow = readRules(where, raw['allow'], true, repository !== undefined)
    if ('message' in allow) return allow
    if (allow.rules.length === 0) {
      return { message: `${where} allows nothing, so it is not one of the grant's hosts` }
    }
    const deny = readRules(where, raw['deny'], false, false)
    if ('message' in deny) return deny
    read[host] = {
      allow: allow.rules.filter((rule): rule is ChosenRule => 'set' in rule),
      deny: deny.rules.filter((rule): rule is PathRule => 'path' in rule),
      ...(pages === undefined ? {} : { pages }),
      ...(redirects === undefined ? {} : { redirects }),
      send,
    }
  }
  const rules = Object.values(read).flatMap(at => at.allow)

  if (repository === undefined) {
    if (entry['repos'] !== undefined) {
      return { message: `the ${profile} grant lists repos, and has no repository` }
    }
    return { grant: { credential, hosts: read, profile } }
  }
  const { repos } = entry
  if (!isObject(repos) || Array.isArray(repos)) {
    return { message: `the ${profile} grant has a repository, and no repos listing them` }
  }
  const listed: Record<string, readonly string[]> = {}
  const seen = new Set<string>()
  for (const [repo, sets] of Object.entries(repos)) {
    if (!isRepo(repo, repository)) {
      return {
        message: `${JSON.stringify(repo)} is not a repository of ${String(repository.segments)} segments`,
      }
    }
    const normal = normaliseRepo(repo, repository)
    if (seen.has(normal)) return { message: `the ${profile} grant lists ${normal} twice` }
    seen.add(normal)
    if (
      !Array.isArray(sets) ||
      sets.length === 0 ||
      !sets.every(set => typeof set === 'string' && isProfileNameForm(set))
    ) {
      return { message: `the ${profile} grant's ${repo} lists no sets` }
    }
    // A set no rule of which names a repository would apply to the whole
    // account, which listing it under one repository would hide.
    const unslotted = (sets as readonly string[]).find(
      set => !rules.some(rule => rule.set === set && namesRepo(rule)),
    )
    if (unslotted !== undefined) {
      return {
        message: `the ${profile} grant lists ${unslotted} for ${repo}, and none of its rules names a repository`,
      }
    }
    listed[repo] = [...new Set(sets as readonly string[])]
  }
  const unlisted = rules.find(
    rule => namesRepo(rule) && !Object.values(listed).some(sets => sets.includes(rule.set)),
  )
  if (unlisted !== undefined) {
    return {
      message: `the ${profile} grant's rule ${ruleText(unlisted)} names a repository, and no repository lists ${unlisted.set}`,
    }
  }
  return { grant: { credential, hosts: read, profile, repos: listed, repository } }
}
/**
 * The names the broker's TLS certificate and key are loaded under, beside the
 * credentials. Taken out of the credentials it serves before it serves any, so
 * no grant can send either upstream.
 */
export const tlsCertificateCredential = 'broker.tls-certificate'
export const tlsKeyCredential = 'broker.tls-key'

/**
 * What a model server may be called: lowercase letters, digits and `-`, as one
 * path segment that needs no encoding and reads the same in the log.
 */
export const isModelServerName = (value: string): boolean => /^[a-z0-9][a-z0-9-]*$/.test(value)

/** A TCP port: a whole number from 1 to 65535. */
export const isTcpPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535

/** The two requests git makes to fetch over HTTP: the ref advertisement, and the fetch. */
export type FetchOperation = 'fetch' | 'ls-refs'

/** Those, and the two it makes to push: the advertisement a push asks for, and the push. */
export type GitOperation = FetchOperation | 'push' | 'push-refs'

/** The endpoints of a model server a grant may reach. */
export type ModelServerOperation =
  | 'chat-completions'
  | 'embeddings'
  | 'list-models'
  | 'rerank'
  | 'responses'
  | 'systemone'

/**
 * A read on a name the broker answers that no grant covers: git's two fetch
 * requests, or anything else read with GET or HEAD.
 */
export type AnonymousOperation = FetchOperation | 'read'

export type Operation = AnonymousOperation | GitOperation | ModelServerOperation

/** An MCP rule a request matched: what it lets a message name, its set, and it as text. */
export interface McpChoice {
  readonly names: McpNames
  readonly rule: string
  readonly set: string
}

/**
 * Where a request is going, once it is known to be one this broker serves.
 *
 * Split by kind rather than carrying one `Allow` with optional fields,
 * because each is sent differently. A profile's request goes to one of its
 * hosts with the key sent as the host says, its headers carried but for git's,
 * which are built. A model server's goes to a server the grant names, with a
 * credential only if the grant holds one. An anonymous one goes to the host it
 * was addressed to with no credential at all.
 */
export type Decision =
  | {
      readonly _tag: 'ModelServer'
      readonly credential?: string
      /** `127.0.0.1:<port>`: where the request goes. */
      readonly host: string
      /** The grant's `models`, the only ones a call may name, where it lists any. */
      readonly models?: readonly string[]
      readonly operation: ModelServerOperation
      /** The server's name, as the grant spells it. */
      readonly server: string
      readonly upstream: string
    }
  | {
      readonly _tag: 'Profile'
      readonly credential: string
      /** Set for git's reader: what git asked for, whose headers are built rather than carried. */
      readonly git?: GitOperation
      /** Set for a rule with GraphQL's reader: the body is read and checked before anything is sent. */
      readonly graphql?: { readonly withheld: readonly string[] }
      readonly host: string
      /** Set for a rule that sends a body with the length the guest stated (`uploadLength`). */
      readonly length?: 'kept'
      /**
       * Set for a request at an MCP endpoint: every MCP rule the request
       * matched, of whichever set, since the body alone says which one allows
       * it. `rule` and `set` are the first's until the body is read.
       */
      readonly mcp?: readonly McpChoice[]
      /** Set at a host whose page links are put back under `repo` (`pagesOf`). */
      readonly pages?: 'github'
      readonly profile: string
      /** Set at a host whose redirects go back to the guest. */
      readonly redirects?: 'return'
      /** The repository the request named, as the *grant* spells it, for a rule naming one. */
      readonly repo?: string
      /** The rule that allowed it, as text: its methods and its path, or its git access. */
      readonly rule: string
      readonly send: Send
      /** Whether the request sends a body: anything but a GET or a HEAD, and a git fetch or push. */
      readonly sendsBody: boolean
      /** The set the rule was chosen as part of. */
      readonly set: string
      readonly upstream: string
    }
  | {
      readonly _tag: 'Anonymous'
      /** A name the broker answers: where the request goes. */
      readonly host: string
      readonly operation: AnonymousOperation
      readonly upstream: string
    }
  | {
      readonly _tag: 'Deny'
      /**
       * What the request named that the reason repeats, under the field the
       * log gives it elsewhere, so that the log records it as a fact of its own
       * rather than only inside a sentence.
       */
      readonly asked?: Asked
      /**
       * Set where a percent-escape in the path is why it was refused, so that
       * it is not sent on without a credential instead (`decideAddressed`).
       */
      readonly escaped?: true
      /** Set for a request addressed to one of `jsonNames`, whose refusal is written in JSON. */
      readonly json?: true
      readonly reason: string
      readonly status: number
    }

/** A host, a repository or a model server, as a request named it. */
interface Asked {
  readonly host?: string
  readonly scope?: string
  readonly server?: string
}

const deny = (status: number, reason: string, asked?: Asked): Decision => ({
  _tag: 'Deny',
  ...(asked === undefined ? {} : { asked }),
  reason,
  status,
})

/** A refusal for a percent-escape in the path, which no read without a credential stands in for. */
const denyEscape = (reason: string, asked?: Asked): Decision => ({
  _tag: 'Deny',
  ...(asked === undefined ? {} : { asked }),
  escaped: true,
  reason,
  status: 403,
})

/**
 * Whether `path` is one of git's endpoints, whose refusal git prints only as
 * text, and as `remote: broker: …`.
 */
const isGitPath = (path: string): boolean =>
  path.endsWith('/info/refs') ||
  path.endsWith('/git-upload-pack') ||
  path.endsWith('/git-receive-pack')

/**
 * `decision`, set to be written in JSON if it refuses a request addressed to
 * one of `jsonNames` at `path`, which is not one of git's endpoints.
 */
const refusedAt = (
  grants: readonly Grant[],
  host: string,
  path: string,
  decision: Decision,
): Decision =>
  decision._tag === 'Deny' && jsonNames(grants).includes(host) && !isGitPath(path)
    ? { ...decision, json: true }
    : decision

/** One segment of a repository's name, with no path traversal and nothing that needs encoding. */
const REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Git protocol version, as git sends it. Forwarded rather than constructed
 * because it is a negotiation between the guest's git and the upstream, and
 * bounded by this pattern because it is the one request header that is the
 * guest's to choose.
 */
const GIT_PROTOCOL = /^version=[0-9]$/

/** `owner/repo.git` and `owner/repo` are the same repository to git, and to a forge. */
const withoutGit = (repo: string): string => (repo.endsWith('.git') ? repo.slice(0, -4) : repo)

/**
 * Whether `repo` names a repository a grant may hold, as `repository` has
 * them: that many segments, each a name, with or without `.git`.
 */
export const isRepo = (repo: string, repository: Repository): boolean => {
  const segments = withoutGit(repo).split('/')
  return (
    segments.length === repository.segments && segments.every(segment => REPO_SEGMENT.test(segment))
  )
}

/**
 * The form two spellings of one repository are compared in: without `.git`,
 * and lowercased where the service matches names ignoring case, so that a
 * grant for `owner/repo` covers a clone of `Owner/Repo` there. The
 * *upstream* URL is built from the grant's spelling, so this normalisation
 * never decides what is requested.
 */
export const normaliseRepo = (repo: string, repository: Repository): string =>
  repository.ignoreCase ? withoutGit(repo).toLowerCase() : withoutGit(repo)

/** The fields a model server's grant carries. */
const modelServerFields: ReadonlySet<string> = new Set([
  'credential',
  'models',
  'name',
  'port',
  'profile',
])

/**
 * Read the grants a broker was started with.
 *
 * Fails closed and fails loudly: a broker that started with a grant it could not
 * parse would serve a smaller policy than the one written down, which is the
 * kind of difference nobody notices until the fetch that should have been
 * refused succeeds.
 */
export const parseGrants = (json: string): { grants: Grant[] } | { message: string } => {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return { message: '--grants is not JSON' }
  }
  if (!Array.isArray(raw)) return { message: '--grants must be a JSON array' }

  const grants: Array<Grant> = []
  for (const entry of raw as unknown[]) {
    if (!isObject(entry)) return { message: 'a grant must be an object' }
    const { credential, profile } = entry

    if (profile !== 'model-server') {
      const read = readProfileGrant(entry)
      if ('message' in read) return read
      const { grant } = read
      if (grants.some(other => other.profile === grant.profile)) {
        return {
          message: `there are two ${grant.profile} grants, and a request could not choose one`,
        }
      }
      // A request is routed by the name it was addressed to, so a name is one
      // grant's or none.
      const taken = tlsNames(grants)
      const shared = Object.keys(grant.hosts).find(host => taken.includes(host))
      if (shared !== undefined) {
        return {
          message: `${shared} is a host of the ${grant.profile} grant and of another, and a request to it could not choose one`,
        }
      }
      grants.push(grant)
      continue
    }

    // Refused rather than ignored: a field this file does not read is a limit
    // someone wrote down that nothing would enforce.
    const unread = Object.keys(entry).find(key => !modelServerFields.has(key))
    if (unread !== undefined) {
      return { message: `the model-server grant sets ${unread}, which this broker does not read` }
    }
    const { models, name, port } = entry
    if (typeof name !== 'string' || !isModelServerName(name)) {
      return { message: `${JSON.stringify(name)} is not a model server's name` }
    }
    if (!isTcpPort(port)) {
      return { message: `the ${name} model server's port, ${JSON.stringify(port)}, is not one` }
    }
    if (credential !== undefined && (typeof credential !== 'string' || credential === '')) {
      return { message: `the ${name} model server's credential is not a name` }
    }
    if (
      models !== undefined &&
      (!Array.isArray(models) ||
        models.length === 0 ||
        !models.every(model => typeof model === 'string' && model !== ''))
    ) {
      return { message: `the ${name} model server's models are not a list of names` }
    }
    if (grants.some(grant => isModelServerGrant(grant) && grant.name === name)) {
      return {
        message: `there are two model servers named ${name}, and a request could not choose one`,
      }
    }
    grants.push({
      ...(credential === undefined ? {} : { credential }),
      ...(models === undefined ? {} : { models: models as readonly string[] }),
      name,
      port,
      profile,
    })
  }
  return { grants }
}

/**
 * What the guest holds where a client reads its key, so that an unmodified
 * client reaches the broker: each variable a granted profile's
 * `placeholders` names.
 *
 * A **placeholder**, and that is load-bearing rather than tidy: a client
 * refuses to construct itself with no key at all, so a VM that deliberately
 * holds no key still needs something in the variable for a request to be made
 * — the broker replaces it with the real one, which never leaves the host.
 * Anything reading it inside the guest learns nothing.
 *
 * This is content, not policy. A module that unsets these makes a client send
 * no key, which the broker sets regardless, or fail to start. It cannot make a
 * credential reachable, which is the thing worth protecting.
 */
export const guestPlaceholderKey = 'igloo-broker-holds-the-real-key'

/** The first path segment of every request for a model server. */
const modelServerPrefix = 'local'

/**
 * The endpoints a model server serves, and the operation each one is: the
 * ones every OpenAI-compatible server shares, a model call in either shape,
 * embeddings and the listing a client finds models by; a reranking, in the
 * shape llama.cpp and others serve, which scores documents against a query;
 * and llama.cpp's call of a decision model, which answers typed questions
 * about a state with probabilities rather than text. Each call finds its model
 * as a chat completion does, by the body's `model`.
 *
 * Each call has one path here. A server's aliases for the same call are left
 * out, since one path is all a client needs.
 *
 * A server's other endpoints are left out, because what they reach is not a
 * model call: some read other clients' requests, some save to files on the
 * host, and some load, unload or reconfigure models for every client of that
 * server.
 */
const modelServerEndpoints: Readonly<Record<string, ModelServerOperation>> = {
  'v1/chat/completions': 'chat-completions',
  'v1/embeddings': 'embeddings',
  'v1/models': 'list-models',
  'v1/rerank': 'rerank',
  'v1/responses': 'responses',
  'v1/systemone': 'systemone',
}

/**
 * Whether an operation sends a body: a model listing, a ref advertisement and
 * a read are read.
 */
const sendsBody = (operation: Operation): boolean =>
  operation !== 'list-models' &&
  operation !== 'ls-refs' &&
  operation !== 'push-refs' &&
  operation !== 'read'

/** How each model server operation is requested: a listing is read, the rest are sent a body. */
const methodOf = (operation: ModelServerOperation): 'GET' | 'POST' =>
  sendsBody(operation) ? 'POST' : 'GET'

/** An escaped `/` or `\`, as a decoded segment holds one. */
const SEPARATOR = /[/\\]/

/**
 * Whether `pattern`, a rule's path, matches a request's path, its segments
 * `decoded` and as `written`: `*` any one segment, a last `**` any number of
 * them, none included, `""` the root alone, `{repo}` the `width` segments of a
 * repository, and every other segment compared, decoded, as written in the
 * rule. Where it does, the repository `{repo}` stood for, as the request
 * spelled it, and where in the path it starts.
 *
 * A segment holding an escaped `/` or `\` is one segment here and may be
 * several to the upstream, so only a last `**`, which takes any number, may
 * take it; and a repository's name takes no escape at all. Where either is
 * all that keeps the pattern from matching, the reason is returned as
 * `escaped`.
 */
const matchPath = (
  pattern: string,
  decoded: readonly string[],
  written: readonly string[],
  width: number,
):
  | { readonly repo?: { readonly asked: string; readonly start: number } }
  | { readonly escaped: string }
  | undefined => {
  const parts = pattern === '' ? [] : pattern.split('/')
  const start = parts.indexOf(repoSegment)
  const segments =
    start < 0
      ? parts
      : [
          ...parts.slice(0, start),
          ...Array.from({ length: width }, () => '*'),
          ...parts.slice(start + 1),
        ]
  const open = segments.at(-1) === '**'
  const fixed = open ? segments.slice(0, -1) : segments
  const matches =
    (open ? decoded.length >= fixed.length : decoded.length === fixed.length) &&
    fixed.every((segment, at) => segment === '*' || segment === decoded[at])
  if (!matches) return undefined
  const split = fixed.findIndex((_, at) => SEPARATOR.test(decoded[at] ?? ''))
  if (split >= 0) {
    return {
      escaped: `${written[split] ?? ''} escapes a / or \\, which only a rule's last ** may take`,
    }
  }
  if (start < 0) return {}
  const repo = written.slice(start, start + width)
  const escape = repo.find(segment => segment.includes('%'))
  if (escape !== undefined) {
    return { escaped: `${escape} is part of a repository's name, which takes no percent-escape` }
  }
  return { repo: { asked: repo.join('/'), start } }
}

/**
 * Whether a deny rule matches a request by `method` at a path, escapes or
 * not, and whether an escaped `/` or `\` is read as part of a segment or
 * between two: an upstream may read it either way, and a last `**` that
 * allows the request takes it either way too.
 */
const denies = (
  rule: PathRule,
  method: string,
  decoded: readonly string[],
  written: readonly string[],
): boolean => {
  if (rule.method !== '*' && !rule.method.includes(method)) return false
  if (matchPath(rule.path, decoded, written, 0) !== undefined) return true
  const split = decoded.flatMap(segment => segment.split(SEPARATOR))
  return matchPath(rule.path, split, split, 0) !== undefined
}

/** A rule as the log and a refusal name it: `GET,HEAD v2/**`, the root as `/`, a git rule as `git fetch`. */
export const ruleText = (rule: Rule): string =>
  'git' in rule
    ? `git ${rule.git}`
    : `${rule.method === '*' ? '*' : rule.method.join(',')} ${rule.path === '' ? '/' : rule.path}`

/**
 * The repository of `grant` that `asked`, a request's spelling of one, names,
 * as the grant spells it and without `.git`, if its list holds `set`.
 */
const grantedRepo = (grant: ProfileGrant, asked: string, set: string): string | undefined => {
  const { repos, repository } = grant
  if (repos === undefined || repository === undefined) return undefined
  const wanted = repository.ignoreCase ? asked.toLowerCase() : asked
  const granted = Object.keys(repos).find(
    repo => repos[repo]?.includes(set) === true && normaliseRepo(repo, repository) === wanted,
  )
  return granted === undefined ? undefined : withoutGit(granted)
}

/** A request's spelling of a repository as a refusal names it, in the form it was compared in. */
const shownRepo = (grant: ProfileGrant, asked: string): string =>
  grant.repository?.ignoreCase === true ? asked.toLowerCase() : asked

/**
 * Route a request for a profile grant's host, or `undefined` if the path's
 * host is none of them.
 *
 * A `deny` rule that matches refuses it, whatever is chosen; then git's
 * reader takes a git endpoint at a host with a git rule (`gitReader`);
 * then a chosen rule that matches allows it, one naming `{repo}` only for a
 * repository whose list holds its set; and anything else is refused. Order
 * means nothing: of the chosen rules that match, one with no reader is taken
 * before one with GraphQL's, since a request any rule allows unread is
 * allowed.
 *
 * Rules are matched against the path's segments `decoded`, and the upstream
 * is the host and the path's segments as `written` — `decide` has refused
 * an empty segment and any escape decoding could make mean another path
 * (`decodedSegment`), and the URL parser has resolved every `.` and `..`, so
 * the path sent is the one the rule matched, as the upstream decodes it —
 * with a repository spelled as the grant spells it, and its query, rebuilt so
 * that each name and value is encoded. A GraphQL request goes without its
 * query, since a server may take an operation from the query in place of the
 * body that was read.
 */
const routeProfile = (
  grants: readonly Grant[],
  method: string,
  decoded: readonly string[],
  written: readonly string[],
  query: URLSearchParams,
): Decision | undefined => {
  const [host, ...rest] = decoded
  const sentRest = written.slice(1)
  if (host === undefined) return undefined
  const lowered = host.toLowerCase()
  const grant = grants
    .filter(isProfileGrant)
    .find(candidate => Object.hasOwn(candidate.hosts, lowered))
  const at = grant?.hosts[lowered]
  if (grant === undefined || at === undefined) return undefined

  const path = `/${sentRest.join('/')}`
  const denied = at.deny.find(rule => denies(rule, method, rest, sentRest))
  if (denied !== undefined) {
    return deny(
      403,
      `${method} ${path} is refused at ${lowered} by the ${grant.profile} profile's deny rule ${ruleText(denied)}`,
      { host: lowered },
    )
  }
  if (at.allow.some(rule => 'git' in rule)) {
    const git = gitReader(grant, lowered, at, method, rest, sentRest, query.get('service'))
    if (git !== undefined) return git
  }

  // Each rule whose path matches, with the repository it names as granted, a
  // rule naming one counting only where the grant lists it for its set.
  const width = grant.repository?.segments ?? 0
  let unlisted: string | undefined
  let escaped: string | undefined
  const named = at.allow.flatMap(
    (
      rule,
    ): readonly {
      readonly repo?: { readonly asked: string; readonly granted: string; readonly start: number }
      readonly rule: PathRule & { readonly set: string }
    }[] => {
      if ('git' in rule) return []
      const matched = matchPath(rule.path, rest, sentRest, width)
      if (matched === undefined) return []
      if ('escaped' in matched) {
        if (rule.method === '*' || rule.method.includes(method)) escaped = matched.escaped
        return []
      }
      if (matched.repo === undefined) return [{ rule }]
      const repo = grantedRepo(grant, matched.repo.asked, rule.set)
      if (repo !== undefined) return [{ repo: { ...matched.repo, granted: repo }, rule }]
      if (rule.method === '*' || rule.method.includes(method)) unlisted = matched.repo.asked
      return []
    },
  )
  const matching = named.filter(({ rule }) => rule.method === '*' || rule.method.includes(method))
  // A rule that reads no body allows more than one that does, so it is the
  // one taken where both match.
  const chosen =
    matching.find(({ rule }) => rule.graphql === undefined && rule.mcp === undefined) ?? matching[0]
  if (chosen === undefined) {
    if (escaped !== undefined) {
      return denyEscape(`${method} ${path} is refused at ${lowered}: ${escaped}`, {
        host: lowered,
      })
    }
    // A path a chosen rule names, by other methods: a `*` rule would have
    // matched any.
    const methods = [
      ...new Set(named.flatMap(({ rule }) => (rule.method === '*' ? [] : rule.method))),
    ]
    if (methods.length > 0) {
      return deny(
        405,
        `${method} ${path} is not something this VM may do through ${lowered}, which allows ${methods.join(', ')} there`,
        { host: lowered },
      )
    }
    if (unlisted !== undefined) {
      const scope = shownRepo(grant, unlisted)
      return deny(
        403,
        `${method} ${path} is not something this VM may do for ${scope} through ${lowered}`,
        { scope },
      )
    }
    return deny(403, `${method} ${path} is not something this VM may do through ${lowered}`, {
      host: lowered,
    })
  }
  const { repo, rule } = chosen
  const sent =
    repo === undefined
      ? sentRest
      : [
          ...sentRest.slice(0, repo.start),
          ...repo.granted.split('/'),
          ...sentRest.slice(repo.start + width),
        ]
  const filter = rule.graphql === undefined ? new URLSearchParams(query).toString() : ''
  // An MCP endpoint's rules in every set are one list of what a message may
  // name: a tool one set allows and another doesn't is allowed.
  const mcp =
    rule.mcp === undefined
      ? undefined
      : matching.flatMap(({ rule: each }) =>
          each.mcp === undefined ? [] : [{ names: each.mcp, rule: ruleText(each), set: each.set }],
        )
  return {
    _tag: 'Profile',
    credential: grant.credential,
    ...(rule.graphql === undefined ? {} : { graphql: rule.graphql }),
    host: lowered,
    ...(rule.length === undefined ? {} : { length: rule.length }),
    ...(mcp === undefined ? {} : { mcp }),
    ...(at.pages === undefined || repo === undefined ? {} : { pages: at.pages }),
    profile: grant.profile,
    ...(at.redirects === undefined ? {} : { redirects: at.redirects }),
    ...(repo === undefined ? {} : { repo: repo.granted }),
    rule: ruleText(rule),
    send: at.send,
    sendsBody: method !== 'GET' && method !== 'HEAD',
    set: rule.set,
    upstream: `https://${lowered}/${sent.join('/')}${filter === '' ? '' : `?${filter}`}`,
  }
}

/**
 * Route a git request at a profile host with a git rule, or `undefined` if
 * the path is not a git endpoint, which leaves it to the host's other rules.
 *
 * git's smart HTTP is three endpoints under a repository: the ref
 * advertisement, `info/refs` with a `service`, by GET; the fetch,
 * `git-upload-pack`; and the push, `git-receive-pack`, each by POST. A
 * `fetch` rule serves the advertisement for a fetch and the fetch, and a
 * `push` rule the advertisement for a push and the push, each for a
 * repository the grant lists for its set. A push is refused at its
 * advertisement as well as at the push, since the advertisement is where git
 * asks whether it may push at all: refusing only the second would let a push
 * start and fail late.
 *
 * The repository is exactly the path before the endpoint, with or without
 * `.git`; anything longer or shorter is not a shape this serves, which is
 * also what makes `..` unreachable; it takes no percent-escape, its
 * segments `decoded` and as `written` naming it alike. The endpoint is read
 * decoded, so an escape cannot move a push past this reader. The upstream is built from the grant's
 * spelling and a fixed template, `https://<host>/<repo>.git/<endpoint>`: the
 * request decided which repository applies and nothing else.
 */
const gitReader = (
  grant: ProfileGrant,
  host: string,
  at: ProfileHost,
  method: string,
  rest: readonly string[],
  written: readonly string[],
  service: string | null,
): Decision | undefined => {
  const last = rest.at(-1)
  let operation: GitOperation
  let head: readonly string[]
  if (last === 'refs' && rest.at(-2) === 'info') {
    if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
      return deny(404, 'the ref advertisement takes ?service=git-upload-pack or git-receive-pack')
    }
    if (method !== 'GET') return deny(405, `${method} is not how a ref advertisement is requested`)
    operation = service === 'git-upload-pack' ? 'ls-refs' : 'push-refs'
    head = rest.slice(0, -2)
  } else if (last === 'git-upload-pack' || last === 'git-receive-pack') {
    operation = last === 'git-upload-pack' ? 'fetch' : 'push'
    if (method !== 'POST') return deny(405, `${method} is not how a ${operation} is requested`)
    head = rest.slice(0, -1)
  } else {
    return undefined
  }
  const pushes = operation === 'push' || operation === 'push-refs'

  const width = grant.repository?.segments ?? 0
  if (head.length !== width) {
    return deny(
      404,
      `a git URL at ${host} is /<repository>/…, and a repository here is ${String(width)} segments`,
    )
  }
  const escape = written.slice(0, head.length).find(segment => segment.includes('%'))
  if (escape !== undefined) {
    return denyEscape(
      `${escape} is part of a repository's name at ${host}, which takes no percent-escape`,
    )
  }
  const asked = withoutGit(head.join('/'))
  const reading = (access: GitRule['git']) =>
    at.allow.flatMap(rule => {
      if (!('git' in rule) || rule.git !== access) return []
      const repo = grantedRepo(grant, asked, rule.set)
      return repo === undefined ? [] : [{ repo, rule }]
    })
  const [served] = reading(pushes ? 'push' : 'fetch')
  if (served === undefined) {
    const scope = shownRepo(grant, asked)
    return pushes && reading('fetch').length > 0
      ? deny(403, `this VM may fetch ${scope}, not push to it`, { scope })
      : deny(403, `${scope} is not a repository this VM may ${pushes ? 'push to' : 'fetch'}`, {
          scope,
        })
  }
  return {
    _tag: 'Profile',
    credential: grant.credential,
    git: operation,
    host,
    profile: grant.profile,
    repo: served.repo,
    rule: ruleText(served.rule),
    send: at.send,
    sendsBody: operation === 'fetch' || operation === 'push',
    set: served.rule.set,
    upstream: `https://${host}/${served.repo}.git/${gitEndpoints[operation]}`,
  }
}

/** Where each git request goes, under a repository's `.git`. */
const gitEndpoints: Readonly<Record<GitOperation, string>> = {
  fetch: 'git-upload-pack',
  'ls-refs': 'info/refs?service=git-upload-pack',
  push: 'git-receive-pack',
  'push-refs': 'info/refs?service=git-receive-pack',
}

/**
 * Route a request for a model server, or `undefined` if the path does not ask
 * for one. The path is `/local/<name>/` and an endpoint `modelServerEndpoints`
 * lists.
 *
 * The upstream is loopback, the grant's port and the table's key. A listing's
 * query is not carried: no endpoint here reads one.
 */
const routeModelServer = (
  grants: readonly Grant[],
  method: string,
  segments: readonly string[],
): Decision | undefined => {
  const [prefix, name, ...rest] = segments
  if (prefix !== modelServerPrefix) return undefined
  const grant = grants.filter(isModelServerGrant).find(candidate => candidate.name === name)
  if (name === undefined || grant === undefined) {
    return deny(
      403,
      `no model server${name === undefined ? '' : ` named ${name}`} is brokered for this VM`,
      name === undefined ? undefined : { server: name },
    )
  }

  const asked = rest.join('/')
  for (const [path, operation] of Object.entries(modelServerEndpoints)) {
    if (path !== asked) continue
    if (method !== methodOf(operation)) {
      return deny(405, `${method} is not how ${path} is requested`)
    }
    const host = `127.0.0.1:${String(grant.port)}`
    return {
      _tag: 'ModelServer',
      ...(grant.credential === undefined ? {} : { credential: grant.credential }),
      host,
      ...(grant.models === undefined ? {} : { models: grant.models }),
      operation,
      server: grant.name,
      upstream: `http://${host}/${path}`,
    }
  }
  return deny(404, `${name} is brokered, but /${asked} is not an endpoint this VM may call`, {
    server: name,
  })
}

/**
 * Whether this request is one the grants permit, and if so what to send upstream.
 *
 * Pure. `target` is the request URL as received; nothing is taken from it
 * except the path, as a sequence of segments matched against a model server's
 * endpoints or a profile's rules, and a profile's query, git's `service` among
 * it. On the plain listener that is a model server's alone: a profile grant's
 * hosts are answered by name (`decideAddressed`).
 */
export const decide = (grants: readonly Grant[], method: string, target: string): Decision =>
  decideAt(grants, method, target, false)

/** `decide`, routing a profile grant's hosts too when the request was `addressed` to one by name. */
const decideAt = (
  grants: readonly Grant[],
  method: string,
  target: string,
  addressed: boolean,
): Decision => {
  // Parsed against a base, because a request target is not always a URL: a
  // client that sends no `Host` — anything speaking HTTP/1.0 — leaves the server
  // reporting the bare path, which is not one on its own. The base is inert
  // either way, since nothing below reads the authority; an absolute-form target
  // carrying an authority of the guest's choosing is therefore normalised away
  // rather than merely unused.
  let url: URL
  try {
    url = new URL(target, 'http://broker.invalid')
  } catch {
    return deny(400, 'unparseable request target')
  }
  return refusedAt(
    grants,
    url.pathname.split('/')[1]?.toLowerCase() ?? '',
    url.pathname,
    route(grants, method, url, addressed),
  )
}

/** `decideAt`, once the target is parsed. */
const route = (
  grants: readonly Grant[],
  method: string,
  url: URL,
  addressed: boolean,
): Decision => {
  if (grants.length === 0) return deny(403, 'this VM has no brokered credential')

  // A host's root, `/<host>/`, is the host alone: the one place an empty
  // segment is the path's own rather than a gap in it.
  const written = url.pathname
    .replace(/^(\/[^/]+)\/$/, '$1')
    .split('/')
    .slice(1)
  if (written.some(segment => segment === '')) return deny(404, 'empty path segment')
  const decoded: string[] = []
  for (const segment of written) {
    const read = decodedSegment(segment)
    if (typeof read !== 'string') return denyEscape(`${segment} ${read.refused}`)
    decoded.push(read)
  }

  // A profile's host by its name, where the request was addressed to one,
  // and a model server by its path.
  const profile = addressed
    ? routeProfile(grants, method, decoded, written, url.searchParams)
    : undefined
  if (profile !== undefined) return profile
  const local = routeModelServer(grants, method, decoded)
  if (local !== undefined) return local
  return deny(404, 'not an endpoint this broker serves')
}

/**
 * A path's segment, decoded, or why its escapes are refused: each is one that
 * decoding could make mean another path, whichever parser reads it. An escaped
 * `%` reads differently decoded once and twice; a control character or bytes
 * that are not UTF-8 are no name a rule could write; and an escaped `/` or `\`
 * that hides an empty segment, `.` or `..` is a path the URL parser has not
 * resolved and an upstream may.
 */
const decodedSegment = (segment: string): string | { readonly refused: string } => {
  if (!segment.includes('%')) return segment
  if (/%25/i.test(segment)) return { refused: 'escapes a %, which decodes differently twice' }
  let decoded: string
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    return { refused: 'holds a malformed escape, or one that is not UTF-8' }
  }
  // oxlint-disable-next-line no-control-regex -- control characters are what it looks for
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return { refused: 'escapes a control character' }
  if (
    SEPARATOR.test(decoded) &&
    decoded.split(SEPARATOR).some(piece => ['', '.', '..'].includes(piece))
  ) {
    return { refused: 'escapes a / or \\ around an empty segment, . or ..' }
  }
  return decoded
}

/**
 * Whether a request the TLS listener received is one the grants permit.
 *
 * The listener is reached by a client that connected to a host by its own
 * name, so its paths carry no host: the name it was addressed to is read
 * instead, and stands where the path form puts one. Only a name the grants are
 * answered at is read as one, so a guest choosing the name chooses among those
 * and nothing else; the rest is `decide`'s, unchanged.
 *
 * A read that no grant serves is sent on without a credential if `reach`, the
 * tunnel's scope, takes in the name: the guest could have sent it through the
 * tunnel itself had the broker not answered the name, and nothing is added to
 * it. Its path and query go as the guest sent them, since no grant is being
 * matched against them. Anything else no grant serves is refused as `decide`
 * refuses it, and so is a read refused for an escape in its path, which would
 * otherwise go without the credential a rule would send were it unescaped.
 *
 * `url` is the request URL as received, whose authority is the request's
 * `Host`.
 */
export const decideAddressed = (
  grants: readonly Grant[],
  method: string,
  url: string,
  reach: TunnelScope = [],
): Decision => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return deny(400, 'unparseable request target')
  }
  // One trailing dot is the same name, as it is to the tunnel.
  const host = parsed.hostname.toLowerCase()
  const name = host.endsWith('.') ? host.slice(0, -1) : host
  if (!tlsNames(grants).includes(name)) {
    return refusedAt(
      grants,
      name,
      parsed.pathname,
      deny(421, `${name} is not answered here for this VM`, { host: name }),
    )
  }
  const granted = decideAt(grants, method, `/${name}${parsed.pathname}${parsed.search}`, true)
  if (granted._tag !== 'Deny') return granted
  if (granted.escaped === true) return granted

  const operation = readOf(method, parsed)
  if (operation === undefined) return granted
  const reached = reach === 'any' || reach.some(each => each.toLowerCase() === name)
  if (!reached) {
    // A refusal that names a repository says enough. One that says only that
    // this is no git endpoint hides why a read was not sent on.
    return granted.status === 404
      ? refusedAt(
          grants,
          name,
          parsed.pathname,
          deny(
            403,
            `no grant covers this, and the tunnel does not reach ${name}, so it is not sent without one either`,
            { host: name },
          ),
        )
      : granted
  }
  return {
    _tag: 'Anonymous',
    host: name,
    operation,
    upstream: `https://${name}${parsed.pathname}${parsed.search}`,
  }
}

/**
 * What a request is, if it only reads: git's ref advertisement for a fetch,
 * its fetch, or anything else asked for with GET or HEAD. A push's ref
 * advertisement is a GET, and is the start of a write.
 */
const readOf = (method: string, url: URL): AnonymousOperation | undefined => {
  const service = url.searchParams.get('service')
  if (method === 'POST') return url.pathname.endsWith('/git-upload-pack') ? 'fetch' : undefined
  if (method !== 'GET' && method !== 'HEAD') return undefined
  if (service === 'git-receive-pack') return undefined
  return url.pathname.endsWith('/info/refs') && service === 'git-upload-pack' ? 'ls-refs' : 'read'
}

/**
 * Headers that describe one connection rather than the request or response it
 * carries, so they stop at this broker in either direction.
 */
const hopByHop = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
] as const

/** The guest's headers a request other than git's does not carry upstream. */
const unforwardedRequestHeaders: ReadonlySet<string> = new Set([
  // Credentials. The one that reaches the provider is the broker's.
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
  ...hopByHop,
  // About the connection to this broker, which is not the one to the provider.
  'expect',
  'host',
  // What a front end in the provider's path may act on in place of the
  // request's own method, path or origin. The grant was decided on the method
  // and path the request has, and the provider is reached from this host.
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-prefix',
  'x-forwarded-proto',
  'x-http-method',
  'x-http-method-override',
  'x-method-override',
  'x-original-url',
  'x-real-ip',
  'x-rewrite-url',
  // How the guest framed its body for this connection. `fetch` frames it again
  // from the bytes it sends, in chunks, so no length the guest stated can
  // disagree with what reaches the provider. An asset's upload is the one
  // exception, and `uploadLength` says how it is kept from disagreeing.
  'content-length',
  // Set here, for the reason `upstreamHeaders` gives.
  'accept-encoding',
])

/**
 * What describes a body besides its length: its type and its encoding. A body
 * goes upstream as it arrived, so these go with it as the guest sent them, and
 * a request that sends no body carries neither.
 */
const bodyHeaders = ['content-encoding', 'content-type'] as const

/**
 * The length a body goes upstream with at a rule with `length = "kept"`: the
 * one its `Content-Length` declares, a whole number with no
 * `Transfer-Encoding` beside it, or `undefined`, and then it goes in chunks
 * as every other body does.
 *
 * A service may take an upload only with its length, and refuse one sent in
 * chunks, so it goes framed as the guest framed it. `fetch` sends a stated
 * length and then every byte of the body, however many there are, so bytes
 * past it would reach the upstream as the start of another request on the
 * broker's connection: `heldTo` keeps the body to the length it is sent with.
 */
const uploadLength = (
  decision: Exclude<Decision, { _tag: 'Deny' }>,
  guest: Headers,
): number | undefined => {
  if (decision._tag !== 'Profile' || decision.length !== 'kept') return undefined
  const length = guest.get('content-length')
  if (length === null || guest.has('transfer-encoding') || !/^[0-9]{1,15}$/.test(length)) {
    return undefined
  }
  return Number(length)
}

/**
 * A body held to `length`: passed on as it arrives, and failed once it runs
 * past `length` or ends short of it, which ends the upstream request and
 * closes its connection rather than completing it with more or less than was
 * stated.
 */
export const heldTo = (
  source: ReadableStream<Uint8Array>,
  length: number,
): ReadableStream<Uint8Array> => {
  const reader = source.getReader()
  let bytes = 0
  return new ReadableStream<Uint8Array>({
    cancel(reason) {
      return reader.cancel(reason)
    },
    async pull(controller) {
      const chunk = await reader.read()
      if (chunk.done && bytes !== length) {
        controller.error(new Error(`the body ended at ${String(bytes)} of ${String(length)} bytes`))
        return
      }
      if (chunk.done) {
        controller.close()
        return
      }
      bytes += chunk.value.byteLength
      if (bytes > length) {
        await reader.cancel()
        controller.error(new Error(`the body ran past its ${String(length)} bytes`))
        return
      }
      controller.enqueue(chunk.value)
    },
  })
}

/** The most of a GraphQL request's body that is read, in bytes. */
export const graphqlBodyLimit = 256 * 1024

/** The fields a GraphQL request is read with, as the GraphQL over HTTP spec names them. */
const graphqlFields: ReadonlySet<string> = new Set(['operationName', 'query', 'variables'])

/**
 * Whether a request sends a body upstream: a profile's by its method, and
 * any other by what it is.
 */
const carriesBody = (decision: Exclude<Decision, { _tag: 'Deny' }>): boolean =>
  decision._tag === 'Profile' ? decision.sendsBody : sendsBody(decision.operation)

/**
 * Whether a decision is git's: its headers are built rather than carried, only
 * what git reads comes back, its 401 is a 502, and its refusals are text.
 */
const isGitDecision = (decision: Exclude<Decision, { _tag: 'Deny' }>): boolean =>
  decision._tag === 'Profile' && decision.git !== undefined

/**
 * The fields a GraphQL request may not name, for a decision whose body is
 * read as one before it is sent, a rule's with GraphQL's reader, or
 * `undefined` for one whose body is not read.
 */
const withheldFrom = (
  decision: Exclude<Decision, { _tag: 'Deny' }>,
): ReadonlySet<string> | undefined =>
  decision._tag === 'Profile' && decision.graphql !== undefined
    ? new Set(decision.graphql.withheld)
    : undefined

/** A GraphQL token: a name, a punctuator, or a value whose content decides nothing, a string or a number. */
type GraphqlToken =
  | { readonly name: string }
  | { readonly punctuator: string }
  | { readonly value: true }

const GRAPHQL_NAME = /[_A-Za-z][_0-9A-Za-z]*/y
const GRAPHQL_NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y

/**
 * A GraphQL document's tokens, read as the GraphQL spec's lexer reads them, or
 * `undefined` for text it would refuse.
 *
 * What matters is agreeing with the server on what is a name and what is
 * inside a string or a comment, so a word in either decides nothing here as it
 * decides nothing there. Where this reads more loosely than the spec, a `\`
 * before a line's end in a string, the server refuses the document whole, and
 * runs none of it.
 */
const graphqlTokens = (document: string): readonly GraphqlToken[] | undefined => {
  const tokens: GraphqlToken[] = []
  let at = 0
  while (at < document.length) {
    const char = document[at] ?? ''
    if (' \t\n\r,\uFEFF'.includes(char)) {
      at += 1
    } else if (char === '#') {
      while (at < document.length && document[at] !== '\n' && document[at] !== '\r') at += 1
    } else if (document.startsWith('"""', at)) {
      // A block string ends at the first `"""` that is not `\"""`; nothing
      // else in it is an escape.
      at += 3
      while (!document.startsWith('"""', at)) {
        if (at >= document.length) return undefined
        at += document.startsWith('\\"""', at) ? 4 : 1
      }
      at += 3
      tokens.push({ value: true })
    } else if (char === '"') {
      at += 1
      for (;;) {
        const inside = document[at]
        if (inside === undefined || inside === '\n' || inside === '\r') return undefined
        if (inside === '"') break
        at += inside === '\\' ? 2 : 1
      }
      at += 1
      tokens.push({ value: true })
    } else if (document.startsWith('...', at)) {
      at += 3
      tokens.push({ punctuator: '...' })
    } else if ('!$&():=@[]{}|'.includes(char)) {
      at += 1
      tokens.push({ punctuator: char })
    } else {
      GRAPHQL_NAME.lastIndex = at
      const name = GRAPHQL_NAME.exec(document)
      if (name !== null) {
        at = GRAPHQL_NAME.lastIndex
        tokens.push({ name: name[0] })
        continue
      }
      GRAPHQL_NUMBER.lastIndex = at
      if (GRAPHQL_NUMBER.exec(document) === null) return undefined
      at = GRAPHQL_NUMBER.lastIndex
      // A number run into a name or a `.` is one the spec refuses.
      if (/[_A-Za-z.]/.test(document[at] ?? '')) return undefined
      tokens.push({ value: true })
    }
  }
  return tokens
}

/** Why a GraphQL document that could not be read is refused. */
const unreadDocument = 'the GraphQL document could not be read as one'

/**
 * Why a GraphQL document is not sent, or `undefined` if it is: one whose every
 * operation is a query, and that names no field in `withheld`.
 *
 * A document is a run of definitions, each an operation or a fragment. An
 * operation begins with `query`, `mutation` or `subscription`, or is a bare
 * selection set, `{ … }`, which is a query; a fragment begins with `fragment`.
 * After that keyword, a definition's head, its name, variables and directives,
 * runs to its selection set, whose braces end the definition when they
 * balance. Braces in a head's parentheses are a default value's, and braces in
 * a selection set's arguments are balanced in any document a server accepts,
 * so counting them finds where each definition ends wherever the server would.
 * Anything else that begins a definition is refused.
 *
 * A fragment on the mutation type can be defined, but spread into a query the
 * server refuses it, so a fragment decides nothing either way.
 */
export const graphqlRefusal = (
  document: string,
  withheld: ReadonlySet<string>,
): string | undefined => {
  const tokens = graphqlTokens(document)
  if (tokens === undefined) return unreadDocument
  let place: 'between' | 'head' | 'selection' = 'between'
  let depth = 0
  let queries = 0
  for (const token of tokens) {
    if ('name' in token && withheld.has(token.name)) {
      return `the query names ${token.name}, which holds a credential, so it is not sent`
    }
    if (place === 'between') {
      if ('punctuator' in token && token.punctuator === '{') {
        place = 'selection'
        depth = 1
        queries += 1
      } else if ('name' in token && (token.name === 'query' || token.name === 'fragment')) {
        place = 'head'
        depth = 0
        if (token.name === 'query') queries += 1
      } else if ('name' in token && token.name === 'mutation') {
        return 'a mutation writes, and this VM may only read through GraphQL; write through the REST API instead'
      } else if ('name' in token && token.name === 'subscription') {
        return 'a subscription is not a query, and this VM may only query through GraphQL'
      } else {
        return 'a GraphQL request holds operations and fragments, and this one holds something else'
      }
      continue
    }
    if (!('punctuator' in token)) continue
    if (place === 'head') {
      if (token.punctuator === '(') depth += 1
      if (token.punctuator === ')') depth -= 1
      if (depth < 0 || (depth === 0 && token.punctuator === '}')) return unreadDocument
      if (depth === 0 && token.punctuator === '{') {
        place = 'selection'
        depth = 1
      }
    } else {
      if (token.punctuator === '{') depth += 1
      if (token.punctuator === '}') depth -= 1
      if (depth === 0) place = 'between'
    }
  }
  if (place !== 'between') return unreadDocument
  if (queries === 0) return 'the GraphQL document holds no query'
  return undefined
}

/**
 * A GraphQL request read from its body, and the body to send for it: the
 * object it was read as, written again as JSON, or why it is not sent.
 *
 * Read as the GraphQL over HTTP spec gives it: one JSON object, with `query`,
 * the document in full, and `variables` and `operationName` beside it if at
 * all. Anything else is refused rather than passed on: an array is a batch of
 * requests, and `extensions` can carry a persisted query, which runs a document
 * the server stored by its hash in place of the one sent.
 *
 * Written again rather than sent as it came, so the server reads the object
 * this read and nothing a second JSON parser could read differently: a key
 * given twice, an encoding. A number in its variables too large for a double
 * to hold exactly is sent rounded, as `JSON.parse` read it.
 */
export const graphqlQuery = (
  text: string,
  withheld: ReadonlySet<string>,
): { readonly body: string } | { readonly reason: string } => {
  let request: unknown
  try {
    request = JSON.parse(text)
  } catch {
    return { reason: 'a GraphQL request is sent as JSON, and this one is not' }
  }
  if (!isObject(request) || Array.isArray(request)) {
    return { reason: 'a GraphQL request is one JSON object, and a batch is not sent' }
  }
  if (Object.keys(request).some(key => !graphqlFields.has(key))) {
    return {
      reason:
        'a GraphQL request is sent with query, variables and operationName alone, and this one sets more',
    }
  }
  const { operationName, query, variables } = request
  if (typeof query !== 'string') {
    return { reason: 'a GraphQL request is sent with its query in full, and this one has none' }
  }
  if (
    variables !== undefined &&
    variables !== null &&
    (!isObject(variables) || Array.isArray(variables))
  ) {
    return { reason: 'a GraphQL request’s variables are an object' }
  }
  if (operationName !== undefined && operationName !== null && typeof operationName !== 'string') {
    return { reason: 'a GraphQL request’s operationName is a string' }
  }
  const refused = graphqlRefusal(query, withheld)
  if (refused !== undefined) return { reason: refused }
  return { body: JSON.stringify({ operationName, query, variables }) }
}

/**
 * A body read whole, if it is no longer than `limit` bytes, and `undefined`
 * as soon as it runs past it, which stops reading it.
 *
 * Gathered into one buffer as it arrives, sized at the start to the length
 * `headers` state where they state one within `limit`, so that a body is
 * held once rather than as its chunks and then as their copy. A stated length
 * is a guess at the size and nothing more: the body is read to its end
 * however long it turns out to be, up to `limit`.
 */
const readWhole = async (
  source: ReadableStream<Uint8Array> | null,
  limit: number,
  headers?: Headers,
): Promise<Uint8Array<ArrayBuffer> | undefined> => {
  if (source === null) return new Uint8Array()
  const stated = headers?.get('content-length')
  let whole = new Uint8Array(
    stated !== undefined && stated !== null && /^[0-9]{1,15}$/.test(stated)
      ? Math.min(Number(stated), limit)
      : 64 * 1024,
  )
  const reader = source.getReader()
  let bytes = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    if (bytes + chunk.value.byteLength > limit) {
      await reader.cancel()
      return undefined
    }
    if (bytes + chunk.value.byteLength > whole.byteLength) {
      const grown = new Uint8Array(
        Math.min(limit, Math.max(bytes + chunk.value.byteLength, whole.byteLength * 2)),
      )
      grown.set(whole.subarray(0, bytes))
      whole = grown
    }
    whole.set(chunk.value, bytes)
    bytes += chunk.value.byteLength
  }
  return whole.subarray(0, bytes)
}

/**
 * `bytes` as a stream of pieces of it, so that sending a body held whole
 * makes no second copy of it.
 */
const piecesOf = (bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> => {
  let at = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.byteLength) {
        controller.close()
        return
      }
      controller.enqueue(bytes.subarray(at, at + 64 * 1024))
      at += 64 * 1024
    },
  })
}

/**
 * The most of a model call's body that is read, in bytes, at a model server
 * whose grant lists its models, and the most of its listing. The body is held
 * whole, so this is what one call can make the broker hold: enough for a
 * model's longest context with images in it, and small beside the memory a
 * broker is given.
 */
export const modelBodyLimit = 8 * 1024 * 1024

/**
 * A body as UTF-8 text, or `undefined` for one that is not: malformed, or
 * opening with a byte-order mark, which a decoder would otherwise drop
 * without a word and a second reader might not.
 */
const strictText = (bytes: Uint8Array): string | undefined => {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return undefined
  }
  return text.startsWith('\uFEFF') ? undefined : text
}

/**
 * Why a model call's headers keep it from being read, or `undefined` if
 * they do not.
 *
 * A server may read a call's `model` from a body by what its type says it
 * is: one sent as a form rather than as JSON is read as fields, from the query
 * as well, so a JSON text naming one model can carry another as a form field
 * inside a string. So a call is `application/json`, written as a server
 * matching that text exactly reads it, and with no parameter but a charset of
 * UTF-8, which says what the body is held to anyway. A body is sent as it
 * came, and a server reads an encoded one as it came too, so a call with any
 * `Content-Encoding` would be read here as one thing and there as another.
 *
 * An MCP message is held to the same, as `what`, for the same reasons: it is
 * read as JSON and sent as it came.
 */
export const modelCallHeaders = (
  guest: Headers,
  what = 'a call to a model server whose models are listed',
): string | undefined => {
  if (guest.has('content-encoding')) return `${what} is sent with no Content-Encoding`
  const [type, ...parameters] = (guest.get('content-type') ?? '').split(';')
  if (
    type?.trim() !== 'application/json' ||
    parameters.length > 1 ||
    !parameters.every(parameter => /^charset=(?:utf-8|"utf-8")$/i.test(parameter.trim()))
  ) {
    return `${what} is sent as application/json`
  }
  return undefined
}

/**
 * A name a request gave, a model or a tool, as a refusal and the log give
 * it: whole, but for one so long that only its start says anything.
 */
const shown = (name: string): string => (name.length > 200 ? `${name.slice(0, 200)}…` : name)

/**
 * The model a call names, if it is one of `models`, or why the call is
 * refused.
 *
 * The body is sent as it came, so the call this read and the call the server
 * reads are one call only because nothing here admits a text two parsers
 * could read differently (`scanCall`). What is left is one JSON object, read
 * the same by any parser, whose `model` is a string. It is compared with
 * `models` exactly: what a name resolves to, an alias among it, is the
 * server's.
 */
export const modelCall = (
  raw: Uint8Array,
  models: readonly string[],
):
  | { readonly model: string }
  | { readonly model?: string; readonly reason: string; readonly status: 400 | 403 } => {
  const call = scanCall(raw)
  if (call === 'invalid') {
    return { reason: 'a model call is sent as JSON in UTF-8, and this one is not', status: 400 }
  }
  if (call === 'not-object') {
    return { reason: 'a model call is one JSON object, and this one is not', status: 400 }
  }
  if (call === 'repeated') {
    return {
      reason:
        'a model call names a key twice in one object, which two parsers can read differently',
      status: 400,
    }
  }
  const { model } = call
  if (typeof model !== 'string') {
    return {
      reason: 'a model call names its model, as a string, and this one does not',
      status: 400,
    }
  }
  if (!models.includes(model)) {
    return {
      model: shown(model),
      reason: `this VM's policy does not list ${JSON.stringify(shown(model))} among the server's models, which are ${models.join(', ')}`,
      status: 403,
    }
  }
  return { model }
}

/**
 * The most of an MCP message's body that is read, in bytes: more than a
 * GraphQL request's, since a tool's arguments can carry a file.
 */
export const mcpBodyLimit = 4 * 1024 * 1024

/**
 * The requests at an MCP endpoint that name nothing a rule lists, and pass
 * whatever its lists hold: those that set up a connection, list or describe
 * what the server has, or carry on a call already allowed, a task's.
 * Methods of every revision since 2025-03-26 are here, since a server
 * answers the ones of its own.
 */
const mcpPassed: ReadonlySet<string> = new Set([
  'completion/complete',
  'initialize',
  'logging/setLevel',
  'ping',
  'prompts/list',
  'resources/list',
  'resources/subscribe',
  'resources/templates/list',
  'resources/unsubscribe',
  'server/discover',
  'subscriptions/listen',
  'tasks/cancel',
  'tasks/get',
  'tasks/list',
  'tasks/result',
  'tasks/update',
  'tools/list',
])

/**
 * The requests whose `params` name something a rule lists: the list each is
 * held to, the field of `params` holding the name, and what the name is of.
 */
const mcpNamed: ReadonlyMap<
  string,
  { readonly field: string; readonly list: keyof McpNames; readonly what: string }
> = new Map([
  ['prompts/get', { field: 'name', list: 'prompts', what: 'prompt' }],
  ['resources/read', { field: 'uri', list: 'resources', what: 'resource' }],
  ['tools/call', { field: 'name', list: 'tools', what: 'tool' }],
])

/**
 * What the reader made of an MCP message: one that isn't a single message
 * it can read, refused over HTTP; a request it refuses, answered as the
 * server answers one it won't run, with a JSON-RPC error carrying the
 * request's `id` and `code`; or one it allows, with the rule that does, and
 * the method and name the headers say.
 */
export type McpVerdict =
  | { readonly reason: string; readonly status: 400 }
  | {
      readonly code: -32601 | -32602
      readonly id: number | string
      readonly method: string
      readonly name?: string
      readonly reason: string
    }
  | { readonly choice: McpChoice; readonly method?: string; readonly name?: string }

/**
 * Whether one MCP message may be sent, by `choices`, the MCP rules its
 * request matched.
 *
 * The body is sent as it came, as a model call's is, so nothing here admits
 * a text two parsers could read differently (`scanCall`), and the one object
 * left is read with `JSON.parse`. A batch is refused: no revision since
 * 2025-06-18 sends one.
 *
 * A JSON-RPC response or notification is passed: a response answers a
 * request the server sent, and a notification, a method under
 * `notifications/` with no `id`, runs nothing. A request is passed if its
 * method is one `mcpPassed` holds, or if it is one `mcpNamed` holds and its
 * name is one a choice's list holds, compared exactly; the first such choice
 * is the one that allows it. Any other method is refused.
 */
export const mcpMessage = (raw: Uint8Array, choices: readonly McpChoice[]): McpVerdict => {
  const [first] = choices
  if (first === undefined) return { reason: 'no MCP rule allows a message here', status: 400 }
  const scanned = scanCall(raw)
  if (scanned === 'invalid') {
    return { reason: 'an MCP message is sent as JSON in UTF-8, and this one is not', status: 400 }
  }
  if (scanned === 'not-object') {
    return {
      reason: 'an MCP message is one JSON-RPC object, and a batch is not sent',
      status: 400,
    }
  }
  if (scanned === 'repeated') {
    return {
      reason:
        'an MCP message names a key twice in one object, which two parsers can read differently',
      status: 400,
    }
  }
  const parsed: unknown = JSON.parse(utf8.decode(raw))
  // An object, which `scanCall` has seen to.
  const message = isObject(parsed) ? parsed : {}
  const has = (key: string): boolean => Object.hasOwn(message, key)
  const { id, method, params } = message
  if (message['jsonrpc'] !== '2.0') {
    return { reason: 'an MCP message is JSON-RPC 2.0, and says so in jsonrpc', status: 400 }
  }
  if (!has('method')) {
    return has('id') && has('result') !== has('error')
      ? { choice: first }
      : {
          reason:
            'an MCP message is a request, a notification, or a response with one result or error',
          status: 400,
        }
  }
  if (typeof method !== 'string' || has('result') || has('error')) {
    return {
      reason: 'an MCP request or notification names its method as a string, and has no result',
      status: 400,
    }
  }
  if (!has('id')) {
    return method.startsWith('notifications/')
      ? { choice: first, method }
      : {
          reason: `an MCP notification's method is under notifications/, and ${JSON.stringify(shown(method))} is not`,
          status: 400,
        }
  }
  if (typeof id !== 'string' && typeof id !== 'number') {
    return { reason: "an MCP request's id is a string or a number", status: 400 }
  }
  if (mcpPassed.has(method)) return { choice: first, method }
  const named = mcpNamed.get(method)
  if (named === undefined) {
    return {
      code: -32601,
      id,
      method,
      reason: `this VM's policy does not allow the MCP method ${JSON.stringify(shown(method))}`,
    }
  }
  const name = isObject(params) && !Array.isArray(params) ? params[named.field] : undefined
  if (typeof name !== 'string') {
    return {
      code: -32602,
      id,
      method,
      reason: `${method} names its ${named.what} in params.${named.field}, as a string, and this one does not`,
    }
  }
  const choice = choices.find(({ names }) => names[named.list].includes(name))
  if (choice === undefined) {
    return {
      code: -32602,
      id,
      method,
      name: shown(name),
      reason: `this VM's policy does not allow the ${named.what} ${JSON.stringify(shown(name))}`,
    }
  }
  return { choice, method, name }
}

/**
 * A value as an `Mcp-Name` header carries it: as it is if it is visible
 * ASCII and spaces, starting and ending with neither, and not in the form
 * of the encoding below; otherwise `=?base64?…?=` around its UTF-8 in
 * Base64, as the Streamable HTTP transport writes it.
 */
export const mcpHeaderValue = (value: string): string =>
  /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value) && !/^=\?base64\?.*\?=$/.test(value)
    ? value
    : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`

/**
 * `headers` with `Mcp-Method` and `Mcp-Name` set from what an MCP message
 * `said`, the method and name the reader read from its body, and dropped
 * where it said none; or as they were, for a request that isn't one. So a
 * server or anything before it that goes by the headers goes by what was
 * allowed.
 */
export const saying = (
  headers: Headers,
  said: { readonly method?: string; readonly name?: string } | undefined,
): Headers => {
  if (said === undefined) return headers
  if (said.method === undefined) headers.delete('mcp-method')
  else headers.set('Mcp-Method', said.method)
  if (said.name === undefined) headers.delete('mcp-name')
  else headers.set('Mcp-Name', mcpHeaderValue(said.name))
  return headers
}

/** One UTF-8 decoder, for a string already known to be well formed. */
const utf8 = new TextDecoder()

/** Whether a byte is whitespace between JSON's tokens. */
const isJsonSpace = (byte: number | undefined): boolean =>
  byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d

/** The bytes a backslash may escape in a JSON string, besides `u`: `"\\/bfnrt`. */
const jsonEscapes: ReadonlySet<number> = new Set([0x22, 0x5c, 0x2f, 0x62, 0x66, 0x6e, 0x72, 0x74])

/** The four hex digits at `at` as a number, or -1 if they are not four hex digits. */
const hexAt = (text: Uint8Array, at: number): number => {
  const digits = text.subarray(at, at + 4)
  return digits.length === 4 && /^[0-9a-fA-F]{4}$/.test(utf8.decode(digits))
    ? Number.parseInt(utf8.decode(digits), 16)
    : -1
}

/**
 * Where the JSON string opening at `start` ends, past its closing quote, or
 * -1 if it is not one. An escape naming half a surrogate pair is not one
 * either: parsers differ in what they read it as.
 */
const stringEnd = (text: Uint8Array, start: number): number => {
  let at = start + 1
  while (at < text.length) {
    const byte = text[at] ?? 0
    if (byte === 0x22) return at + 1
    if (byte < 0x20) return -1
    if (byte !== 0x5c) {
      at++
      continue
    }
    const escaped = text[at + 1]
    if (escaped !== 0x75) {
      if (escaped === undefined || !jsonEscapes.has(escaped)) return -1
      at += 2
      continue
    }
    const unit = hexAt(text, at + 2)
    if (unit < 0 || (unit >= 0xdc00 && unit <= 0xdfff)) return -1
    if (unit < 0xd800 || unit > 0xdbff) {
      at += 6
      continue
    }
    const low = text[at + 6] === 0x5c && text[at + 7] === 0x75 ? hexAt(text, at + 8) : -1
    if (low < 0xdc00 || low > 0xdfff) return -1
    at += 12
  }
  return -1
}

/** Where the JSON number starting at `start` ends, or -1 if it is not one. */
const numberEnd = (text: Uint8Array, start: number): number => {
  const isDigit = (at: number): boolean => (text[at] ?? 0) >= 0x30 && (text[at] ?? 0) <= 0x39
  const digits = (at: number): number => {
    let end = at
    while (isDigit(end)) end++
    return end
  }
  let at = text[start] === 0x2d ? start + 1 : start
  if (text[at] === 0x30) at++
  else if (isDigit(at)) at = digits(at)
  else return -1
  if (text[at] === 0x2e) {
    if (!isDigit(at + 1)) return -1
    at = digits(at + 1)
  }
  if (text[at] === 0x65 || text[at] === 0x45) {
    at++
    if (text[at] === 0x2b || text[at] === 0x2d) at++
    if (!isDigit(at)) return -1
    at = digits(at)
  }
  return at
}

/** `true`, `false` and `null`, by their first byte. */
const jsonLiterals: ReadonlyMap<number, Uint8Array> = new Map(
  ['true', 'false', 'null'].map(word => [word.charCodeAt(0), new TextEncoder().encode(word)]),
)

/**
 * A model call's body read as JSON, and its top-level `model` if it names
 * one; or what keeps it from being read as one call by every parser.
 *
 * `invalid` is a body that is not UTF-8, opens with a byte-order mark, or is
 * not JSON as RFC 8259 writes it; `not-object` one whose value is not an
 * object; `repeated` one with an object anywhere in it that names a key
 * twice, keys compared as decoded, so that `"\u006dodel"` repeats
 * `"model"`, since one parser reads such an object by its first value and
 * another by its last.
 *
 * Read from the bytes in one pass, with nothing decoded but the keys and the
 * model, since a call is held whole and most of it is a few long strings, a
 * file's text or an image's data, which a copy would double.
 */
export const scanCall = (
  text: Uint8Array,
): 'invalid' | 'not-object' | 'repeated' | { readonly model: unknown } => {
  if (!isUtf8(text) || (text[0] === 0xef && text[1] === 0xbb && text[2] === 0xbf)) {
    return 'invalid'
  }
  const skip = (from: number): number => {
    let at = from
    while (isJsonSpace(text[at])) at++
    return at
  }
  if (text[skip(0)] !== 0x7b) return 'not-object'

  // One entry per open bracket: the keys seen so far for an object, `null`
  // for an array.
  const open: Array<Set<string> | null> = []
  let next: 'close-or-comma' | 'colon' | 'key' | 'key-or-close' | 'value' | 'value-or-close' =
    'value'
  let modelNext = false
  let model: unknown
  let at = skip(0)
  for (;;) {
    at = skip(at)
    const byte = text[at]
    if (byte === undefined) return 'invalid'
    const top = open.at(-1)
    if (next === 'colon') {
      if (byte !== 0x3a) return 'invalid'
      next = 'value'
      at++
      continue
    }
    if (next === 'close-or-comma') {
      if (byte === 0x2c) next = top instanceof Set ? 'key' : 'value'
      else if ((byte === 0x7d && top instanceof Set) || (byte === 0x5d && top === null)) {
        open.pop()
        if (open.length === 0) return skip(at + 1) === text.length ? { model } : 'invalid'
      } else return 'invalid'
      at++
      continue
    }
    if (next === 'key' || next === 'key-or-close') {
      if (byte === 0x7d && next === 'key-or-close') {
        open.pop()
        if (open.length === 0) return skip(at + 1) === text.length ? { model } : 'invalid'
        next = 'close-or-comma'
        at++
        continue
      }
      const end = byte === 0x22 ? stringEnd(text, at) : -1
      if (end < 0 || !(top instanceof Set)) return 'invalid'
      const key = String(JSON.parse(utf8.decode(text.subarray(at, end))))
      if (top.has(key)) return 'repeated'
      top.add(key)
      modelNext = open.length === 1 && key === 'model'
      next = 'colon'
      at = end
      continue
    }
    // A value, or the close of an array that has none.
    const isModel = modelNext
    modelNext = false
    if (isModel) model = byte === 0x22 ? undefined : null
    if (byte === 0x7b) {
      open.push(new Set())
      next = 'key-or-close'
      at++
      continue
    }
    if (byte === 0x5b) {
      open.push(null)
      next = 'value-or-close'
      at++
      continue
    }
    if (byte === 0x5d && next === 'value-or-close') {
      open.pop()
      next = 'close-or-comma'
      at++
      continue
    }
    let end: number
    if (byte === 0x22) {
      end = stringEnd(text, at)
      if (end >= 0 && isModel) model = String(JSON.parse(utf8.decode(text.subarray(at, end))))
    } else if (byte === 0x2d || (byte >= 0x30 && byte <= 0x39)) {
      end = numberEnd(text, at)
    } else {
      const word = jsonLiterals.get(byte)
      end =
        word !== undefined && text.subarray(at, at + word.length).every((b, i) => b === word[i])
          ? at + word.length
          : -1
    }
    if (end < 0) return 'invalid'
    next = 'close-or-comma'
    at = end
  }
}

/**
 * A model server's listing, as the JSON written for the guest, holding only
 * the entries whose `id` is one of `models`, compared exactly; or why it
 * cannot be.
 *
 * Read as the listing every OpenAI-compatible server gives, an object whose
 * `data` is a list of objects each with an `id`. One of another shape is
 * not passed on, since what it names could not be filtered.
 */
export const listedModels = (
  text: string,
  models: readonly string[],
): { readonly body: string } | { readonly reason: string } => {
  let listing: unknown
  try {
    listing = JSON.parse(text)
  } catch {
    listing = undefined
  }
  const data = isObject(listing) && !Array.isArray(listing) ? listing['data'] : undefined
  const named = (entry: unknown): entry is { readonly id: string } =>
    isObject(entry) && typeof entry['id'] === 'string'
  if (!isObject(listing) || !Array.isArray(data) || !data.every(named)) {
    return { reason: 'the model server listed its models in a shape the broker does not read' }
  }
  return {
    body: JSON.stringify({ ...listing, data: data.filter(({ id }) => models.includes(id)) }),
  }
}

/** What git calls the body it sends and the one it gets back, on a fetch and a push. */
const packTypes = {
  fetch: {
    request: 'application/x-git-upload-pack-request',
    result: 'application/x-git-upload-pack-result',
  },
  push: {
    request: 'application/x-git-receive-pack-request',
    result: 'application/x-git-receive-pack-result',
  },
} as const

/**
 * The headers sent upstream.
 *
 * `Accept-Encoding: identity` is deliberate. `fetch` decodes a compressed
 * response transparently but leaves `Content-Encoding` on the headers, so
 * forwarding those headers to the client would describe the body as something it
 * is no longer. Asking for no encoding costs almost nothing — a packfile is
 * already compressed and a token stream is read as it arrives — and removes the
 * mismatch instead of tracking it.
 *
 * The headers of a request git's reader allowed are built, and carry of the
 * guest's only what git negotiates with the upstream, each checked first.
 *
 * Any other profile's request carries the guest's headers but those in
 * `unforwardedRequestHeaders`, so a harness reaches its provider as it would
 * from the host: its API version, its betas, its session and cache hints, its
 * own name. None of them can send the request elsewhere or attach a
 * credential, since the URL is built from the grant, the credential is set
 * after the guest's are dropped, replacing a header of the same name, and so
 * are dropped the headers a front end could take another method, path or
 * origin from. A model server's request is built the same way, and so is an
 * anonymous read, whose credentials are dropped and none set. A body at a
 * rule that keeps its length carries the length `uploadLength` gives it, if
 * any, and a GraphQL request the type of the body the broker wrote for it.
 *
 * `token` is the value of the credential the decision names, and `undefined`
 * only for a model server that takes none and an anonymous read: `handle`
 * sends nothing for a credential it does not hold.
 */
export const upstreamHeaders = (
  decision: Exclude<Decision, { _tag: 'Deny' }>,
  token: string | undefined,
  guest: Headers,
): Headers => {
  // The credential's header, set rather than appended: a header of the same
  // name the guest sent is replaced by the one holding the key.
  const withKey = (headers: Headers): Headers => {
    if (token === undefined) return headers
    if (decision._tag !== 'Profile') {
      headers.set('Authorization', `Bearer ${token}`)
      return headers
    }
    const { send } = decision
    if (send === 'bearer') headers.set('Authorization', `Bearer ${token}`)
    else if ('header' in send) headers.set(send.header, token)
    else headers.set('Authorization', `Basic ${btoa(`${send.basic}:${token}`)}`)
    return headers
  }

  const git = decision._tag === 'Profile' ? decision.git : undefined
  if (git === undefined) {
    // A header the guest's `Connection` names is hop-by-hop too.
    const named = new Set(
      (guest.get('connection') ?? '').split(',').map(name => name.trim().toLowerCase()),
    )
    const headers = new Headers()
    for (const [name, value] of guest) {
      if (!unforwardedRequestHeaders.has(name) && !named.has(name)) headers.append(name, value)
    }
    if (!carriesBody(decision)) for (const name of bodyHeaders) headers.delete(name)
    // A GraphQL request's body is the one `graphqlQuery` wrote, so it is
    // described as that rather than as the guest's was.
    if (withheldFrom(decision) !== undefined) {
      headers.delete('content-encoding')
      headers.set('Content-Type', 'application/json')
    }
    const length = uploadLength(decision, guest)
    if (length !== undefined) headers.set('Content-Length', String(length))
    headers.set('Accept-Encoding', 'identity')
    return withKey(headers)
  }

  const pack = git === 'fetch' || git === 'push' ? packTypes[git] : undefined
  const headers = new Headers({
    'Accept-Encoding': 'identity',
    // git's own name for what it is asking for. Constructed, so a guest cannot
    // use content negotiation to reach a different upstream behaviour.
    Accept: pack === undefined ? '*/*' : pack.result,
    'User-Agent': 'igloo-broker',
  })
  if (pack !== undefined) {
    headers.set('Content-Type', pack.request)
    // git may compress what it sends. The body is passed through unexamined,
    // so the encoding that describes it has to go with it.
    if (guest.get('Content-Encoding') === 'gzip') headers.set('Content-Encoding', 'gzip')
  }
  const protocol = guest.get('Git-Protocol')
  if (protocol !== null && GIT_PROTOCOL.test(protocol)) headers.set('Git-Protocol', protocol)
  return withKey(headers)
}

/**
 * Whether an upstream's answer is one to pass on, or one that is the broker's
 * own failure to report.
 *
 * Two statuses are not the guest's business. A **401** means the broker's
 * credential was refused, which nothing in the guest can fix. Git reads a 401
 * as a request for credentials and prompts for a username inside the guest, for
 * a credential the guest does not have and must not be given; dropping
 * `WWW-Authenticate` does not prevent that, since the status alone is the
 * trigger. So git gets a 502, which it reports and does not retry. A model
 * client retries a 502 as an outage, for minutes, and stops at a 403 with the
 * reason shown, so every other request gets a 403. A **redirect** names a
 * destination this grant did not authorize, and following it would send the
 * credential there, so it is answered with a 502 — but at a host whose
 * redirects are returned, an API's that redirects to a signed URL needing no
 * credential, a log's or an asset's, where it goes back to the guest.
 *
 * `scope` is what the credential was expected to cover, a repository where
 * there is one, because "this token is wrong" and "this token does not reach
 * that" are the two things a 401 can mean and the message cannot tell them
 * apart. A model server's grant may hold no credential, and then a 401 is the
 * server asking for one it was never given.
 *
 * An anonymous read carries no credential, so its redirect goes back to the
 * guest as the upstream gave it, for the guest to follow or not: whatever it
 * reaches, it reaches with nothing the broker holds. Its 401 is the upstream
 * asking for a credential no grant gives, and comes back as a final 403, which
 * git reports rather than prompting for one.
 */
export const relay = (
  attempt: {
    readonly credential: string | undefined
    /** Whether it is git's request, whose 401 is a 502. */
    readonly git: boolean
    readonly host: string
    readonly kind: Exclude<Decision['_tag'], 'Deny'>
    /** Whether the host's redirects go back to the guest. */
    readonly redirects: boolean
    readonly scope: string | undefined
  },
  upstreamStatus: number,
): { reason: string; status: number } | undefined => {
  if (attempt.kind === 'Anonymous') {
    return upstreamStatus === 401
      ? {
          reason: `${attempt.host} wants a credential for this, and no grant of this VM's covers it`,
          status: 403,
        }
      : undefined
  }
  if (upstreamStatus === 401) {
    return {
      reason:
        attempt.credential === undefined
          ? `${attempt.host} wants a credential, and this VM's grant for it holds none`
          : `${attempt.host} refused ${attempt.credential}; the credential the host holds is wrong, expired, or not scoped to ${attempt.scope ?? 'this request'}`,
      status: attempt.git ? 502 : 403,
    }
  }
  // Everything in the 3xx range except 304, which redirects nowhere: it is an
  // answer about a cached response and a client acts on it locally.
  if (upstreamStatus >= 300 && upstreamStatus < 400 && upstreamStatus !== 304) {
    // A signed URL elsewhere, a log or an asset, which needs no credential:
    // the guest follows it, and the broker does not.
    if (attempt.redirects) return undefined
    return {
      reason:
        attempt.credential === undefined
          ? `${attempt.host} redirected, which is not followed`
          : `${attempt.host} redirected, which is not followed with a credential attached`,
      status: 502,
    }
  }
  return undefined
}

/*
 * ---------------------------------------------------------------------------
 * The tunnel.
 *
 * A separate listener from everything above, and separate on purpose. The code
 * above *constructs* each upstream request, so it can say what a guest is
 * allowed to do. A tunnel carries bytes it cannot read — the TLS inside is
 * opaque, there is no CA and nothing is injected — so the only thing it can
 * police is the destination. Two ports rather than one keeps that difference
 * visible from inside the guest: the weaker thing is somewhere else.
 *
 * It is a raw socket server rather than a route in the HTTP server because
 * `Bun.serve` cannot carry a tunnel: it hands the handler a CONNECT request but
 * never delivers the client's subsequent bytes, and it frames whatever the
 * handler returns instead of yielding the socket.
 * ---------------------------------------------------------------------------
 */

/** The only port tunnelled. A proxy for HTTPS is what this is. */
const TUNNEL_PORT = 443

/**
 * Every TCP port a broker holding `grants` connects to, which its launch makes
 * the only ones it can. Each profile's upstream is `https://` on its host, and
 * the tunnel carries `CONNECT` to `TUNNEL_PORT` alone: both 443. A resolver
 * whose answer over UDP comes back truncated asks again over TCP, on 53. A
 * model server is on the port its grant names.
 *
 * The launch allows a port on every address. That a model server's port is
 * reached on loopback alone is `routeModelServer`'s doing.
 *
 * With an upstream proxy, every connection but a model server's goes to the
 * proxy, so its port replaces 443: a connection made to an upstream directly,
 * around the proxy, is refused by the kernel. 53 stays, for the proxy's own
 * name and for a `socks5://` destination, which the broker resolves. A proxy
 * on 443 keeps 443, and then the route is the broker's to hold alone.
 */
export const connectPorts = (
  grants: readonly Grant[],
  proxy?: UpstreamProxy,
): readonly number[] => [
  ...new Set([
    proxy === undefined ? 443 : proxy.port,
    53,
    ...grants.filter(isModelServerGrant).map(grant => grant.port),
  ]),
]

/** One DNS label, and no more than a name is: letters, digits, hyphen. */
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/

/**
 * Whether this is a name, as distinct from an address.
 *
 * The label rule alone accepts `151.101.64.223`, because digits and dots
 * satisfy it — so the final label is additionally required not to be all
 * digits, which is what separates a hostname from an IPv4 literal. An address
 * getting through would not be a hole, since it would still have to appear in
 * an allowlist of names and would still be judged as an address afterwards. It
 * would be a pinned CDN address that stops working silently when the CDN moves.
 */
export const isHostname = (value: string): boolean =>
  HOSTNAME.test(value) && !/^\d+$/.test(value.split('.').at(-1) ?? '')

export type Tunnel =
  | { readonly _tag: 'Open'; readonly host: string; readonly port: number }
  | { readonly _tag: 'Refuse'; readonly reason: string; readonly status: number }

const refuseTunnel = (status: number, reason: string): Tunnel => ({
  _tag: 'Refuse',
  reason,
  status,
})

/**
 * Read a CONNECT request line, and say where it wants to go.
 *
 * **Parsed by its own rule, never by `URL`.** A CONNECT target is in authority
 * form — `host:port`, no scheme — and `new URL` reads that as a scheme: the
 * target `evil.com:443` parses with protocol `evil.com:`, an empty host and the
 * path `443`. Passing a base does not rescue it either, because a target
 * carrying a scheme ignores the base. Anything here that reached for a URL
 * parser would be allowlisting the empty string.
 *
 * `head` is the request line only. Headers are not read at all: there is no
 * header a tunnel needs, and `Proxy-Authorization` in particular is not an
 * input, because the guest is identified by the socket it arrived on.
 */
export const parseConnect = (head: string): Tunnel => {
  const parts = head.split(' ')
  const [method, target, version] = parts
  if (parts.length !== 3 || method === undefined || target === undefined) {
    return refuseTunnel(400, 'not a request line')
  }
  if (method !== 'CONNECT') {
    return refuseTunnel(
      405,
      `${method} is not tunnelled; this proxy carries CONNECT to port ${String(TUNNEL_PORT)} and nothing else`,
    )
  }
  if (version !== 'HTTP/1.1' && version !== 'HTTP/1.0') {
    return refuseTunnel(400, 'not an HTTP request line')
  }

  // Split on the *last* colon so an IPv6 literal fails as an address rather
  // than as a parse, and reject anything carrying more of a URL than an
  // authority: a scheme, a path, a query, or userinfo.
  if (/[/?#@\\]/.test(target))
    return refuseTunnel(400, 'a CONNECT target is host:port and nothing else')
  const colon = target.lastIndexOf(':')
  if (colon <= 0) return refuseTunnel(400, 'a CONNECT target needs a port')
  const host = target.slice(0, colon).toLowerCase()
  // Compared as written: a number read from it would take `+443`, `0443`,
  // `443.0` and `0x1bb` for the port too.
  if (target.slice(colon + 1) !== String(TUNNEL_PORT)) {
    return refuseTunnel(403, `only port ${String(TUNNEL_PORT)} is tunnelled`)
  }
  const port = TUNNEL_PORT
  // One trailing dot is the same name; more than that is not a name.
  const name = host.endsWith('.') ? host.slice(0, -1) : host
  if (!isHostname(name)) {
    return refuseTunnel(403, 'a CONNECT target must be a hostname, not an address or a pattern')
  }
  return { _tag: 'Open', host: name, port }
}

/**
 * Split what a tunnel client has sent into its request line and whatever came
 * after the head, or `undefined` while the head is still arriving.
 *
 * The head runs through the blank line that ends it, and all of it is consumed
 * here, because any of it left over would be forwarded to the destination.
 * What follows it is the client's first bytes for the destination — a TLS hello
 * sent without waiting for the 200 — and stays bytes, since decoding would
 * change them.
 */
export const splitHead = (
  received: Uint8Array,
): { readonly line: string; readonly rest: Uint8Array } | undefined => {
  const end = Buffer.from(received.buffer, received.byteOffset, received.byteLength).indexOf(
    '\r\n\r\n',
  )
  if (end === -1) return undefined
  const head = new TextDecoder().decode(received.subarray(0, end))
  return { line: head.split('\r\n', 1)[0] ?? '', rest: received.subarray(end + 4) }
}

/**
 * The most a ClientHello may take, its handshake header included. A client's
 * is a few kilobytes, a post-quantum key share and a handful of tickets
 * included; past this, it is held for nothing.
 */
export const maxClientHelloBytes = 32 * 1024

/** What a tunnel's first bytes say about the TLS session they begin. */
export type ClientHello =
  /** Not a whole ClientHello yet. */
  | { readonly _tag: 'More' }
  /** The first byte begins no TLS handshake record. */
  | { readonly _tag: 'NotTls' }
  | { readonly _tag: 'Malformed'; readonly reason: string }
  /** The `host_name` of its `server_name` extension, if it has one. */
  | { readonly _tag: 'Hello'; readonly serverName: string | undefined }

/**
 * Read the server name a TLS session asks for from the bytes a client sends
 * first, as a server would read it.
 *
 * The ClientHello is a handshake message carried in records of type 22, and
 * may span several of them, and several TCP segments; it is whole once its
 * handshake length has arrived. Each record is held to TLS's limit of 2^14
 * bytes, and the hello to `maxClientHelloBytes`. Every length is checked
 * against what holds it, and the extensions must fill theirs exactly. A type
 * of extension sent twice is malformed, as TLS has it, and so is a
 * `server_name` naming more than one host: a client sends neither, and a
 * server and this reading could take different ones.
 *
 * Only the first byte decides `NotTls`. What follows a whole hello, the next
 * records of the session, is not read.
 */
export const readClientHello = (bytes: Uint8Array): ClientHello => {
  if (bytes.byteLength === 0) return { _tag: 'More' }
  if (bytes[0] !== 22) return { _tag: 'NotTls' }

  // The handshake message, gathered from as many records as it spans.
  const message: number[] = []
  let wanted: number | undefined
  let at = 0
  while (wanted === undefined || message.length < wanted) {
    if (at + 5 > bytes.byteLength) return { _tag: 'More' }
    if (bytes[at] !== 22) {
      return { _tag: 'Malformed', reason: 'a record that is not a handshake came inside the hello' }
    }
    if (bytes[at + 1] !== 3) return { _tag: 'Malformed', reason: 'the record is not TLS' }
    const length = ((bytes[at + 3] ?? 0) << 8) | (bytes[at + 4] ?? 0)
    if (length === 0 || length > 16384) {
      return { _tag: 'Malformed', reason: 'a handshake record of a length TLS does not allow' }
    }
    if (at + 5 + length > bytes.byteLength) return { _tag: 'More' }
    for (const byte of bytes.subarray(at + 5, at + 5 + length)) message.push(byte)
    at += 5 + length
    if (wanted === undefined && message.length >= 4) {
      if (message[0] !== 1)
        return { _tag: 'Malformed', reason: 'the first handshake is not a ClientHello' }
      wanted = 4 + (((message[1] ?? 0) << 16) | ((message[2] ?? 0) << 8) | (message[3] ?? 0))
      if (wanted > maxClientHelloBytes) {
        return { _tag: 'Malformed', reason: 'the ClientHello is larger than any client sends' }
      }
    }
  }

  // The hello's body, each field skipped by its own length, none past the end.
  const end = wanted
  const u8 = (i: number): number => message[i] ?? 0
  const u16 = (i: number): number => (u8(i) << 8) | u8(i + 1)
  const truncated: ClientHello = { _tag: 'Malformed', reason: 'the ClientHello is truncated' }
  let p = 4 + 2 + 32
  if (p + 1 > end) return truncated
  p += 1 + u8(p)
  if (p + 2 > end) return truncated
  p += 2 + u16(p)
  if (p + 1 > end) return truncated
  p += 1 + u8(p)
  if (p === end) return { _tag: 'Hello', serverName: undefined }
  if (p + 2 > end) return truncated
  const extensionsEnd = p + 2 + u16(p)
  if (extensionsEnd !== end) {
    return { _tag: 'Malformed', reason: 'the extensions do not fill the ClientHello' }
  }
  p += 2

  const seen = new Set<number>()
  let serverName: string | undefined
  while (p < extensionsEnd) {
    if (p + 4 > extensionsEnd) return truncated
    const type = u16(p)
    const dataEnd = p + 4 + u16(p + 2)
    if (dataEnd > extensionsEnd) return truncated
    if (seen.has(type)) return { _tag: 'Malformed', reason: 'an extension is sent twice' }
    seen.add(type)
    if (type === 0) {
      // server_name: a list of (type, name), of which host_name is type 0.
      let q = p + 4
      if (q + 2 > dataEnd || q + 2 + u16(q) !== dataEnd) return truncated
      q += 2
      while (q < dataEnd) {
        if (q + 3 > dataEnd) return truncated
        const nameEnd = q + 3 + u16(q + 1)
        if (nameEnd > dataEnd) return truncated
        if (u8(q) === 0) {
          if (serverName !== undefined) {
            return { _tag: 'Malformed', reason: 'the server_name extension names two hosts' }
          }
          serverName = Buffer.from(message.slice(q + 3, nameEnd)).toString('latin1')
        }
        q = nameEnd
      }
    }
    p = dataEnd
  }
  return { _tag: 'Hello', serverName }
}

/**
 * Whether the server name a hello asks for is the host a `CONNECT` named: the
 * same name, whatever its case, a trailing dot aside.
 */
export const sameServerName = (serverName: string, host: string): boolean =>
  serverName.replace(/\.$/, '').toLowerCase() === host.replace(/\.$/, '').toLowerCase()

/**
 * Where the tunnel may go: exactly these names, or `'any'` public name.
 *
 * `'any'` widens the names and nothing else. Every address a name resolves to
 * is still judged as an address — not inside this host's networks, not one of
 * this host's own — so a guest that may name anything still reaches only the
 * public internet.
 */
export type TunnelScope = readonly string[] | 'any'

/** Whether a scope reaches anything at all. */
export const tunnels = (scope: TunnelScope): boolean => scope === 'any' || scope.length > 0

/**
 * Whether a broker holding `grants` runs the tunnel: when there is somewhere to
 * tunnel to, or a name the broker answers, which a client reaches through the
 * tunnel too.
 */
export const runsTunnel = (grants: readonly Grant[], scope: TunnelScope): boolean =>
  tunnels(scope) || tlsNames(grants).length > 0

/**
 * Whether the allowlist covers this destination.
 *
 * Exact names, no wildcards and no suffix matching. A suffix rule is how
 * `pypi.org.attacker.example` gets reached, and the cost of exactness is that a
 * registry's download host has to be listed beside its index host — which is
 * the honest form of the question anyway, since those are different operators
 * as often as not.
 */
export const allowTunnel = (hosts: TunnelScope, target: Tunnel): Tunnel => {
  if (target._tag === 'Refuse') return target
  if (hosts === 'any') return target
  if (hosts.length === 0) {
    return refuseTunnel(403, 'this VM has no tunnel destinations, so nothing is reachable this way')
  }
  const allowed = hosts.some(host => host.toLowerCase() === target.host)
  return allowed
    ? target
    : refuseTunnel(403, `${target.host} is not a destination this VM may reach`)
}

/**
 * Whether an address is one the guest may be connected to.
 *
 * The allowlist is of names, and a name resolves to whatever its operator says
 * — including, if someone is attacking, an address inside this host's own
 * networks. So the resolved address is checked too, and the connection is made
 * to the address that was checked rather than to the name again, which is what
 * closes the gap between the two lookups.
 *
 * **What this does not cover**: a name on the allowlist that resolves to a
 * routable address which is nonetheless private to a VPN this host is on. Such
 * an address is public by every test available here, and the name was listed
 * deliberately, so it is reachable. Rejecting RFC1918 is not a VPN boundary.
 *
 * An IPv6 address is read to its 128 bits rather than matched as text, because
 * one address has many spellings. Four prefixes carry an IPv4 address in their
 * last 32 bits — `::/96`, `::ffff:0:0/96`, `::ffff:0:0:0/96` and the NAT64
 * prefix `64:ff9b::/96` — and a connection to an address in one of them reaches
 * that IPv4 address, directly or through a translator, so it is judged as that
 * address. Of the rest only global unicast, `2000::/3`, is public;
 * everything else is loopback, link-local, unique local, multicast, the
 * local-use NAT64 prefix or not yet allocated. Within global unicast, 6to4 and
 * Teredo carry an IPv4 address too, where no rule here can find it.
 */
export const isReachableAddress = (address: string): boolean => {
  const v4 = ipv4Octets(address)
  if (v4 !== undefined) return isPublicIpv4(v4)
  if (!address.includes(':')) return false

  const groups = ipv6Groups(address.toLowerCase().split('%')[0] ?? '')
  if (groups === undefined) return false
  const [g0 = 0, g1 = 0, , , g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups
  const zeroFrom = (start: number, end: number): boolean =>
    groups.slice(start, end).every(group => group === 0)
  const carried = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff] as const
  if (zeroFrom(0, 6)) return isPublicIpv4(carried) // `::` and `::1` among them
  if (zeroFrom(0, 5) && g5 === 0xffff) return isPublicIpv4(carried)
  if (zeroFrom(0, 4) && g4 === 0xffff && g5 === 0) return isPublicIpv4(carried)
  if (g0 === 0x64 && g1 === 0xff9b && zeroFrom(2, 6)) return isPublicIpv4(carried)
  if ((g0 & 0xe000) !== 0x2000) return false
  if (g0 === 0x2001 && g1 === 0) return false // Teredo
  if (g0 === 0x2002) return false // 6to4
  return true
}

/**
 * A dotted-quad IPv4 address's four octets, or `undefined` for anything else,
 * an octet with a leading zero among it, which some parsers read as octal.
 */
const ipv4Octets = (address: string): readonly [number, number, number, number] | undefined => {
  const quad = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(
    address,
  )
  if (quad === null) return undefined
  const octets = [Number(quad[1]), Number(quad[2]), Number(quad[3]), Number(quad[4])] as const
  return octets.some(octet => octet > 255) ? undefined : octets
}

const isPublicIpv4 = ([a, b]: readonly [number, number, number, number]): boolean => {
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 169 && b === 254) return false // link-local, and the cloud metadata address
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 100 && b >= 64 && b <= 127) return false // carrier-grade NAT
  if (a === 198 && (b === 18 || b === 19)) return false // benchmarking
  if (a >= 224) return false // multicast, reserved, broadcast
  return true
}

/**
 * An IPv6 address's eight 16-bit groups, or `undefined` for anything that is
 * not one. A `::` stands for at least one group of zeros, and the last 32 bits
 * may be written as a dotted quad.
 */
const ipv6Groups = (address: string): readonly number[] | undefined => {
  const halves = address.split('::')
  if (halves.length > 2) return undefined
  const groupsOf = (part: string, last: boolean): number[] | undefined => {
    if (part === '') return []
    const pieces = part.split(':')
    const groups: number[] = []
    for (const [at, piece] of pieces.entries()) {
      const quad = last && at === pieces.length - 1 ? ipv4Octets(piece) : undefined
      if (quad !== undefined) groups.push((quad[0] << 8) | quad[1], (quad[2] << 8) | quad[3])
      else if (/^[0-9a-f]{1,4}$/.test(piece)) groups.push(Number.parseInt(piece, 16))
      else return undefined
    }
    return groups
  }
  const [before = '', after] = halves
  const head = groupsOf(before, after === undefined)
  if (after === undefined) return head?.length === 8 ? head : undefined
  const tail = groupsOf(after, true)
  if (head === undefined || tail === undefined) return undefined
  const elided = 8 - head.length - tail.length
  return elided >= 1 ? [...head, ...Array.from({ length: elided }, () => 0), ...tail] : undefined
}

/**
 * The addresses a tunnel may try, in the order the resolver gave them.
 *
 * All of the acceptable ones rather than the first, because the first is not
 * necessarily reachable: a host holding an IPv6 address but no IPv6 route is
 * given the AAAA answers first and can connect to none of them, which is
 * indistinguishable from a destination that is down unless the rest are tried.
 */
export const reachableAddresses = (
  addresses: ReadonlyArray<{ readonly address: string }>,
): readonly string[] => addresses.map(entry => entry.address).filter(isReachableAddress)

/** Which family an address belongs to, by the only syntax that separates them. */
export const addressFamily = (address: string): 'v4' | 'v6' => (address.includes(':') ? 'v6' : 'v4')

/**
 * The same addresses, with the family that last worked first.
 *
 * Ordering only — every address is still tried. A host that holds IPv6
 * addresses but cannot reach anything over them otherwise pays one dead
 * attempt per AAAA record on every tunnel it opens, and the wait for a dropped
 * SYN is a second each. Stable within a family, so the resolver's own ordering
 * still decides between addresses of one kind.
 */
export const preferAddressFamily = (
  addresses: readonly string[],
  preferred: 'v4' | 'v6' | undefined,
): readonly string[] =>
  preferred === undefined
    ? addresses
    : [
        ...addresses.filter(address => addressFamily(address) === preferred),
        ...addresses.filter(address => addressFamily(address) !== preferred),
      ]

/**
 * Whether an address is one of this host's own.
 *
 * Asked of the kernel at the moment it matters rather than read from a list:
 * a socket can bind only to an address one of the host's interfaces holds, so
 * a bind to port 0 answers exactly this, for a temporary IPv6 address that
 * appeared a second ago as much as for a fixed one. Listing the interfaces
 * would take a netlink socket, which this process is not allowed.
 *
 * A connection to such an address never leaves the machine, and the host's
 * firewall does not see it, so it reaches every service bound to all
 * addresses. The public-range check above cannot catch it: a host's own
 * address is as public as anyone's.
 *
 * Fails closed. Only "not available here" means not this host; any other
 * error counts as this host's. With `ip_nonlocal_bind` set every bind succeeds,
 * so every address reads as local and nothing is tunnelled — loud, rather than
 * a quiet way in.
 */
export const isHostAddress = (address: string): Promise<boolean> =>
  new Promise(resolve => {
    const socket = createSocket(addressFamily(address) === 'v6' ? 'udp6' : 'udp4')
    socket.once('error', (error: NodeJS.ErrnoException) => {
      try {
        socket.close()
      } catch {
        /* never bound, so there is nothing to close */
      }
      resolve(error.code !== 'EADDRNOTAVAIL')
    })
    socket.bind({ address, port: 0 }, () => {
      socket.close()
      resolve(true)
    })
  })

/**
 * The addresses left once this host's own are removed, in the order given.
 *
 * `isHost` is a parameter so the filtering can be asserted without depending
 * on which addresses the machine running the tests holds.
 */
export const excludeHostAddresses = async (
  addresses: readonly string[],
  isHost: (address: string) => Promise<boolean> = isHostAddress,
): Promise<readonly string[]> => {
  const own = await Promise.all(addresses.map(isHost))
  return addresses.filter((_, at) => own[at] !== true)
}

/**
 * Read the destinations this broker may tunnel to.
 *
 * Fails closed and fails loudly, exactly as `parseGrants` does: a proxy that
 * started having dropped a destination it could not read would serve a narrower
 * policy than the one written down — and unlike a grant, the symptom would be a
 * package manager failing rather than anything naming the cause.
 *
 * A list of names, or the string `"any"`: two JSON types, so a host that
 * happened to be called `any` is a list of one and cannot be mistaken for it.
 */
export const parseTunnelHosts = (
  json: string,
): { hosts: string[] | 'any' } | { message: string } => {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return { message: '--tunnel is not JSON' }
  }
  if (raw === 'any') return { hosts: 'any' }
  if (!Array.isArray(raw)) return { message: '--tunnel must be a JSON array, or "any"' }
  const hosts: Array<string> = []
  for (const host of raw as unknown[]) {
    if (typeof host !== 'string' || !isHostname(host.toLowerCase())) {
      return { message: `${JSON.stringify(host)} is not a hostname` }
    }
    hosts.push(host.toLowerCase())
  }
  return { hosts }
}

/**
 * How long the destination has to accept a connection. Guards against a
 * destination that never answers, which a client would otherwise wait on with
 * no answer at all, where this gives it a 504 naming the destination.
 */
const tunnelConnectTimeoutMs = 10_000

/** How long a ClientHello that has begun may take to arrive whole. */
const tunnelHelloTimeoutMs = 10_000

/**
 * Where a tunnel to an allowed name may connect: the addresses to try in turn,
 * and the port, or a refusal saying why there are none.
 */
export type Destinations = (
  host: string,
  port: number,
) => Promise<
  | { readonly addresses: readonly string[]; readonly port: number }
  | Extract<Tunnel, { _tag: 'Refuse' }>
>

/**
 * Every address a name resolves to that is public and not this host's own.
 *
 * Connect to an address that was checked, not to the name again: resolving
 * twice is resolving to two different answers, which is the whole of a
 * rebinding attack.
 */
export const publicDestinations: Destinations = async (host, port) => {
  const { lookup } = await import('node:dns/promises')
  let addresses: Array<{ address: string }>
  try {
    addresses = await lookup(host, { all: true })
  } catch {
    return { _tag: 'Refuse', reason: `${host} does not resolve`, status: 502 }
  }
  const inRange = reachableAddresses(addresses)
  if (inRange.length === 0) {
    return {
      _tag: 'Refuse',
      reason: `${host} resolves only to addresses inside this machine's own networks`,
      status: 403,
    }
  }
  const candidates = await excludeHostAddresses(inRange)
  if (candidates.length === 0) {
    return {
      _tag: 'Refuse',
      reason: `${host} resolves only to this machine's own addresses`,
      status: 403,
    }
  }
  return { addresses: candidates, port }
}

/**
 * Reason phrases for the statuses a refused tunnel sends.
 *
 * A client reads the status, not the phrase, so this is for whoever is reading
 * a capture, to whom a gateway failure labelled `Forbidden` would read as a
 * refusal on policy.
 */
const tunnelReasonPhrase: Record<number, string> = {
  400: 'Bad Request',
  403: 'Forbidden',
  405: 'Method Not Allowed',
  502: 'Bad Gateway',
  504: 'Gateway Timeout',
}

/** The upstream's headers a response other than git's does not carry back. */
const unforwardedResponseHeaders: ReadonlySet<string> = new Set([
  // A cookie or a challenge would be for the broker's origin inside the VM,
  // which holds no credential to answer one with.
  'proxy-authenticate',
  'set-cookie',
  'www-authenticate',
  ...hopByHop,
  // About the connection to the provider, which is not the one to the guest.
  'alt-svc',
  // `fetch` has decoded the body, and it is framed afresh as it streams back.
  'content-encoding',
  'content-length',
])

/**
 * The headers returned to the guest.
 *
 * For `git`'s request, only what git reads, so an upstream cannot set a
 * cookie or an authentication challenge inside the VM. For every other
 * request, the upstream's headers but those in `unforwardedResponseHeaders`:
 * a harness reads its retry delay, its rate limits and the request id it
 * reports from them. A redirect `relay` passes on, a host's that returns
 * them or an anonymous read's, keeps its `Location`.
 */
export const responseHeaders = (git: boolean, upstream: Headers): Headers => {
  if (!git) {
    const headers = new Headers()
    for (const [name, value] of upstream) {
      if (!unforwardedResponseHeaders.has(name)) headers.append(name, value)
    }
    return headers
  }
  const headers = new Headers({ 'Cache-Control': 'no-cache, max-age=0, must-revalidate' })
  const type = upstream.get('Content-Type')
  if (type !== null) headers.set('Content-Type', type)
  return headers
}

/**
 * A `Link` header whose pages a client can follow back to the broker for.
 *
 * GitHub names the next page of a repository's listing by the repository's
 * number, `repositories/<id>/…`, which says which repository it is only after
 * a lookup, and so matches no grant. On an answer for one repository, each such
 * link is put back in the form the request had, `repos/<owner>/<repo>/…`, with
 * the repository as the grant spells it. The rest of each link, its query
 * among it, is left as it is.
 */
export const pagesOf = (link: string, host: string, repo: string): string =>
  link.replaceAll(
    new RegExp(`<https://${host.replaceAll('.', '\\.')}/repositories/\\d+(?=[/?>])`, 'g'),
    `<https://${host}/repos/${repo}`,
  )

/**
 * The headers returned for a decision: `responseHeaders`', and, at a host
 * whose pages are GitHub's, page links kept under the repository asked for.
 */
const returnedHeaders = (
  decision: Exclude<Decision, { _tag: 'Deny' }>,
  upstream: Headers,
): Headers => {
  const headers = responseHeaders(isGitDecision(decision), upstream)
  const link = headers.get('link')
  if (
    decision._tag === 'Profile' &&
    decision.pages === 'github' &&
    decision.repo !== undefined &&
    link !== null
  ) {
    headers.set('link', pagesOf(link, decision.host, decision.repo))
  }
  return headers
}

/**
 * How long the upstream has to answer with headers, by what is being asked of it.
 * Guards against an upstream that accepts a request and never answers it, which
 * would leave the guest's request waiting for as long as the guest does.
 *
 * Bounds the wait, not the transfer: a clone streams for as long as it takes, and
 * a byte budget on a packfile would be a size limit on repositories. The wait
 * includes sending the request's body, since an upstream answers once it has
 * it, so this also ends a body that never does. A git fetch's body is its
 * negotiation, kilobytes or a few megabytes, which takes seconds at most.
 *
 * A model call gets minutes rather than seconds because a **non-streaming**
 * request generates its whole answer before any header arrives, so the budget
 * has to cover generation rather than round-trip. A request that needs longer
 * than this is one that should be streaming, where the first byte arrives
 * immediately. A model server's call may wait on its model loading too.
 *
 * A push's body is its pack, as large as what is pushed, and the upstream
 * answers only once it has all of it and has applied it, so a push needs the
 * minutes a model call does. So does an upload, whose body is the asset, for
 * the same reason.
 *
 * A profile's request is given the long wait whatever it is: one profile may
 * cover a model call, a push, a write that waits on the capacity for what it
 * creates and a read alike, and a wait a rule chose would be one more thing a
 * profile could get wrong. An anonymous read is given the short one: nothing
 * is generating its answer.
 */
const headerTimeoutMs = { long: 600_000, short: 30_000 } as const

/**
 * Pass a body through, counting it, and report when it ends however it ends.
 *
 * The count and the moment it ends are for the audit line, so both have to
 * survive a guest that disconnects mid-clone — which is why this is a wrapper
 * and not a `TransformStream`, whose `flush` a cancelled stream never reaches.
 */
const counted = (
  source: ReadableStream<Uint8Array>,
  done: (bytes: number) => void,
): ReadableStream<Uint8Array> => {
  const reader = source.getReader()
  let bytes = 0
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    done(bytes)
  }
  return new ReadableStream<Uint8Array>({
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    },
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          controller.close()
          finish()
          return
        }
        bytes += chunk.value.byteLength
        controller.enqueue(chunk.value)
      } catch (error) {
        controller.error(error)
        finish()
      }
    },
  })
}

/** What an audit field holds: a named fact, or a list or record of them. */
type Fact = boolean | number | string | readonly Fact[] | { readonly [key: string]: Fact }

/**
 * One line of audit, as JSON.
 *
 * A fixed set of fields, never a header, a query string or a body, but for
 * the one field read from a body to decide it, a model call's `model`.
 * Redaction of arbitrary content is not something this can promise: a
 * guest-supplied header can hold anything, including a credential of its own,
 * so the answer is to record named facts rather than to filter captured text.
 *
 * A field means the same on every line it is on: `credential` and
 * `credentials` name credentials, `host` is the host a request was for,
 * `scope` and `repos` are repositories, `server` is a model server's name,
 * `model` is the model a call to one named, `target` and
 * `destinations` are tunnel destinations, `address` is the address a
 * destination resolved to, `answered` marks a tunnel the broker's TLS listener
 * took rather than a destination, and `names` are the names that listener
 * answers.
 */
const audit = (event: Readonly<Record<string, Fact>>): void => {
  console.log(JSON.stringify({ t: new Date().toISOString(), ...event }))
}

/** Where the plain listener answers with the refusals held, on the guest's `127.0.0.1:3128`. */
export const refusedPath = '/igloo/refused'

/** How many refusals are held: the most recent, the oldest dropped first. */
export const refusalsHeld = 32

/** The longest a refusal's request or reason is held, in code points, before it is cut. */
const refusalTextLimit = 400

/**
 * Text the guest's own command prints at a terminal, so printable ASCII alone:
 * cut to `refusalTextLimit`, with every other code point written as `\u{…}`.
 * What the guest sent can hold anything, an escape sequence among it.
 */
export const guestText = (text: string): string => {
  const points = Array.from(text)
  const escaped = points
    .slice(0, refusalTextLimit)
    .map(point =>
      /^[\x20-\x7e]$/.test(point)
        ? point
        : `\\u{${(point.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}}`,
    )
    .join('')
  return points.length > refusalTextLimit ? `${escaped}...` : escaped
}

/**
 * The broker's most recent refusals, which the guest reads at `refusedPath`.
 *
 * Each is what the guest sent and the reason it was refused, and nothing else,
 * so the guest learns nothing of its policy past what it has run into. A
 * request is its method and its path, with the host it was addressed to on the
 * TLS listener, and without its query, headers or body; a tunnel is its
 * `CONNECT` target. The
 * reason is the one the guest was answered with, but for a tunnel closed for
 * its TLS hello, which is answered with nothing.
 *
 * Read after a token, `<start>.<count>`, only the refusals since it are
 * answered: the start tells this broker from one that ran before it, whose
 * count began again.
 */
export interface Refusals {
  readonly add: (asked: string, reason: string) => void
  readonly since: (after: string | undefined) => {
    readonly latest: string
    readonly lines: readonly string[]
  }
}

export const recentRefusals = (
  limit = refusalsHeld,
  now: () => Date = () => new Date(),
): Refusals => {
  const start = String(now().getTime())
  const held: Array<{ readonly count: number; readonly line: string }> = []
  let count = 0
  return {
    add(asked, reason) {
      count++
      const at = `${now().toISOString().slice(0, 19)}Z`
      held.push({ count, line: `${at}  ${guestText(asked)}  ${guestText(reason)}` })
      if (held.length > limit) held.shift()
    },
    since(after) {
      const [from, seen] = after?.split('.') ?? []
      const past = from === start && seen !== undefined && /^\d+$/.test(seen) ? Number(seen) : 0
      return {
        latest: `${start}.${String(count)}`,
        lines: held.filter(entry => entry.count > past).map(entry => entry.line),
      }
    },
  }
}

/**
 * The refusals held, one to a line, oldest first: all of them, or with
 * `?after=<token>` those since it. The header `igloo-refused-latest` is the
 * token to read after next time.
 */
const refusalsAnswer = (request: Request, refusals: Refusals): Response => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return refusal(405, `${refusedPath} is read with GET`)
  }
  const after = new URL(request.url, 'http://broker.invalid').searchParams.get('after')
  const { latest, lines } = refusals.since(after ?? undefined)
  return new Response(lines.map(line => `${line}\n`).join(''), {
    headers: { 'Content-Type': 'text/plain; charset=us-ascii', 'igloo-refused-latest': latest },
    status: 200,
  })
}

/**
 * What a request asked for, as a refusal records it: its method, and the URL
 * without its query, by the host it was addressed to on the TLS listener and
 * by its path alone on the plain one.
 */
const askedBy = (request: Request, addressed: boolean): string => {
  // Against a base, as `decideAt` parses it, since a request that sent no
  // `Host` is reported as its bare path.
  try {
    const url = new URL(request.url, 'http://broker.invalid')
    return `${request.method} ${addressed ? `https://${url.host}` : ''}${url.pathname}`
  } catch {
    return request.method
  }
}

/** What a tunnel asked for, as a refusal records it: its `CONNECT` target, once one was read. */
const tunnelAsked = (target: string): string =>
  target === '-' ? 'a connection to the tunnel' : `CONNECT ${target}`

/**
 * An answer of the broker's own, `broker: <message>`: as text, which git prints
 * as `remote: broker: …`, or with `json` as `{"message":"broker: <message>"}`,
 * the shape a forge's API writes its own errors in.
 */
const answer = (
  status: number,
  message: string,
  json: boolean,
  headers: Readonly<Record<string, string>>,
): Response =>
  json
    ? new Response(`${JSON.stringify({ message: `broker: ${message}` })}\n`, {
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
        status,
      })
    : new Response(`broker: ${message}\n`, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers },
        status,
      })

/**
 * A refusal of the broker's own, which asking again will not change.
 *
 * `x-should-retry: false` is for the clients that read it; the others decide by
 * status alone, and retry a 5xx for minutes. So a refusal the guest could see
 * end is a 4xx where one is true, and the 5xx left are the broker's own faults.
 */
const refusal = (status: number, message: string, json = false): Response =>
  answer(status, message, json, { 'x-should-retry': 'false' })

/** A failure that may not happen again, which a client is right to retry. */
const transient = (status: number, message: string, json: boolean): Response =>
  answer(status, message, json, {})

/**
 * A request an MCP endpoint's rules refuse, answered as a server answers one
 * it won't run: a JSON-RPC error carrying the request's `id`, which a client
 * shows as the call failing. Sent with a 200, since a client may read a 4xx
 * from an MCP endpoint as a server of an older revision, or as a call to sign
 * in.
 */
const mcpRefusal = (id: number | string, code: number, message: string): Response =>
  new Response(
    `${JSON.stringify({ error: { code, message: `broker: ${message}` }, id, jsonrpc: '2.0' })}\n`,
    { headers: { 'Content-Type': 'application/json' }, status: 200 },
  )

/** How a constructed request is sent: `fetch`, unless a test stands in for the provider. */
type Upstream = (url: string, init: RequestInit) => Promise<Response>

/**
 * Serve one request: decide, by its listener's rule, then construct.
 *
 * The decision is logged before the credential is read, so the audit point never
 * observes the injected value.
 */
const handle = async (
  request: Request,
  grants: readonly Grant[],
  decideFor: (request: Request) => Decision,
  credentials: ReadonlyMap<string, string>,
  id: number,
  send: Upstream,
  noteRefusal: (reason: string) => void,
): Promise<Response> => {
  const decision = decideFor(request)
  if (decision._tag === 'Deny') {
    noteRefusal(decision.reason)
    audit({
      ...decision.asked,
      event: 'deny',
      id,
      reason: decision.reason,
      status: decision.status,
    })
    return refusal(decision.status, decision.reason, decision.json === true)
  }
  // The broker's own answers below are written as its refusals for the same
  // host are.
  const json = jsonNames(grants).includes(decision.host) && !isGitDecision(decision)

  // A GraphQL request is read whole and checked before it is allowed, and the
  // body sent is the one the check wrote.
  const withheld = withheldFrom(decision)
  let written: string | undefined
  if (withheld !== undefined) {
    const whole = await readWhole(request.body, graphqlBodyLimit)
    let text: string | undefined
    try {
      text =
        whole === undefined ? undefined : new TextDecoder('utf-8', { fatal: true }).decode(whole)
    } catch {
      text = undefined
    }
    const query =
      whole === undefined
        ? {
            reason: `a GraphQL request is at most ${String(graphqlBodyLimit)} bytes`,
            status: 413,
          }
        : text === undefined
          ? { reason: 'a GraphQL request is sent as JSON, and this one is not', status: 403 }
          : { ...graphqlQuery(text, withheld), status: 403 }
    if ('reason' in query) {
      audit({ event: 'deny', host: decision.host, id, reason: query.reason, status: query.status })
      noteRefusal(query.reason)
      return refusal(query.status, query.reason, json)
    }
    written = query.body
  }

  // A call to a model server whose grant lists its models is read whole and
  // sent only if it names one of them, as the bytes it arrived as.
  let held: Uint8Array<ArrayBuffer> | undefined
  let model: string | undefined
  if (decision._tag === 'ModelServer' && decision.models !== undefined && carriesBody(decision)) {
    const refused = modelCallHeaders(request.headers)
    const whole =
      refused === undefined
        ? await readWhole(request.body, modelBodyLimit, request.headers)
        : undefined
    const call:
      | ReturnType<typeof modelCall>
      | { readonly model?: string; readonly reason: string; readonly status: number } =
      refused !== undefined
        ? { reason: refused, status: 415 }
        : whole === undefined
          ? {
              reason: `a call to a model server whose models are listed is at most ${String(modelBodyLimit)} bytes`,
              status: 413,
            }
          : modelCall(whole, decision.models)
    if ('reason' in call) {
      audit({
        event: 'deny',
        host: decision.host,
        id,
        ...(call.model === undefined ? {} : { model: call.model }),
        reason: call.reason,
        server: decision.server,
        status: call.status,
      })
      noteRefusal(call.reason)
      return refusal(call.status, call.reason, json)
    }
    held = whole
    model = call.model
  }

  // A message to an MCP endpoint is read whole, and sent as it came only if
  // the rules it matched allow it, from whichever set's rule does, under the
  // method and name it says rather than the ones its headers might.
  let said: Extract<McpVerdict, { readonly choice: McpChoice }> | undefined
  if (decision._tag === 'Profile' && decision.mcp !== undefined) {
    const refused = modelCallHeaders(request.headers, 'an MCP message')
    const whole =
      refused === undefined
        ? await readWhole(request.body, mcpBodyLimit, request.headers)
        : undefined
    const verdict: McpVerdict | { readonly reason: string; readonly status: number } =
      refused !== undefined
        ? { reason: refused, status: 415 }
        : whole === undefined
          ? { reason: `an MCP message is at most ${String(mcpBodyLimit)} bytes`, status: 413 }
          : mcpMessage(whole, decision.mcp)
    if ('status' in verdict) {
      audit({
        event: 'deny',
        host: decision.host,
        id,
        reason: verdict.reason,
        status: verdict.status,
      })
      noteRefusal(verdict.reason)
      return refusal(verdict.status, verdict.reason, json)
    }
    if ('code' in verdict) {
      audit({
        event: 'deny',
        host: decision.host,
        id,
        mcp: verdict.method,
        ...(verdict.name === undefined ? {} : { name: verdict.name }),
        reason: verdict.reason,
        status: 200,
      })
      noteRefusal(verdict.reason)
      return mcpRefusal(verdict.id, verdict.code, verdict.reason)
    }
    held = whole
    said = verdict
  }

  // Which credential pays and what it was expected to cover, both settled by
  // the path: a request under a repository is for that one.
  const scope = decision._tag === 'Profile' ? decision.repo : undefined
  // A model server's grant may hold none, and then the request is sent with
  // none, as the server was configured to take it. An anonymous read is sent
  // with none because no grant covers it.
  const credential = decision._tag === 'Anonymous' ? undefined : decision.credential

  audit({
    ...(credential === undefined ? {} : { credential }),
    event: 'allow',
    host: decision.host,
    id,
    ...(decision._tag === 'Profile'
      ? {
          // What git asked for, which its rule alone does not say.
          ...(decision.git === undefined ? {} : { operation: decision.git }),
          ...(said?.method === undefined ? {} : { mcp: said.method }),
          ...(said?.name === undefined ? {} : { name: said.name }),
          profile: decision.profile,
          rule: said?.choice.rule ?? decision.rule,
          set: said?.choice.set ?? decision.set,
        }
      : { operation: decision.operation }),
    ...(model === undefined ? {} : { model }),
    ...(scope === undefined ? {} : { scope }),
    ...(decision._tag === 'ModelServer' ? { server: decision.server } : {}),
  })

  const token = credential === undefined ? undefined : credentials.get(credential)
  if (credential !== undefined && token === undefined) {
    // Fail closed rather than forwarding without the credential: an authorized
    // request that quietly becomes an anonymous one has changed meaning.
    audit({ event: 'error', id, reason: 'credential not held' })
    return refusal(500, `${credential} was not delivered to this broker`, json)
  }

  const started = Date.now()
  const abort = new AbortController()
  const timer = setTimeout(
    () => {
      abort.abort()
    },
    decision._tag === 'Anonymous' ? headerTimeoutMs.short : headerTimeoutMs.long,
  )

  const length = uploadLength(decision, request.headers)
  let upstream: Response
  try {
    upstream = await send(decision.upstream, {
      // Streamed as it arrives, never read, and held to its length where it is
      // sent with one — but for a GraphQL request's, read and written above,
      // and a model call's or an MCP message's that was read above.
      body: !carriesBody(decision)
        ? undefined
        : (written ??
          (held === undefined ? undefined : piecesOf(held)) ??
          (length === undefined || request.body === null
            ? request.body
            : heldTo(request.body, length))),
      headers: saying(upstreamHeaders(decision, token, request.headers), said),
      method: request.method,
      // Never followed. A redirect chosen by the upstream is a destination this
      // grant did not authorize, and following one would send the credential to
      // it.
      redirect: 'manual',
      // Ended by the guest leaving as well as by the timer: a call the guest has
      // given up on would otherwise hold its upstream connection until an answer
      // nobody will read. Bun aborts `request.signal` only for a guest that
      // leaves, so neither returning a response nor streaming one ends the call.
      signal: AbortSignal.any([abort.signal, request.signal]),
    })
  } catch {
    clearTimeout(timer)
    const ms = Date.now() - started
    if (request.signal.aborted) {
      // The guest closed its connection before the upstream answered, which
      // ends the call and a body still being sent. The upstream was not at
      // fault, and there is no one left to answer.
      audit({ event: 'error', id, ms, reason: 'guest disconnected' })
      return refusal(400, 'the request was abandoned', json)
    }
    audit({ event: 'error', id, ms, reason: 'upstream unreachable' })
    return transient(502, `${decision.host} did not answer`, json)
  }
  clearTimeout(timer)

  const ms = Date.now() - started
  const refused = relay(
    {
      credential,
      git: isGitDecision(decision),
      host: decision.host,
      kind: decision._tag,
      redirects: decision._tag === 'Profile' && decision.redirects === 'return',
      scope,
    },
    upstream.status,
  )
  if (refused !== undefined) {
    // The upstream's own status is recorded, because what the guest is told and
    // what the upstream said are different facts and the log is where they meet.
    audit({ event: 'error', id, ms, reason: refused.reason, upstream: upstream.status })
    return refusal(refused.status, refused.reason, json)
  }

  // A listing from a server whose grant lists its models names only those.
  // A server's error is not a listing, and goes back as it came.
  if (
    decision._tag === 'ModelServer' &&
    decision.models !== undefined &&
    decision.operation === 'list-models' &&
    upstream.ok
  ) {
    const whole = await readWhole(upstream.body, modelBodyLimit, upstream.headers)
    const text = whole === undefined ? undefined : strictText(whole)
    const listing =
      text === undefined
        ? {
            reason: `the model server's listing is not UTF-8 text of at most ${String(modelBodyLimit)} bytes`,
          }
        : listedModels(text, decision.models)
    if ('reason' in listing) {
      audit({ event: 'error', id, ms, reason: listing.reason, upstream: upstream.status })
      return refusal(502, listing.reason, json)
    }
    const headers = returnedHeaders(decision, upstream.headers)
    headers.set('Content-Type', 'application/json')
    const body = new TextEncoder().encode(listing.body)
    audit({ bytes: body.byteLength, event: 'response', id, ms, status: upstream.status })
    return new Response(body, { headers, status: upstream.status })
  }

  if (upstream.body === null) {
    audit({ bytes: 0, event: 'response', id, ms, status: upstream.status })
    return new Response(null, {
      headers: returnedHeaders(decision, upstream.headers),
      status: upstream.status,
    })
  }
  return new Response(
    counted(upstream.body, bytes => {
      audit({ bytes, event: 'response', id, ms, status: upstream.status })
    }),
    { headers: returnedHeaders(decision, upstream.headers), status: upstream.status },
  )
}

/**
 * Make way for a listener at `socketPath`, removing a socket a previous broker
 * left there.
 *
 * A broker killed outright, which is what the kernel does when memory runs
 * out, leaves its socket file behind, and listening on a path that exists
 * fails. Without this, the restart its unit makes would fail the same way
 * every time until the start limit gave up. Only a socket is removed: anything
 * else at the path is not this program's.
 */
const clearStaleSocket = (socketPath: string): void => {
  try {
    if (lstatSync(socketPath).isSocket()) unlinkSync(socketPath)
  } catch {
    /* nothing there */
  }
}

/**
 * What one end of a tunnel has been sent and has not yet accepted, and whether
 * it is to be closed once it has: the other end closing ends this one only
 * after what that end sent is through.
 */
interface Side {
  ending: boolean
  pending: Uint8Array[]
}

/**
 * The request head this will read before giving up on finding one. Guards
 * against a client that never ends its head: a CONNECT head is a line and a
 * few headers, and a client still sending one this long is not sending one.
 */
const maxHeadBytes = 8 * 1024

interface TunnelState {
  bytesIn: number
  bytesOut: number
  client: Side
  /** What has arrived of the request head, until the blank line that ends it. */
  head: Uint8Array
  id: number
  /** Bytes the client sent before the destination was connected. */
  early: Uint8Array[]
  /**
   * The host the session's ClientHello has to name, for a tunnel whose hello
   * is checked, and the guest's bytes held while it is read.
   */
  hello:
    | { readonly host: string; held: Uint8Array; timer: ReturnType<typeof setTimeout> | undefined }
    | undefined
  opened: number
  /**
   * `hello` is a connected tunnel whose guest's bytes are held until the
   * ClientHello they begin is read; the destination's reach the guest
   * meanwhile.
   */
  phase: 'head' | 'opening' | 'hello' | 'piping' | 'done'
  /** `host:port`, once a CONNECT line has named one, and `-` until then. */
  target: string
  upstream: Side
  upstreamSocket: import('bun').Socket<unknown> | undefined
}

/**
 * Write to `socket` what it will take and hold the rest, and stop reading from
 * `source`, where the bytes came from, while anything is held.
 *
 * That is what bounds a tunnel whose two ends run at different speeds: the
 * faster sender meets the slower reader's pace as TCP's own backpressure,
 * rather than as a buffer here growing at the sender's pace. A few chunks may
 * still arrive after the pause, already read, and are held too.
 */
const push = (
  socket: import('bun').Socket<unknown>,
  side: Side,
  chunk: Uint8Array,
  source: import('bun').Socket<unknown>,
): void => {
  if (side.pending.length === 0) {
    const written = socket.write(chunk)
    if (written >= chunk.byteLength) return
    side.pending.push(chunk.subarray(Math.max(0, written)))
  } else {
    side.pending.push(chunk)
  }
  source.pause()
}

/**
 * Write what was held, once `socket` says it can take more, and read from
 * `source` again once nothing is — or close `socket`, if its other end has
 * closed.
 */
const flush = (
  socket: import('bun').Socket<unknown>,
  side: Side,
  source: import('bun').Socket<unknown> | undefined,
): void => {
  while (side.pending.length > 0) {
    const chunk = side.pending[0]
    if (chunk === undefined) break
    const written = socket.write(chunk)
    if (written < chunk.byteLength) {
      side.pending[0] = chunk.subarray(Math.max(0, written))
      return
    }
    side.pending.shift()
  }
  if (side.ending) socket.end()
  else source?.resume()
}

/** Close `socket` once what is held for it is written, or now if nothing is. */
const endWhenWritten = (socket: import('bun').Socket<unknown>, side: Side): void => {
  if (side.pending.length === 0) socket.end()
  else side.ending = true
}

/**
 * Whether each scheme `upstreamProxy` takes has the proxy resolve a name
 * itself, as curl reads the scheme: `socks5://` is handed an address the
 * broker resolved and checked, and the other three a name.
 */
const proxySchemes = { http: true, https: true, socks5: false, socks5h: true } as const

export type ProxyScheme = keyof typeof proxySchemes

/**
 * The proxy every connection of the broker's goes through, but a model
 * server's, which is on loopback: as the policy names it, with the user name
 * it authenticates as, if it takes one. The password is a credential, and is
 * not here (`upstreamProxyPasswordCredential`).
 *
 * `host` is a lowercased name or an address, an IPv6 one without brackets.
 */
export interface UpstreamProxy {
  readonly host: string
  readonly port: number
  readonly scheme: ProxyScheme
  readonly user?: string
}

/** The name an upstream proxy's password reaches the broker under, beside the brokered credentials. */
export const upstreamProxyPasswordCredential = 'upstream-proxy.password'

/** Whether the proxy, rather than the broker, resolves a destination's name. */
export const proxyResolves = (proxy: UpstreamProxy): boolean => proxySchemes[proxy.scheme]

/** The proxy as a URL, which is how the log and the policy name it: never with a credential. */
export const proxyUrl = (proxy: UpstreamProxy): string =>
  `${proxy.scheme}://${proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host}:${String(proxy.port)}`

const isProxyHost = (host: string): boolean =>
  isHostname(host) || ipv4Octets(host) !== undefined || ipv6Groups(host) !== undefined

const isProxyScheme = (scheme: string): scheme is ProxyScheme => Object.hasOwn(proxySchemes, scheme)

/**
 * Why a proxy's user name cannot be sent, or `undefined` if it can: RFC 1929
 * gives a user name one byte of length, and Basic authentication ends the user
 * name at the first `:`.
 */
export const proxyUserProblem = (user: string): string | undefined => {
  const bytes = Buffer.byteLength(user)
  if (bytes === 0 || bytes > 255) return 'must be 1 to 255 bytes'
  if (user.includes(':')) return 'cannot hold a `:`, which ends a user name in Basic authentication'
  return undefined
}

/** Why a proxy's password cannot be sent, or `undefined` if it can: RFC 1929's bound on its length. */
export const proxyPasswordProblem = (password: string): string | undefined => {
  const bytes = Buffer.byteLength(password)
  return bytes === 0 || bytes > 255 ? 'must be 1 to 255 bytes' : undefined
}

/**
 * Read a proxy's URL: one of the four schemes, a host and a port, and nothing
 * else. The reason a URL is refused completes a sentence about it.
 *
 * Read by hand rather than by `URL`, which drops a port that is its scheme's
 * default and reads the host of a scheme it does not know as opaque text. A
 * port is required: a proxy's port is whatever its operator chose, and a
 * default guessed here would be a connection to the wrong one.
 */
export const readProxyUrl = (
  url: string,
): Omit<UpstreamProxy, 'user'> | { readonly message: string } => {
  const example = 'such as "http://proxy.example:3128" or "socks5h://proxy.example:1080"'
  const head = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)
  if (head === null) {
    return {
      message: `is ${JSON.stringify(url)}, which is not a proxy's URL: write one ${example}`,
    }
  }
  const scheme = (head[1] ?? '').toLowerCase()
  if (!isProxyScheme(scheme)) {
    return {
      message: `is a ${scheme}:// proxy, which igloo does not speak: write an http://, https://, socks5:// or socks5h:// one`,
    }
  }
  const authority = url.slice(head[0].length).replace(/\/$/, '')
  if (authority.includes('@')) {
    return {
      message:
        'carries credentials in its URL, which is written where every user on this machine can read it. Write the URL without them, and give the user name as `user` and where the password is read from as `password`: `{ url = "…"; user = "…"; password = { command = [ "…" ]; }; }`',
    }
  }
  if (/[/?#]/.test(authority)) {
    return {
      message: `has a path, a query or a fragment, which a proxy takes none of: write only its scheme, host and port, ${example}`,
    }
  }
  const bracketed = /^\[([^\]]*)\](?::(.*))?$/.exec(authority)
  const colon = authority.lastIndexOf(':')
  const host = (
    bracketed !== null ? (bracketed[1] ?? '') : colon === -1 ? authority : authority.slice(0, colon)
  ).toLowerCase()
  const port =
    bracketed !== null ? bracketed[2] : colon === -1 ? undefined : authority.slice(colon + 1)
  if (
    bracketed !== null ? ipv6Groups(host) === undefined : !isProxyHost(host) || host.includes(':')
  ) {
    return {
      message: `names ${JSON.stringify(host)} as the proxy's host, which is neither a host name nor an address. An IPv6 address goes in brackets, as in "http://[2001:db8::1]:3128"`,
    }
  }
  if (port === undefined || port === '') {
    return {
      message: `names no port. Write the one the proxy listens on, as in "${scheme}://${bracketed === null ? host : `[${host}]`}:${scheme === 'http' ? '3128' : scheme === 'https' ? '443' : '1080'}"`,
    }
  }
  if (!/^\d{1,5}$/.test(port) || !isTcpPort(Number(port))) {
    return { message: `names port ${JSON.stringify(port)}, which is not one from 1 to 65535` }
  }
  return { host, port: Number(port), scheme }
}

/**
 * Read the upstream proxy this broker is to use, from its command line.
 *
 * Fails closed and loudly, as `parseGrants` does: a broker that could not read
 * its proxy and connected directly would send its requests by a route the
 * policy does not name, where the network may not let them through, or may
 * record them.
 */
export const parseUpstreamProxy = (
  json: string,
): { readonly proxy: UpstreamProxy } | { readonly message: string } => {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return { message: '--upstream-proxy is not JSON' }
  }
  if (!isObject(raw) || Array.isArray(raw)) {
    return { message: '--upstream-proxy must be a JSON object' }
  }
  const { host, port, scheme, user } = raw
  const unknown = Object.keys(raw).find(key => !['host', 'port', 'scheme', 'user'].includes(key))
  if (unknown !== undefined) return { message: `--upstream-proxy has an unknown field ${unknown}` }
  if (typeof scheme !== 'string' || !isProxyScheme(scheme)) {
    return {
      message: `--upstream-proxy's scheme ${JSON.stringify(scheme)} is not one igloo speaks`,
    }
  }
  if (typeof host !== 'string' || host !== host.toLowerCase() || !isProxyHost(host)) {
    return {
      message: `--upstream-proxy's host ${JSON.stringify(host)} is not a host name or an address`,
    }
  }
  if (!isTcpPort(port)) {
    return { message: `--upstream-proxy's port ${JSON.stringify(port)} is not a TCP port` }
  }
  if (user !== undefined) {
    const problem = typeof user === 'string' ? proxyUserProblem(user) : 'must be a string'
    if (problem !== undefined) return { message: `--upstream-proxy's user ${problem}` }
  }
  return {
    proxy: { host, port, scheme, ...(typeof user === 'string' ? { user } : {}) },
  }
}

/**
 * How the broker reaches a destination through its proxy: the proxy, the
 * password it authenticates with when it names a user, and, for a test's
 * `https://` proxy, the authority its certificate is checked against in place
 * of Bun's own.
 */
export interface ProxyRoute {
  readonly ca?: string
  readonly password: string | undefined
  readonly proxy: UpstreamProxy
}

/**
 * A connection to a destination, ready for its bytes, with any of the
 * destination's that came with the proxy's answer; or why there is none, as a
 * sentence the log and the guest's refusal can both carry.
 */
export type Dialed =
  | {
      readonly _tag: 'Dialed'
      readonly early: Uint8Array
      readonly socket: import('bun').Socket<unknown>
    }
  | { readonly _tag: 'Failed'; readonly reason: string }

/** The longest answer to a `CONNECT` read before it is refused: far past any proxy's. */
const maxProxyHeadBytes = 16 * 1024

/**
 * What each reply code RFC 1928 assigns says, as the reason a connection
 * through a SOCKS5 proxy failed.
 */
const socksReplies = (target: string): Readonly<Record<number, string>> => ({
  1: `the proxy failed to connect to ${target}`,
  2: `the proxy's rules do not allow a connection to ${target}`,
  3: `the proxy has no route to ${target}'s network`,
  4: `the proxy cannot reach ${target}`,
  5: `${target} refused the proxy's connection`,
  6: `${target} did not answer the proxy in time`,
  7: 'the proxy does not take CONNECT',
  8: `the proxy does not take ${target}'s type of address`,
})

/** A host as a `CONNECT` line or a `Host` header writes it: an IPv6 address in brackets. */
const authorityOf = (host: string, port: number): string =>
  `${host.includes(':') ? `[${host}]` : host}:${String(port)}`

/**
 * The SOCKS5 request to connect to `host` on `port` (RFC 1928): an IPv4 or
 * IPv6 address as its bytes, and anything else as a name.
 */
const socksRequest = (host: string, port: number): Uint8Array => {
  const v4 = ipv4Octets(host)
  const v6 = v4 === undefined ? ipv6Groups(host.toLowerCase()) : undefined
  const name = Buffer.from(host)
  const address =
    v4 !== undefined
      ? [1, ...v4]
      : v6 !== undefined
        ? [4, ...v6.flatMap(group => [group >> 8, group & 0xff])]
        : [3, name.byteLength, ...name]
  return new Uint8Array([5, 1, 0, ...address, port >> 8, port & 0xff])
}

/**
 * Connect to `host` on `port`, directly or through `via`'s proxy, and hand
 * the connection to `handlers` once it carries the destination's bytes.
 *
 * Through a proxy, the connection is the proxy's until its handshake is done:
 * an HTTP proxy's `CONNECT`, over TLS for an `https://` one, or SOCKS5's
 * (RFC 1928) with a user name and password where the proxy names a user
 * (RFC 1929). Each answer is read strictly, a byte at a time if it comes so,
 * and anything it does not allow fails the dial with a reason; what arrives
 * after it is the destination's, and is answered as `early`. A proxy that
 * closes, or stops answering until `signal` aborts, fails it too, and the
 * connection to it is closed.
 *
 * Nothing is resolved here: a name is given to the proxy, or to `Bun.connect`
 * without one.
 */
export const dial = async (
  host: string,
  port: number,
  via: ProxyRoute | undefined,
  handlers: import('bun').SocketHandler,
  signal?: AbortSignal,
): Promise<Dialed> => {
  const target = authorityOf(host, port)
  if (via === undefined) {
    try {
      const socket = await Bun.connect({ hostname: host, port, socket: handlers })
      return { _tag: 'Dialed', early: new Uint8Array(), socket }
    } catch {
      return { _tag: 'Failed', reason: `${target} refused the connection` }
    }
  }

  const { password, proxy } = via
  const proxied = Promise.withResolvers<Dialed>()
  let settled = false
  // Whether the connection is the caller's: only a dial that succeeded hands it
  // over, and a failed one's events, its close among them, are the dial's.
  let handedOver = false
  let connection: import('bun').Socket<unknown> | undefined
  const settle = (result: Dialed): void => {
    if (settled) return
    settled = true
    signal?.removeEventListener('abort', aborted)
    if (result._tag === 'Failed') connection?.end()
    proxied.resolve(result)
  }
  const fail = (reason: string): void => {
    settle({ _tag: 'Failed', reason })
  }
  const aborted = (): void => {
    fail(`the proxy did not answer for ${target}`)
  }
  if (signal?.aborted === true)
    return { _tag: 'Failed', reason: `the proxy did not answer for ${target}` }
  signal?.addEventListener('abort', aborted)

  const credentials =
    proxy.user === undefined || password === undefined ? undefined : { password, user: proxy.user }
  const demanded = 'the proxy requires authentication, and `upstreamProxy` names no user'
  let received: Uint8Array = new Uint8Array()
  // The step the handshake is at, which reads what has been received and
  // answers whether it took all it needs: `false` waits for more.
  let step: (socket: import('bun').Socket<unknown>) => boolean
  const take = (bytes: number): Uint8Array => {
    const taken = received.subarray(0, bytes)
    received = received.subarray(bytes)
    return taken
  }
  const opened = (socket: import('bun').Socket<unknown>): void => {
    // From here the bytes are the destination's.
    step = () => false
    handedOver = true
    const early = received
    received = new Uint8Array()
    settle({ _tag: 'Dialed', early, socket })
  }

  const greet = (socket: import('bun').Socket<unknown>): void => {
    if (proxy.scheme === 'http' || proxy.scheme === 'https') {
      const authorization =
        credentials === undefined
          ? ''
          : `Proxy-Authorization: Basic ${Buffer.from(`${credentials.user}:${credentials.password}`).toString('base64')}\r\n`
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authorization}\r\n`)
      step = answered => {
        const end = Buffer.from(received).indexOf('\r\n\r\n')
        if (end === -1) {
          if (received.byteLength > maxProxyHeadBytes) {
            fail("the proxy's answer to CONNECT is longer than any proxy sends")
          }
          return false
        }
        const head = Buffer.from(take(end + 4)).toString('latin1')
        const status = /^HTTP\/1\.[01] (\d{3})(?: [^\r\n]*)?\r\n/.exec(head)?.[1]
        if (status === undefined) {
          fail("the proxy's answer to CONNECT is not HTTP")
        } else if (status.startsWith('2')) {
          opened(answered)
        } else if (status === '407') {
          fail(
            credentials === undefined ? demanded : 'the proxy refused its user name and password',
          )
        } else {
          fail(`the proxy refused CONNECT to ${target} with status ${status}`)
        }
        return true
      }
      return
    }

    const offered = credentials === undefined ? [0] : [0, 2]
    socket.write(new Uint8Array([5, offered.length, ...offered]))
    const request = (answered: import('bun').Socket<unknown>): void => {
      answered.write(socksRequest(host, port))
      step = () => {
        if (received.byteLength < 5) return false
        const [version, reply, reserved, type, length = 0] = received
        if (version !== 5 || reserved !== 0) {
          fail("the proxy's answer to CONNECT is not SOCKS5")
          return true
        }
        const address = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? 1 + length : undefined
        if (address === undefined) {
          fail("the proxy's answer to CONNECT has an address of no type SOCKS5 defines")
          return true
        }
        if (received.byteLength < 4 + address + 2) return false
        take(4 + address + 2)
        if (reply === 0) {
          opened(answered)
        } else {
          fail(
            socksReplies(target)[reply ?? -1] ??
              `the proxy answered with SOCKS5 reply ${String(reply)}, which RFC 1928 does not assign`,
          )
        }
        return true
      }
    }
    step = answered => {
      if (received.byteLength < 2) return false
      const [version, method] = take(2)
      if (version !== 5) {
        fail("the proxy's answer is not SOCKS5")
      } else if (method === 0xff) {
        fail(
          credentials === undefined
            ? demanded
            : 'the proxy takes neither no authentication nor a user name and password',
        )
      } else if (method === 0) {
        request(answered)
      } else if (method === 2 && credentials !== undefined) {
        const user = Buffer.from(credentials.user)
        const secret = Buffer.from(credentials.password)
        answered.write(new Uint8Array([1, user.byteLength, ...user, secret.byteLength, ...secret]))
        step = authenticated => {
          if (received.byteLength < 2) return false
          const [subversion, status] = take(2)
          if (subversion !== 1)
            fail("the proxy's answer to its user name and password is not RFC 1929's")
          else if (status !== 0) fail('the proxy refused its user name and password')
          else request(authenticated)
          return true
        }
      } else {
        fail(`the proxy chose authentication method ${String(method)}, which was not offered`)
      }
      return true
    }
  }

  // Until the handshake is done, every event is the dial's; after it, the
  // caller's, if it succeeded.
  step = () => false
  const handshaking: import('bun').SocketHandler = {
    close(socket, error) {
      if (handedOver) void handlers.close?.(socket, error)
      else fail('the proxy closed the connection before its answer was whole')
    },
    data(socket, chunk) {
      if (handedOver) {
        void handlers.data?.(socket, chunk)
        return
      }
      if (settled) return
      const joined = new Uint8Array(received.byteLength + chunk.byteLength)
      joined.set(received)
      joined.set(chunk, received.byteLength)
      received = joined
      // Each step that took what it needed leaves the rest to the next.
      let more = true
      while (more) more = !settled && step(socket)
    },
    drain(socket) {
      if (handedOver) void handlers.drain?.(socket)
    },
    error(socket, error) {
      if (handedOver) void handlers.error?.(socket, error)
      else fail('the connection to the proxy failed')
    },
    handshake(socket, success) {
      if (settled) return
      if (success) greet(socket)
      else fail(`the proxy's certificate is not valid for ${proxy.host}`)
    },
  }

  try {
    connection = await Bun.connect({
      hostname: proxy.host,
      port: proxy.port,
      socket: handshaking,
      // Stated, never left to a default: Bun reads an empty `tls` object as no
      // TLS at all, which would send the CONNECT, and its password, in the clear.
      ...(proxy.scheme === 'https'
        ? {
            tls: {
              rejectUnauthorized: true,
              ...(via.ca === undefined ? {} : { ca: via.ca }),
              ...(isHostname(proxy.host) ? { serverName: proxy.host } : {}),
            },
          }
        : {}),
    })
  } catch {
    settle({ _tag: 'Failed', reason: `the proxy at ${proxyUrl(proxy)} refused the connection` })
    return proxied.promise
  }
  if (settled) {
    connection.end()
  } else if (proxy.scheme !== 'https') {
    // Over TLS, the handshake comes first, and nothing written before it is sent.
    greet(connection)
  }
  return proxied.promise
}

/** One connection to the bridge: the broker's own `fetch`, on its way to the proxy. */
interface BridgeState {
  abort: AbortController
  client: Side
  /** The bytes `fetch` sent while its ClientHello was read and its destination dialed. */
  held: Uint8Array
  host: string
  phase: 'hello' | 'opening' | 'piping' | 'done'
  upstream: Side
  upstreamSocket: import('bun').Socket<unknown> | undefined
}

/**
 * Serve the bridge, which carries the broker's own requests to its proxy.
 *
 * `fetch` has no way to be handed a connection, and Bun's takes no SOCKS
 * proxy, so a request to a profile's host is sent with `unix` set to this
 * socket (`throughBridge`). `fetch` speaks TLS over it to the host its URL
 * names, sends that name as the ClientHello's server name, and checks the
 * certificate against it, so what arrives here is a TLS session this cannot
 * read and the name it is for. The name is read from the hello and dialed on
 * 443 through `via`'s proxy, and the bytes piped both ways.
 *
 * A name is dialed only if it is one of `names`, the hosts of the broker's
 * grants, which are the only hosts it sends a request to: what reaches the
 * proxy is a session for a host a grant names, whatever reaches this socket.
 * Nothing forwards to it. Each connection carries whatever requests `fetch`
 * keeps alive on it, all to the one host its hello named.
 */
export const serveBridge = (
  socketPath: string,
  names: readonly string[],
  via: ProxyRoute,
): import('bun').UnixSocketListener<BridgeState> => {
  const close = (client: import('bun').Socket<BridgeState>, reason: string): void => {
    audit({
      event: 'bridge-error',
      ...(client.data.host === '' ? {} : { host: client.data.host }),
      reason,
    })
    client.data.phase = 'done'
    client.data.abort.abort()
    client.data.upstreamSocket?.end()
    client.end()
  }

  const open = async (client: import('bun').Socket<BridgeState>, name: string): Promise<void> => {
    const state = client.data
    const timer = setTimeout(() => {
      state.abort.abort()
    }, tunnelConnectTimeoutMs)
    const dialed = await dial(
      name,
      TUNNEL_PORT,
      via,
      {
        close() {
          if (state.phase === 'done') return
          state.phase = 'done'
          endWhenWritten(client, state.client)
        },
        data(socket, chunk) {
          if (state.phase === 'done') return
          push(client, state.client, chunk, socket)
        },
        drain(socket) {
          flush(socket, state.upstream, client)
        },
        error() {
          state.phase = 'done'
          client.end()
        },
      },
      state.abort.signal,
    )
    clearTimeout(timer)
    if (dialed._tag === 'Failed') {
      if (state.phase === 'opening') close(client, dialed.reason)
      return
    }
    const upstream = dialed.socket
    if (state.phase !== 'opening') {
      upstream.end()
      return
    }
    state.upstreamSocket = upstream
    state.phase = 'piping'
    if (dialed.early.byteLength > 0) push(client, state.client, dialed.early, upstream)
    push(upstream, state.upstream, state.held, client)
    state.held = new Uint8Array()
    if (state.upstream.pending.length === 0) client.resume()
  }

  clearStaleSocket(socketPath)
  return Bun.listen<BridgeState>({
    socket: {
      close(client) {
        const state = client.data
        const opening = state.phase === 'hello' || state.phase === 'opening'
        state.phase = 'done'
        if (opening) state.abort.abort()
        if (state.upstreamSocket !== undefined) endWhenWritten(state.upstreamSocket, state.upstream)
      },
      data(client, chunk) {
        const state = client.data
        if (state.phase === 'piping') {
          if (state.upstreamSocket !== undefined)
            push(state.upstreamSocket, state.upstream, chunk, client)
          return
        }
        if (state.phase === 'done') return
        const held = new Uint8Array(state.held.byteLength + chunk.byteLength)
        held.set(state.held)
        held.set(chunk, state.held.byteLength)
        state.held = held
        if (state.phase !== 'hello') return
        const read = readClientHello(held)
        if (read._tag === 'More') {
          if (held.byteLength > maxClientHelloBytes + 1024) {
            close(client, 'the TLS ClientHello is larger than any client sends')
          }
          return
        }
        if (read._tag !== 'Hello') {
          close(client, 'what arrived is not a TLS ClientHello')
          return
        }
        const name = names.find(each => sameServerName(read.serverName ?? '', each))
        if (name === undefined) {
          close(
            client,
            read.serverName === undefined
              ? 'the TLS ClientHello names no server'
              : 'the TLS ClientHello names a host no grant reaches',
          )
          return
        }
        state.host = name
        state.phase = 'opening'
        client.pause()
        void open(client, name)
      },
      drain(client) {
        flush(client, client.data.client, client.data.upstreamSocket)
      },
      error(client) {
        client.data.phase = 'done'
        client.data.abort.abort()
        client.data.upstreamSocket?.end()
      },
      open(client) {
        client.data = {
          abort: new AbortController(),
          client: { ending: false, pending: [] },
          held: new Uint8Array(),
          host: '',
          phase: 'hello',
          upstream: { ending: false, pending: [] },
          upstreamSocket: undefined,
        }
      },
    },
    unix: socketPath,
  })
}

/**
 * How the broker sends a request when it has a proxy: `fetch`, with each
 * `https://` one carried over the bridge at `socketPath` (`serveBridge`). A
 * model server's is `http://`, on loopback, and goes as it would without a
 * proxy. `tls` is for a test's upstream, whose authority `fetch` is to trust.
 */
export const throughBridge =
  (socketPath: string, tls?: { readonly ca: string }): Upstream =>
  (url, init) =>
    url.startsWith('https://')
      ? fetch(url, { ...init, ...(tls === undefined ? {} : { tls }), unix: socketPath })
      : fetch(url, init)

/**
 * Serve the tunnel: one raw listener, CONNECT and nothing else.
 *
 * Every refusal is written as an HTTP response and the socket closed, because
 * that is what a proxy client understands — a dropped connection reads as a
 * broken proxy rather than as a policy decision, and the difference is the whole
 * point of telling someone their destination is not allowed.
 *
 * As many tunnels at once as the guest opens: a package manager downloading in
 * parallel opens dozens, and from the host would be bounded by nothing but the
 * machine. `destinations` is a parameter so that a tunnel can be asserted
 * against a destination a test runs.
 *
 * `answered` names the hosts the broker answers itself, and the socket of the
 * TLS listener that does: a CONNECT to one of them is joined to that listener
 * rather than to the host, whatever `hosts` says, so that what reaches the
 * host is a request the broker constructed.
 *
 * Under a list of names, the ClientHello of each session has to name the host
 * its `CONNECT` did (`readHello`), and one that has begun has `helloDeadlineMs`
 * to arrive whole, a parameter for the same reason as `destinations`.
 *
 * With `via`, every tunnel but one joined to the TLS listener goes through
 * its proxy (`dial`). Under `socks5://` the broker still resolves the name
 * and checks each address, and the proxy is handed an address that passed.
 * Under a scheme whose proxy resolves the name, the proxy is handed the name,
 * and no address is checked here, since none is known here: the proxy resolves
 * it, on its own network, and connects to what it finds. `localhost` and the
 * names beneath it are refused, since they name the proxy's own machine.
 */
export const serveTunnel = (
  socketPath: string,
  hosts: TunnelScope,
  destinations: Destinations = publicDestinations,
  answered?: { readonly names: readonly string[]; readonly socket: string },
  helloDeadlineMs = tunnelHelloTimeoutMs,
  via?: ProxyRoute,
  refusals: Refusals = recentRefusals(),
): import('bun').UnixSocketListener<TunnelState> => {
  let opened = 0
  // Learned rather than configured: which families a host can actually use
  // differs per host, and can change under a broker that is already running.
  let preferredFamily: 'v4' | 'v6' | undefined

  const finish = (state: TunnelState, why: string): void => {
    if (state.phase === 'done') return
    state.phase = 'done'
    audit({
      bytesIn: state.bytesIn,
      bytesOut: state.bytesOut,
      event: 'tunnel-close',
      id: state.id,
      ms: Date.now() - state.opened,
      reason: why,
      target: state.target,
    })
  }

  const refuseClient = (
    client: import('bun').Socket<TunnelState>,
    status: number,
    reason: string,
  ): void => {
    audit({
      event: 'tunnel-deny',
      id: client.data.id,
      reason,
      status,
      ...(client.data.target === '-' ? {} : { target: client.data.target }),
    })
    refusals.add(tunnelAsked(client.data.target), reason)
    client.write(
      `HTTP/1.1 ${String(status)} ${tunnelReasonPhrase[status] ?? 'Forbidden'}\r\n` +
        `Content-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nbroker: ${reason}\n`,
    )
    client.data.phase = 'done'
    client.end()
  }

  /**
   * Close a tunnel that is open, for a session it will not carry: both ends,
   * with nothing of the guest's sent on. Past the 200 there is no response to
   * write, since the guest is speaking TLS by then.
   */
  const closeHello = (client: import('bun').Socket<TunnelState>, reason: string): void => {
    if (client.data.hello?.timer !== undefined) clearTimeout(client.data.hello.timer)
    audit({ event: 'tunnel-deny', id: client.data.id, reason, target: client.data.target })
    refusals.add(tunnelAsked(client.data.target), reason)
    client.data.phase = 'done'
    client.data.upstreamSocket?.end()
    client.end()
  }

  /**
   * Add the guest's next bytes to the ClientHello being held, and decide once
   * it is whole: splice a session whose hello names the `CONNECT` host, or
   * that is not TLS, and close any other.
   *
   * A session that is not TLS is spliced because ssh is carried over port 443
   * (`ssh.github.com`), and refusing it would break that. It reaches only the
   * listed name's addresses, with whatever `Host` it sends, which is no more
   * than a TLS session can say inside the encryption, where nothing here
   * reads. Only a hello that has begun has a deadline: until the guest sends
   * a byte, a protocol whose server speaks first is waiting on the
   * destination, whose bytes reach the guest meanwhile.
   */
  const readHello = (client: import('bun').Socket<TunnelState>, chunk: Uint8Array): void => {
    const state = client.data
    const hello = state.hello
    const upstream = state.upstreamSocket
    if (state.phase !== 'hello' || hello === undefined || upstream === undefined) return
    const held = new Uint8Array(hello.held.byteLength + chunk.byteLength)
    held.set(hello.held)
    held.set(chunk, hello.held.byteLength)
    hello.held = held
    const read = readClientHello(held)
    if (read._tag === 'More') {
      if (held.byteLength > maxClientHelloBytes + 1024) {
        closeHello(client, 'the TLS ClientHello is larger than any client sends')
        return
      }
      hello.timer ??= setTimeout(() => {
        if (state.phase === 'hello') closeHello(client, 'no whole TLS ClientHello arrived')
      }, helloDeadlineMs)
      return
    }
    if (read._tag === 'Malformed') {
      closeHello(client, `the TLS ClientHello is malformed: ${read.reason}`)
      return
    }
    if (read._tag === 'Hello' && read.serverName === undefined) {
      closeHello(client, `the TLS ClientHello names no server, so it is not one for ${hello.host}`)
      return
    }
    if (read._tag === 'Hello' && !sameServerName(read.serverName ?? '', hello.host)) {
      closeHello(client, `the TLS ClientHello names another server than ${hello.host}`)
      return
    }
    if (hello.timer !== undefined) clearTimeout(hello.timer)
    hello.held = new Uint8Array()
    state.phase = 'piping'
    state.bytesOut += held.byteLength
    push(upstream, state.upstream, held, client)
  }

  const connectUpstream = async (
    client: import('bun').Socket<TunnelState>,
    decided: Extract<Tunnel, { _tag: 'Open' }>,
  ): Promise<void> => {
    // A name the broker answers is joined to its TLS listener, which nothing
    // has to resolve. Any other is connected to the addresses it resolves to.
    let candidates: ReadonlyArray<string | { readonly unix: string }>
    let port = decided.port
    const byName = via !== undefined && proxyResolves(via.proxy)
    if (answered?.names.includes(decided.host) === true) {
      candidates = [{ unix: answered.socket }]
    } else if (byName) {
      if (decided.host === 'localhost' || decided.host.endsWith('.localhost')) {
        refuseClient(client, 403, `${decided.host} names the proxy's own machine`)
        return
      }
      candidates = [decided.host]
    } else {
      const found = await destinations(decided.host, decided.port)
      if ('_tag' in found) {
        refuseClient(client, found.status, found.reason)
        return
      }
      candidates = preferAddressFamily(found.addresses, preferredFamily)
      port = found.port
    }

    // One deadline for the whole sequence below, not one per attempt: a name
    // with eight addresses must not get eight times the budget. It ends a
    // proxy's handshake in progress as well.
    const abort = new AbortController()
    const timer = setTimeout(() => {
      abort.abort()
      if (client.data.phase === 'opening')
        refuseClient(
          client,
          504,
          via === undefined
            ? `${decided.host} did not answer`
            : `${decided.host} did not answer through the proxy`,
        )
    }, tunnelConnectTimeoutMs)

    const handlers: import('bun').SocketHandler = {
      close() {
        finish(client.data, 'destination closed')
        endWhenWritten(client, client.data.client)
      },
      data(socket, chunk) {
        // The guest has gone, so there is nowhere for it to go.
        if (client.data.phase === 'done') return
        client.data.bytesIn += chunk.byteLength
        push(client, client.data.client, chunk, socket)
      },
      drain(socket) {
        flush(socket, client.data.upstream, client)
      },
      error() {
        finish(client.data, 'destination error')
        client.end()
      },
      open() {
        /* nothing: the 200 is written below, once this resolves */
      },
    }

    // Each candidate in turn. The first address is not necessarily one this
    // host can reach — a host holding an IPv6 address but no IPv6 route is
    // given the AAAA answers first and can connect to none of them — so
    // stopping at the first failure reports a reachable destination as dead.
    let failure: string | undefined
    for (const candidate of candidates) {
      if (client.data.phase !== 'opening') break
      const dialed: Dialed =
        typeof candidate === 'string'
          ? await dial(candidate, port, via, handlers, abort.signal)
          : await Bun.connect({ socket: handlers, unix: candidate.unix }).then(
              (socket): Dialed => ({ _tag: 'Dialed', early: new Uint8Array(), socket }),
              (): Dialed => ({ _tag: 'Failed', reason: 'refused' }),
            )
      if (dialed._tag === 'Failed') {
        failure = dialed.reason
        continue
      }
      const upstream = dialed.socket
      clearTimeout(timer)
      if (client.data.phase !== 'opening') {
        upstream.end()
        return
      }
      if (typeof candidate === 'string' && !byName) preferredFamily = addressFamily(candidate)
      client.data.upstreamSocket = upstream
      client.data.phase = client.data.hello === undefined ? 'piping' : 'hello'
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      audit({
        ...(typeof candidate !== 'string'
          ? { answered: true }
          : byName
            ? {}
            : { address: candidate }),
        event: 'tunnel-open',
        id: client.data.id,
        ...(via === undefined || typeof candidate !== 'string'
          ? {}
          : { proxy: proxyUrl(via.proxy) }),
        target: client.data.target,
      })
      // What the destination sent with the proxy's answer, as a server that
      // speaks first does, reaches the guest after the 200 and before
      // anything else of the destination's.
      if (dialed.early.byteLength > 0) {
        client.data.bytesIn += dialed.early.byteLength
        push(client, client.data.client, dialed.early, upstream)
      }
      // Whatever arrived after the head — a TLS hello sent without waiting
      // for the 200, with the head or while connecting — goes first, in order.
      const early = client.data.early
      client.data.early = []
      if (client.data.phase === 'hello') {
        for (const chunk of early) readHello(client, chunk)
        if (client.data.phase === 'hello') client.resume()
        return
      }
      for (const chunk of early) {
        client.data.bytesOut += chunk.byteLength
        push(upstream, client.data.upstream, chunk, client)
      }
      if (client.data.upstream.pending.length === 0) client.resume()
      return
    }

    clearTimeout(timer)
    if (client.data.phase === 'opening') {
      refuseClient(
        client,
        502,
        typeof candidates[0] !== 'string'
          ? `the broker's own listener for ${decided.host} refused the connection`
          : via === undefined
            ? `${decided.host} refused a connection on every address it resolves to`
            : (failure ?? `${decided.host} could not be reached through the proxy`),
      )
    }
  }

  clearStaleSocket(socketPath)
  return Bun.listen<TunnelState>({
    socket: {
      close(client) {
        if (client.data.hello?.timer !== undefined) clearTimeout(client.data.hello.timer)
        finish(client.data, 'the guest closed')
        const { upstream, upstreamSocket } = client.data
        if (upstreamSocket !== undefined) endWhenWritten(upstreamSocket, upstream)
      },
      data(client, chunk) {
        const state = client.data
        if (state.phase === 'piping') {
          state.bytesOut += chunk.byteLength
          if (state.upstreamSocket !== undefined) {
            push(state.upstreamSocket, state.upstream, chunk, client)
          }
          return
        }
        if (state.phase === 'hello') {
          readHello(client, chunk)
          return
        }
        if (state.phase === 'opening') {
          state.early.push(chunk)
          return
        }
        if (state.phase !== 'head') return

        const received = new Uint8Array(state.head.byteLength + chunk.byteLength)
        received.set(state.head)
        received.set(chunk, state.head.byteLength)
        const split = splitHead(received)
        if (split === undefined) {
          state.head = received
          if (received.byteLength > maxHeadBytes)
            refuseClient(client, 400, 'no request head arrived')
          return
        }
        const asked = parseConnect(split.line)
        // Before it is judged, so that a refusal records which destination it
        // refused.
        if (asked._tag === 'Open') state.target = `${asked.host}:${String(asked.port)}`
        // A name the broker answers goes to its own listener whatever the
        // destinations are: what reaches that host is what a grant allows.
        const ownName = asked._tag === 'Open' && answered?.names.includes(asked.host) === true
        const decided = ownName ? asked : allowTunnel(hosts, asked)
        if (decided._tag === 'Refuse') {
          refuseClient(client, decided.status, decided.reason)
          return
        }
        // Under a list of names, the session has to be for the name listed:
        // a CDN serving many sites from the same addresses picks the site by
        // the hello's server name, so a listed name could otherwise carry
        // one that is not. With any public name allowed, a guest could as
        // well have named the other site here, so nothing is held for it; nor
        // for a name the broker answers, whose listener reads the name itself.
        if (hosts !== 'any' && !ownName) {
          state.hello = { held: new Uint8Array(), host: decided.host, timer: undefined }
        }
        state.phase = 'opening'
        // Nothing more is read until there is somewhere to send it.
        client.pause()
        if (split.rest.byteLength > 0) state.early.push(split.rest)
        void connectUpstream(client, decided)
      },
      drain(client) {
        flush(client, client.data.client, client.data.upstreamSocket)
      },
      error(client) {
        finish(client.data, 'guest error')
        client.data.upstreamSocket?.end()
      },
      open(client) {
        opened++
        client.data = {
          bytesIn: 0,
          bytesOut: 0,
          client: { ending: false, pending: [] },
          early: [],
          head: new Uint8Array(),
          hello: undefined,
          id: opened,
          opened: Date.now(),
          phase: 'head',
          target: '-',
          upstream: { ending: false, pending: [] },
          upstreamSocket: undefined,
        }
      },
    },
    unix: socketPath,
  })
}

/**
 * Numbers the requests a broker serves. One is shared by both of a broker's
 * listeners, so that an id in the log names one request.
 */
export const requestIds = (): (() => number) => {
  let last = 0
  return () => ++last
}

/** A TLS listener's certificate and key, as PEM. */
export interface TlsIdentity {
  readonly cert: string
  readonly key: string
}

/**
 * Serve brokered requests: one HTTP listener, deciding and constructing each
 * request in turn.
 *
 * As many at once as the guest sends: a harness running subagents or tools in
 * parallel sends that many requests, and from the host it would be bounded by
 * nothing but the machine.
 *
 * `send` is a parameter so that serving can be asserted without a provider to
 * send to.
 *
 * It also answers `refusedPath` with the refusals `refusals` holds, from every
 * listener given it, without numbering or logging the request: the guest's
 * prompt reads it each time it is drawn.
 */
export const serveRequests = (
  socketPath: string,
  grants: readonly Grant[],
  credentials: ReadonlyMap<string, string>,
  send: Upstream = fetch,
  ids: () => number = requestIds(),
  refusals: Refusals = recentRefusals(),
): import('bun').Server<undefined> =>
  listen(socketPath, request => decide(grants, request.method, request.url), {
    credentials,
    grants,
    ids,
    refusals,
    send,
    servesRefusals: true,
  })

/**
 * Serve brokered requests over TLS, for the names `tlsNames` gives: the
 * listener the tunnel hands a connection to one of them to. Decided by
 * `decideAddressed`, and served as `serveRequests` serves.
 *
 * Nothing in the guest reaches it but through the tunnel, so it is the tunnel
 * that decides a connection gets here at all. `reach` is the tunnel's scope,
 * which decides whether a read no grant covers is sent on without a
 * credential.
 */
export const serveTls = (
  socketPath: string,
  grants: readonly Grant[],
  credentials: ReadonlyMap<string, string>,
  tls: TlsIdentity,
  reach: TunnelScope,
  send: Upstream = fetch,
  ids: () => number = requestIds(),
  refusals: Refusals = recentRefusals(),
): import('bun').Server<undefined> =>
  listen(socketPath, request => decideAddressed(grants, request.method, request.url, reach), {
    credentials,
    grants,
    ids,
    refusals,
    send,
    servesRefusals: false,
    tls,
  })

const listen = (
  socketPath: string,
  decideFor: (request: Request) => Decision,
  options: {
    readonly credentials: ReadonlyMap<string, string>
    readonly grants: readonly Grant[]
    readonly ids: () => number
    readonly refusals: Refusals
    readonly send: Upstream
    /** The plain listener's alone: on the TLS one, the path is a granted host's. */
    readonly servesRefusals: boolean
    readonly tls?: TlsIdentity
  },
): import('bun').Server<undefined> => {
  const { credentials, grants, ids, refusals, send, servesRefusals, tls } = options
  clearStaleSocket(socketPath)

  // @ts-expect-error Bun's types declare `idleTimeout` only for a TCP listener.
  // It applies to a unix socket as well, which the tests of this function assert.
  return Bun.serve({
    fetch(request) {
      if (
        servesRefusals &&
        new URL(request.url, 'http://broker.invalid').pathname === refusedPath
      ) {
        return refusalsAnswer(request, refusals)
      }
      const id = ids()
      const refused = (reason: string): void => {
        refusals.add(askedBy(request, tls !== undefined), reason)
      }
      return handle(request, grants, decideFor, credentials, id, send, refused).catch(error => {
        audit({ event: 'error', id, reason: String(error) })
        return refusal(500, 'the request could not be completed')
      })
    },
    // Off. Bun's default closes a connection that has had nothing written to
    // it for ten seconds. That ends a ref advertisement still waiting on its
    // upstream long before `headerTimeoutMs` would, and a token stream that
    // pauses while the model works, which nothing here means to bound.
    idleTimeout: 0,
    // Unbounded, so that the limit a streamed body meets is its upstream's,
    // and a body that is read meets its own, as this file's head says. Bun's
    // default would refuse a body past 128 MiB with a bare 413, before any of
    // this file runs.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    ...(tls === undefined ? {} : { tls }),
    unix: socketPath,
  })
}

/** A grant as the log records it, in the fields `audit` gives each fact. */
const grantFacts = (grant: Grant): Readonly<Record<string, Fact>> =>
  isModelServerGrant(grant)
    ? {
        ...(grant.credential === undefined ? {} : { credential: grant.credential }),
        port: grant.port,
        profile: grant.profile,
        server: grant.name,
      }
    : {
        credential: grant.credential,
        hosts: Object.keys(grant.hosts).toSorted(),
        profile: grant.profile,
        ...(grant.repos === undefined ? {} : { repos: Object.keys(grant.repos).toSorted() }),
        sets: [
          ...new Set(Object.values(grant.hosts).flatMap(at => at.allow.map(rule => rule.set))),
        ].toSorted(),
      }

const main = (): void => {
  const argv = process.argv.slice(2)
  const socketPath = argv[0]
  if (socketPath === undefined || socketPath === '' || socketPath.startsWith('-')) {
    console.error(`broker: ${usage}`)
    process.exit(64)
  }

  let grants: readonly Grant[] = []
  let bridgePath: string | undefined
  let proxyPath: string | undefined
  let tlsPath: string | undefined
  let tunnelHosts: TunnelScope = []
  let upstreamProxy: UpstreamProxy | undefined
  for (let at = 1; at < argv.length; at += 2) {
    const flag = argv[at]
    const value = argv[at + 1]
    if (value === undefined) {
      console.error(`broker: ${usage}`)
      process.exit(64)
    }
    if (flag === '--grants') {
      const parsed = parseGrants(value)
      if ('message' in parsed) {
        console.error(`broker: ${parsed.message}`)
        process.exit(78)
      }
      grants = parsed.grants
    } else if (flag === '--bridge') {
      bridgePath = value
    } else if (flag === '--proxy') {
      proxyPath = value
    } else if (flag === '--upstream-proxy') {
      const parsed = parseUpstreamProxy(value)
      if ('message' in parsed) {
        console.error(`broker: ${parsed.message}`)
        process.exit(78)
      }
      upstreamProxy = parsed.proxy
    } else if (flag === '--tls') {
      tlsPath = value
    } else if (flag === '--tunnel') {
      const parsed = parseTunnelHosts(value)
      if ('message' in parsed) {
        console.error(`broker: ${parsed.message}`)
        process.exit(78)
      }
      tunnelHosts = parsed.hosts
    } else {
      console.error(`broker: ${usage}`)
      process.exit(64)
    }
  }
  // Together or not at all: a proxy with no bridge would leave the broker's
  // own requests going direct, and a bridge with no proxy has nowhere to go.
  if ((upstreamProxy === undefined) !== (bridgePath === undefined || bridgePath === '')) {
    console.error(`broker: --upstream-proxy and --bridge go together. ${usage}`)
    process.exit(64)
  }

  /**
   * Held in memory for the process's lifetime and nowhere else. systemd put them
   * on a tmpfs it removes when the unit stops; this copy goes when the process
   * does.
   */
  const credentials = new Map<string, string>()
  const directory = process.env['CREDENTIALS_DIRECTORY']
  if (directory !== undefined && directory !== '') {
    for (const name of readdirSync(directory)) {
      credentials.set(name, readFileSync(`${directory}/${name}`, 'utf8'))
    }
  }

  // The TLS listener's own identity, out of the map the grants name
  // credentials from before anything is served.
  const cert = credentials.get(tlsCertificateCredential)
  const key = credentials.get(tlsKeyCredential)
  credentials.delete(tlsCertificateCredential)
  credentials.delete(tlsKeyCredential)
  // The proxy's password, likewise, which no grant may name.
  const proxyPassword = credentials.get(upstreamProxyPasswordCredential)
  credentials.delete(upstreamProxyPasswordCredential)
  if (upstreamProxy?.user !== undefined) {
    const problem =
      proxyPassword === undefined
        ? `was not loaded, and ${proxyUrl(upstreamProxy)} names a user`
        : proxyPasswordProblem(proxyPassword)
    if (problem !== undefined) {
      console.error(`broker: ${upstreamProxyPasswordCredential} ${problem}`)
      process.exit(78)
    }
  }
  if (tlsPath !== undefined && (cert === undefined || key === undefined)) {
    console.error(
      `broker: --tls needs ${tlsCertificateCredential} and ${tlsKeyCredential}, which were not loaded`,
    )
    process.exit(78)
  }

  for (const grant of grants) {
    if (grant.credential === undefined || credentials.has(grant.credential)) continue
    console.error(
      `broker: the ${isModelServerGrant(grant) ? `${grant.name} model-server` : grant.profile} grant needs ${grant.credential}, which was not loaded`,
    )
    process.exit(78)
  }

  // First, since every listener below sends through it.
  const via =
    upstreamProxy === undefined
      ? undefined
      : {
          password: upstreamProxy.user === undefined ? undefined : proxyPassword,
          proxy: upstreamProxy,
        }
  const bridge =
    via === undefined || bridgePath === undefined
      ? undefined
      : serveBridge(bridgePath, tlsNames(grants), via)
  const send = bridge === undefined || bridgePath === undefined ? fetch : throughBridge(bridgePath)

  const ids = requestIds()
  // One for every listener, which the plain one answers the guest with.
  const refusals = recentRefusals()
  const server = serveRequests(socketPath, grants, credentials, send, ids, refusals)

  // Before the tunnel, which hands it connections.
  const answered =
    tlsPath === undefined || cert === undefined || key === undefined
      ? undefined
      : {
          names: tlsNames(grants),
          server: serveTls(
            tlsPath,
            grants,
            credentials,
            { cert, key },
            tunnelHosts,
            send,
            ids,
            refusals,
          ),
          socket: tlsPath,
        }
  if (answered !== undefined) {
    audit({ event: 'tls-listening', names: answered.names, socket: answered.socket })
  }

  if (proxyPath !== undefined && proxyPath !== '') {
    serveTunnel(
      proxyPath,
      tunnelHosts,
      publicDestinations,
      answered,
      tunnelHelloTimeoutMs,
      via,
      refusals,
    )
    audit({ destinations: tunnelHosts, event: 'tunnel-listening', socket: proxyPath })
  }

  // The readiness line, and the one place every credential name appears.
  audit({
    credentials: [...credentials.keys()].toSorted(),
    event: 'listening',
    grants: grants.map(grantFacts),
    ...(upstreamProxy === undefined
      ? {}
      : {
          proxy: proxyUrl(upstreamProxy),
          ...(upstreamProxy.user === undefined ? {} : { proxyUser: upstreamProxy.user }),
        }),
    socket: socketPath,
  })

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void server.stop(true)
      void answered?.server.stop(true)
      bridge?.stop(true)
      process.exit(0)
    })
  }
}

if (import.meta.main) main()
