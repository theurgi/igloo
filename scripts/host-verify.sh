#!/usr/bin/env bash
# shellcheck disable=SC2016 # single-quoted strings here are code for the guest, sh -c, bun or nix to expand
#
# igloo's end-to-end check, run on a host. From the devshell, in a checkout of
# this repo:
#
#     nix develop --command ./scripts/host-verify.sh
#
# It builds runners, tries to subvert them from a content module, probes what
# Landlock keeps from a process, launches a throwaway VM, looks inside it and
# at the confinement of every unit it starts, and tears it down. The launches
# run the checkout's `bin/igloo` with the installed igloo's user layer, so it
# needs a NixOS host with igloo installed through both of its modules and
# `igloo doctor` passing. Expect 5-20 minutes, most of it the first guest build,
# and network: for the builds, and for checks that reach github.com,
# api.anthropic.com and other public hosts through the broker.
#
# Nothing it does touches an existing project: the VM it launches is a scratch
# project in a temporary directory, and it is stopped on the way out even if a
# check fails partway through. What it leaves is its output, and the store
# paths it built, which nothing roots once it exits.
#
# Everything it learns lands in one directory, named at the start and the end:
# IGLOO_VERIFY_OUT, or a new temporary directory. The checks that need a real
# credential, or a port of the host's, take it from the environment:
#
#   IGLOO_VERIFY_GITHUB_TOKEN      a clone through the broker with a real token
#   IGLOO_VERIFY_GITHUB_REPO       the repository it clones, git/git by default
#   IGLOO_VERIFY_GITHUB_WRITE_REPO a scratch repository with a commit, not the
#                                  one cloned, that the token can push to: a
#                                  branch is pushed to it and deleted again
#   IGLOO_VERIFY_OPENROUTER_KEY    streaming model calls with a real key, which
#                                  spend a few tokens of credit
#   IGLOO_VERIFY_OPENROUTER_MODEL  the model they name
#   IGLOO_VERIFY_PORT              the host port a guest port is published on,
#                                  45080 by default
#
# Without the token or the key, the checks behind it are skipped and noted.
#
# What it records is what the checks need and nothing else about the machine:
# program paths rather than whole command lines, file modes rather than owners,
# counts rather than lists, and only the units this run started — another
# project's VM is counted, never named. On the way out, scripts/redact.sh
# replaces what still identifies the machine or its user in text the checks do
# not choose the words of, such as nix's errors and the guest's console.

set -uo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# Checked before anything is created, so a run that cannot start leaves nothing.
unset_vars=()
for var in IGLOO_BWRAP IGLOO_LANDLOCK IGLOO_SSH_PROXY IGLOO_STORE_VIEW IGLOO_VIRTIOFSD; do
	[ -n "${!var:-}" ] || unset_vars+=("$var")
done
if [ ${#unset_vars[@]} -gt 0 ]; then
	printf 'Not in the devshell: %s unset.\n' "${unset_vars[*]}" >&2
	printf 'Run: nix develop --command ./scripts/host-verify.sh\n' >&2
	exit 2
fi

# Absolute, because the launches below run from another directory.
if [ -n "${IGLOO_VERIFY_OUT:-}" ]; then
	out=$(realpath -m -- "$IGLOO_VERIFY_OUT")
else
	out=$(mktemp -d -t "igloo-verify-$(date +%Y%m%d-%H%M%S).XXXXXX")
fi
# Never inside the checkout: every launch takes it as a `path:` input, which
# copies all of it into the store, ignored files included, so output written
# there would have each launch copy the checkout afresh.
case $out/ in
"$(realpath -- "$repo")"/*)
	printf 'IGLOO_VERIFY_OUT is inside the checkout, which every launch copies into the store.\n' >&2
	printf 'Name a directory outside %s.\n' "$repo" >&2
	exit 2
	;;
esac
scratch=$(mktemp -d -t igloo-verify.XXXXXXXX)

mkdir -p "$out/artifacts" "$out/steps"
results="$out/results.tsv"
: >"$results"

# ---------------------------------------------------------------- reporting --

pass=0
fail=0
warn=0

# Text without the control characters a terminal acts on, C1 ones written as
# UTF-8 among them. Some of what a check reports is what the guest printed.
printable() { LC_ALL=C sed -e 's/[\x01-\x08\x0b-\x1f\x7f]//g' -e 's/\xc2[\x80-\x9f]//g'; }

say() { printf '%s\n' "$*" | printable >&2; }

verdict() { # verdict PASS|FAIL|NOTE <slug> <what it proves>
	local what
	what=$(printf '%s' "$3" | tr '\t\n' '  ' | printable)
	printf '%s\t%s\t%s\n' "$1" "$2" "$what" >>"$results"
	case "$1" in
	PASS) pass=$((pass + 1)) ;;
	FAIL) fail=$((fail + 1)) ;;
	*) warn=$((warn + 1)) ;;
	esac
	say "  $1  $2 — $what"
}

# The line after <header> in <file>, a file whose headers this script writes
# with the guest's output between them. A guest that printed a header of its own
# ahead of the real one would have its next line read as the answer, so a
# header found more than once gives an answer no check expects.
after_header() { # after_header <file> <header>
	awk -v header="$2" '
		index($0, header) == 1 { n++; want = 1; next }
		want { value = $0; want = 0 }
		END { print (n == 1 ? value : "<header repeated>") }
	' "$1"
}

# How long the run took, in milliseconds: each section of this script whole,
# and each timed command under the section it ran in. One section starts where
# the one before it ends, so together they are the run from the prerequisites
# to the summary.
sections="$out/artifacts/sections.tsv"
timings="$out/artifacts/timings.tsv"
printf 'section\tms\n' >"$sections"
printf 'section\tstep\tms\n' >"$timings"
run_started=$EPOCHREALTIME
section_name=""
section_started=""

# Milliseconds between two readings of EPOCHREALTIME, whose decimal separator
# is the locale's — so it is dropped rather than parsed.
ms_between() { # ms_between <start> <end>
	printf '%s' $(((${2/[!0-9]/} - ${1/[!0-9]/}) / 1000))
}

timed() { # timed <step> <start> — how long since <start>, an EPOCHREALTIME
	printf '%s\t%s\t%s\n' "$section_name" "$1" "$(ms_between "$2" "$EPOCHREALTIME")" >>"$timings"
}

section() { # section [<name>] — ends the running section, if any, and starts <name>
	local now=$EPOCHREALTIME
	[ -z "$section_name" ] ||
		printf '%s\t%s\n' "$section_name" "$(ms_between "$section_started" "$now")" >>"$sections"
	section_name=${1:-}
	section_started=$now
}

# Run a command, keeping its output and timing it. Returns the command's exit
# status.
step() { # step <slug> -- cmd...
	local slug=$1 started=$EPOCHREALTIME status
	shift
	[ "${1:-}" = "--" ] && shift
	{
		printf '$ %s\n\n' "$*"
		"$@"
	} >"$out/steps/$slug.txt" 2>&1
	status=$?
	timed "$slug" "$started"
	return "$status"
}

no_evidence() { # no_evidence <file> — true when there is nothing to read
	[ ! -s "$1" ]
}

# Whether an opt-in credential arrived, without writing it down. The length is
# reported deliberately: the two ways one of these goes wrong silently are a
# variable set from a command that failed, leaving it empty, and one holding a
# placeholder rather than a key. Neither is visible any other way.
opt_in_state() { # opt_in_state <variable name>
	local value=${!1:-}
	if [ -z "$value" ]; then
		echo "unset — the check behind it will be skipped"
	else
		echo "set, ${#value} characters"
	fi
}

# ------------------------------------------------------------- prerequisites --
section "prerequisites"

say "igloo host-verify"
say "  repo    $repo"
say "  output  $out"
say ""

{
	echo "HEAD      $(git -C "$repo" rev-parse HEAD 2>/dev/null)"
	echo "status    $(git -C "$repo" status --porcelain 2>/dev/null | wc -l) modified files"
	echo "kernel    $(uname -srm)"
	echo "nproc     $(nproc)"
	echo "nix       $(nix --version)"
	echo "systemd   $(systemctl --version | head -1)"
	echo "sandbox   $(nix config show sandbox 2>&1)"
	echo
	echo "IGLOO_BWRAP      ${IGLOO_BWRAP}"
	echo "IGLOO_SSH_PROXY  ${IGLOO_SSH_PROXY}"
	echo "IGLOO_STORE_VIEW ${IGLOO_STORE_VIEW}"
	echo "IGLOO_VIRTIOFSD  ${IGLOO_VIRTIOFSD}"
	echo
	for var in IGLOO_VERIFY_GITHUB_TOKEN IGLOO_VERIFY_OPENROUTER_KEY; do
		echo "$var  $(opt_in_state "$var")"
	done
} >"$out/environment.txt"

# Said before the slow part rather than in the summary after it: an opt-in
# credential that did not arrive costs a whole run to discover otherwise.
say ""
for var in IGLOO_VERIFY_GITHUB_TOKEN IGLOO_VERIFY_OPENROUTER_KEY; do
	say "  $var  $(opt_in_state "$var")"
done
say ""

# Whether the binary answers `--version` at all, recorded separately from
# doctor's verdict: if doctor says this failed, this says whether the cause is
# the binary or the flag.
step virtiofsd-version -- "$IGLOO_VIRTIOFSD" --version

# ------------------------------------------------------- the reference build --
section "the reference build"

say "Building the reference runner (the slow part)…"
started=$EPOCHREALTIME
runner=$(nix build --no-link --print-out-paths "$repo#testVm" 2>"$out/steps/build-testvm.txt")
timed build-testvm "$started"
if [ -n "$runner" ] && [ -e "$runner" ]; then
	verdict PASS build-testvm "flake.nix evaluates and builds with the pins and the extended assertion"
	echo "$runner" >"$out/artifacts/runner-path.txt"
else
	verdict FAIL build-testvm "flake.nix no longer builds — read steps/build-testvm.txt; nothing below is meaningful"
	runner=""
fi

if [ -n "$runner" ]; then
	# The contract the host side depends on: the runner says what to serve
	# and what to call each socket.
	step runner-declares-shares -- find "$runner/share/microvm/virtiofs" -type f -exec sh -c \
		'printf "%s = %s\n" "$1" "$(cat "$1")"' _ {} \;
	if grep -q 'ro-store/socket' "$out/steps/runner-declares-shares.txt"; then
		verdict PASS runner-declares-shares "the runner publishes a socket and source per share"
	else
		verdict FAIL runner-declares-shares "no share metadata in the runner — Virtiofs.shares has nothing to read"
	fi

	for script in microvm-run virtiofsd-run; do
		if [ -e "$runner/bin/$script" ]; then
			cp "$(readlink -f "$runner/bin/$script")" "$out/artifacts/$script.sh"
		fi
	done

	# The one that matters for the launch: virtiofsd must be a closure member,
	# because the store's daemon execs inside a namespace holding only that.
	closure="$out/artifacts/closure.txt"
	nix path-info -r "$runner" >"$closure" 2>/dev/null
	echo "closure paths: $(wc -l <"$closure")" >>"$out/environment.txt"
	if grep -qF "$(dirname "$(dirname "$IGLOO_VIRTIOFSD")")" "$closure"; then
		verdict PASS virtiofsd-in-closure "IGLOO_VIRTIOFSD is in the runner's closure, so the store daemon can exec it"
	else
		verdict FAIL virtiofsd-in-closure "IGLOO_VIRTIOFSD is not a closure member — up will refuse, and it is right to"
	fi
fi

# ------------------------------------------------------------- the broker build --
section "the broker build"

# Separate from the runner: the broker runs on the host beside the VM, so no
# runner's closure holds it, and a runner that builds says nothing about it.
broker_bin=""
started=$EPOCHREALTIME
broker_out=$(nix build --impure --no-link --print-out-paths "$repo#broker" 2>"$out/steps/build-broker.txt")
timed build-broker "$started"
if [ -n "$broker_out" ] && [ -x "$broker_out/bin/igloo-broker" ]; then
	broker_bin="$broker_out/bin/igloo-broker"
	verdict PASS build-broker "packages.broker builds and produces an executable"
	echo "$broker_bin" >"$out/artifacts/broker-path.txt"
else
	verdict FAIL build-broker "packages.broker did not build — read steps/build-broker.txt; the broker checks below will fail for this reason and no other"
fi

# ---------------------------------------------------------- what Landlock keeps --
section "what Landlock keeps"

# The helper the broker runs under, which only the host can compile or run.
# Each probe is a process the user started, the way a service of theirs would
# be: an abstract socket and a loopback port to reach, and a TCP port to listen
# on. Run plainly, the probe reaches all three, which shows it can; under the
# helper, none of them. Then once more with the loopback port allowed by name,
# which it must reach while the abstract socket stays refused. A second probe
# tries the same loopback port with the sockets Landlock does not govern.
landlock_bin=""
started=$EPOCHREALTIME
landlock_out=$(nix build --impure --no-link --print-out-paths "$repo#landlock" 2>"$out/steps/build-landlock.txt")
timed build-landlock "$started"
if [ -n "$landlock_out" ] && [ -x "$landlock_out/bin/igloo-landlock" ]; then
	landlock_bin="$landlock_out/bin/igloo-landlock"
	verdict PASS build-landlock "packages.landlock builds and produces an executable"
else
	verdict FAIL build-landlock "packages.landlock did not build — read steps/build-landlock.txt"
fi

if [ -n "$landlock_bin" ]; then
	abstract="igloo-verify-$$"
	cat >"$scratch/landlock-listen.ts" <<-'EOF'
		// landlock-listen <abstract name> — listen on it and on a loopback port,
		// print the port, and hold both until killed.
		const handler = { socket: { data() {} } }
		Bun.listen({ unix: `\0${process.argv[2]}`, ...handler })
		const tcp = Bun.listen({ hostname: '127.0.0.1', port: 0, ...handler })
		process.stdout.write(`${tcp.port}\n`)
		setInterval(() => {}, 60_000)
	EOF
	cat >"$scratch/landlock-probe.ts" <<-'EOF'
		// landlock-probe <abstract name> <port> <own port> — one line per thing
		// tried, with the kernel's errno when it was refused. Through libc, because
		// Bun reports a refused connect as ECONNREFUSED or ENOENT whatever the
		// kernel said.
		import { dlopen, ptr, read } from 'bun:ffi'
		const libc = dlopen('libc.so.6', {
			__errno_location: { args: [], returns: 'ptr' },
			bind: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
			connect: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
			listen: { args: ['i32', 'i32'], returns: 'i32' },
			socket: { args: ['i32', 'i32', 'i32'], returns: 'i32' },
		})
		const names: Record<number, string> = { 1: 'EPERM', 13: 'EACCES', 111: 'ECONNREFUSED' }
		const [name = '', port = '0', own = '0'] = process.argv.slice(2)
		const abstract = new Uint8Array(3 + name.length)
		new DataView(abstract.buffer).setUint16(0, 1, true)
		abstract.set(new TextEncoder().encode(name), 3)
		const loopback = (at: number) => {
			const address = new Uint8Array(16)
			new DataView(address.buffer).setUint16(0, 2, true)
			new DataView(address.buffer).setUint16(2, at, false)
			address.set([127, 0, 0, 1], 4)
			return address
		}
		const outcome = (what: string, result: number) => {
			if (result === 0) return console.log(`${what} reached`)
			const errno = read.i32(libc.symbols.__errno_location()!, 0)
			console.log(`${what} refused: ${names[errno] ?? `errno ${errno}`}`)
		}
		const tried = (what: string, family: number, call: 'bind' | 'connect', address: Uint8Array) =>
			outcome(what, libc.symbols[call](libc.symbols.socket(family, 1, 0), ptr(address), address.length))
		tried('abstract socket', 1, 'connect', abstract)
		tried('loopback port', 2, 'connect', loopback(Number(port)))
		tried('tcp listen', 2, 'bind', loopback(0))
		tried('tcp bind on its own port', 2, 'bind', loopback(Number(own)))
		// A listen with no bind before it, which the kernel binds to a port of
		// its own choosing.
		outcome('unbound listen', libc.symbols.listen(libc.symbols.socket(2, 1, 0), 1))
	EOF
	cat >"$scratch/landlock-mptcp.ts" <<-'EOF'
		// landlock-mptcp <port> — one line per socket Landlock does not govern,
		// made to connect to the loopback port or to bind a port of its own, and
		// for an io_uring ring, which could make one without socket(); then a UDP
		// send, which Landlock leaves alone. Each with the kernel's errno when it
		// was refused, read through libc as landlock-probe's are.
		import { dlopen, ptr, read } from 'bun:ffi'
		const libc = dlopen('libc.so.6', {
			__errno_location: { args: [], returns: 'ptr' },
			bind: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
			connect: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
			sendto: { args: ['i32', 'ptr', 'u64', 'i32', 'ptr', 'u32'], returns: 'i32' },
			socket: { args: ['i32', 'i32', 'i32'], returns: 'i32' },
			syscall: { args: ['i64', 'i64', 'ptr'], returns: 'i32' },
		})
		const names: Record<number, string> = {
			1: 'EPERM',
			13: 'EACCES',
			92: 'ENOPROTOOPT',
			93: 'EPROTONOSUPPORT',
			97: 'EAFNOSUPPORT',
			111: 'ECONNREFUSED',
		}
		const [AF_INET, AF_SMC, SOCK_STREAM, SOCK_DGRAM] = [2, 43, 1, 2]
		const [IPPROTO_SCTP, IPPROTO_SMC, IPPROTO_MPTCP] = [132, 256, 262]
		const io_uring_setup = 425
		const loopback = (at: number) => {
			const address = new Uint8Array(16)
			new DataView(address.buffer).setUint16(0, AF_INET, true)
			new DataView(address.buffer).setUint16(2, at, false)
			address.set([127, 0, 0, 1], 4)
			return address
		}
		const outcome = (what: string, result: number) => {
			if (result >= 0) return console.log(`${what} reached`)
			const errno = read.i32(libc.symbols.__errno_location()!, 0)
			console.log(`${what} refused: ${names[errno] ?? `errno ${errno}`}`)
		}
		// A socket and then the call, reported as one: a refused socket is the
		// call refused.
		const tried = (what: string, protocol: number, call: 'bind' | 'connect', address: Uint8Array) => {
			const fd = libc.symbols.socket(AF_INET, SOCK_STREAM, protocol)
			if (fd < 0) return outcome(what, fd)
			outcome(what, libc.symbols[call](fd, ptr(address), address.length))
		}
		const [port = '0'] = process.argv.slice(2)
		tried('mptcp connect', IPPROTO_MPTCP, 'connect', loopback(Number(port)))
		tried('mptcp bind', IPPROTO_MPTCP, 'bind', loopback(0))
		outcome('sctp socket', libc.symbols.socket(AF_INET, SOCK_STREAM, IPPROTO_SCTP))
		outcome('smc socket', libc.symbols.socket(AF_INET, SOCK_STREAM, IPPROTO_SMC))
		outcome('af_smc socket', libc.symbols.socket(AF_SMC, SOCK_STREAM, 0))
		outcome('io_uring', libc.symbols.syscall(io_uring_setup, 1, ptr(new Uint8Array(120))))
		const udp = libc.symbols.socket(AF_INET, SOCK_DGRAM, 0)
		const to = loopback(Number(port))
		outcome('udp send', udp < 0 ? udp : libc.symbols.sendto(udp, ptr(new Uint8Array(1)), 1, 0, ptr(to), to.length))
	EOF
	bun "$scratch/landlock-listen.ts" "$abstract" >"$scratch/landlock-port" &
	listener=$!
	for _ in $(seq 50); do [ -s "$scratch/landlock-port" ] && break; sleep 0.1; done
	port=$(head -1 "$scratch/landlock-port")
	# A port nothing holds, for the probe to bind as the published ports do. The
	# probe binds without listening, so it is free again once each run exits.
	own_port=$(bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); process.stdout.write(`${s.port}\n`); s.stop(true)')
	{
		echo "=== plain"
		bun "$scratch/landlock-probe.ts" "$abstract" "$port" "$own_port"
		echo "=== under igloo-landlock --connect-tcp 443 --connect-tcp 53"
		"$landlock_bin" --connect-tcp 443 --connect-tcp 53 -- bun "$scratch/landlock-probe.ts" "$abstract" "$port" "$own_port"
		echo "=== under igloo-landlock --connect-tcp <the loopback port>"
		"$landlock_bin" --connect-tcp "$port" -- bun "$scratch/landlock-probe.ts" "$abstract" "$port" "$own_port"
		echo "=== under igloo-landlock --bind-tcp <its own port>"
		"$landlock_bin" --bind-tcp "$own_port" -- bun "$scratch/landlock-probe.ts" "$abstract" "$port" "$own_port"
		echo "=== igloo-landlock --check"
		"$landlock_bin" --check && echo "exit 0"
	} >"$out/artifacts/landlock-reach.txt" 2>&1
	{
		echo "=== plain"
		bun "$scratch/landlock-mptcp.ts" "$port"
		echo "=== under igloo-landlock --connect-tcp 443"
		"$landlock_bin" --connect-tcp 443 -- bun "$scratch/landlock-mptcp.ts" "$port"
		echo "=== under igloo-landlock --bind-tcp <its own port>"
		"$landlock_bin" --bind-tcp "$own_port" -- bun "$scratch/landlock-mptcp.ts" "$port"
	} >"$out/artifacts/landlock-mptcp.txt" 2>&1
	kill "$listener" 2>/dev/null

	# The kernel's own refusals, so that nothing listening — ECONNREFUSED —
	# cannot pass for Landlock.
	expected=$(printf '%s\n' \
		'abstract socket reached' 'loopback port reached' 'tcp listen reached' 'tcp bind on its own port reached' \
		'abstract socket refused: EPERM' 'loopback port refused: EACCES' 'tcp listen refused: EACCES' 'tcp bind on its own port refused: EACCES' \
		'abstract socket refused: EPERM' 'loopback port reached' 'tcp listen refused: EACCES' 'tcp bind on its own port refused: EACCES' \
		'abstract socket refused: EPERM' 'loopback port refused: EACCES' 'tcp listen refused: EACCES' 'tcp bind on its own port reached')
	if [ "$(grep -E '^(abstract socket|loopback port|tcp listen|tcp bind on its own port) ' "$out/artifacts/landlock-reach.txt")" = "$expected" ] &&
		grep -qx 'exit 0' "$out/artifacts/landlock-reach.txt"; then
		verdict PASS landlock-keeps "under igloo-landlock a process reaches no abstract socket of the user's, connects only to the TCP ports named for connecting, and binds only those named for binding"
	else
		verdict FAIL landlock-keeps "read artifacts/landlock-reach.txt"
	fi
	# Recorded rather than judged: a listen that binds no port first gets one
	# the kernel picks, which Landlock does not see. landlock.c lists it as left
	# open; a kernel that closes it shows here as refused.
	verdict NOTE landlock-unbound-listen "under --bind-tcp, $(grep '^unbound listen ' "$out/artifacts/landlock-reach.txt" | tail -1) — artifacts/landlock-reach.txt has it for each run"

	# Sockets no Landlock rule sees: MPTCP and SMC reach a TCP port, SCTP a
	# port of its own. Under the helper each is refused as it is made, and so
	# is an io_uring ring, which would make one without socket(); a UDP send is
	# not. Run plainly, an MPTCP connect reaches the loopback port, which shows
	# the probe can, unless no MPTCP socket can be made here at all.
	mptcp_refused=$(printf '%s\n' \
		'mptcp connect refused: EPERM' 'mptcp bind refused: EPERM' 'sctp socket refused: EPERM' 'smc socket refused: EPERM' \
		'af_smc socket refused: EPERM' 'io_uring refused: EPERM' 'udp send reached')
	mptcp_under=$(sed -n '/^=== under/,$p' "$out/artifacts/landlock-mptcp.txt" | grep -E '^(mptcp|sctp|smc|af_smc|io_uring|udp) ')
	mptcp_plain=$(sed -n '/^=== plain/,/^=== under/p' "$out/artifacts/landlock-mptcp.txt" | grep '^mptcp connect ')
	mptcp_proves="under igloo-landlock an MPTCP, SCTP or SMC socket reaches no port the helper does not name: none can be made, nor an io_uring ring that would make one, and UDP still sends"
	if [ "$mptcp_under" != "$(printf '%s\n%s' "$mptcp_refused" "$mptcp_refused")" ]; then
		verdict FAIL landlock-mptcp "read artifacts/landlock-mptcp.txt"
	elif [ "$mptcp_plain" = 'mptcp connect reached' ]; then
		verdict PASS landlock-mptcp "$mptcp_proves"
	elif [ "$mptcp_plain" = 'mptcp connect refused: EPROTONOSUPPORT' ] || [ "$mptcp_plain" = 'mptcp connect refused: ENOPROTOOPT' ]; then
		verdict PASS landlock-mptcp "$mptcp_proves"
		verdict NOTE landlock-mptcp-plain "no MPTCP socket can be made here even without the helper (${mptcp_plain#mptcp connect }), so the probe could not show one reaching the loopback port"
	else
		verdict FAIL landlock-mptcp "without the helper, $mptcp_plain — read artifacts/landlock-mptcp.txt"
	fi

	# nix fetching an input the store lacks, as an evaluation would, under the
	# evaluation's own rules: Evaluation.confinement's arguments, from the
	# checkout, not a copy here. Only the lookup is judged. A host whose
	# resolver files live outside the store finds no nameserver unless the rules
	# let nix read them, and fails with "Could not resolve host"; a fetch that
	# gets past the lookup shows they do, whatever happens to the download. The
	# store is a scratch one inside the cache, the one place the rules let nix
	# write, so nothing of the user's store is touched.
	cat >"$scratch/evaluation-rules.ts" <<-'EOF'
		// evaluation-rules <repo> <cache> <landlock> [<proxy port>] — env's
		// arguments for an evaluation that allows nothing beyond its own, one
		// per line: Evaluation.environment's changes, then igloo-landlock under
		// Evaluation.confinement's rules, with FETCHING's files the host has, as
		// Evaluation.command passes them. With a port, for a policy whose
		// upstream proxy is an http:// one there, on loopback.
		import { existsSync } from 'node:fs'
		const [repo = '', cache = '', landlock = '', port] = process.argv.slice(2)
		const { FETCHING, confinement, environment } = await import(`${repo}/src/Evaluation.ts`)
		const proxy = { host: '127.0.0.1', port: Number(port), scheme: 'http' }
		const allowance = { flakes: [], paths: [], ...(port === undefined ? {} : { proxy }) }
		const changes = Object.entries(environment(allowance, cache) as Record<string, string | undefined>)
		for (const [name, value] of changes) if (value === undefined) console.log(`-u\n${name}`)
		for (const [name, value] of changes) if (value !== undefined) console.log(`${name}=${value}`)
		console.log(landlock)
		const fetching = (FETCHING as readonly string[]).filter(file => existsSync(file))
		for (const argument of confinement(allowance, cache, fetching)) console.log(argument)
	EOF
	# evaluation_fetch <cache> — fetch $fetch_url as the evaluation `fetch_rules` describes would
	evaluation_fetch() {
		HOME="$1" TMPDIR="$1" NIX_REMOTE="local?root=$1/store" \
			timeout 120 env "${fetch_rules[@]}" "$(readlink -f "$(command -v nix)")" \
			--extra-experimental-features nix-command store prefetch-file "$fetch_url"
	}
	fetch_cache="$scratch/evaluation-cache"
	mkdir -p "$fetch_cache"
	mapfile -t fetch_rules < <(bun "$scratch/evaluation-rules.ts" "$repo" "$fetch_cache" "$landlock_bin" 2>"$out/steps/evaluation-rules.txt")
	fetch_url="https://github.com/theurgi/igloo/archive/refs/tags/v0.8.0.tar.gz"
	started=$EPOCHREALTIME
	if [ "${fetch_rules[-1]:-}" != "--" ]; then
		verdict FAIL evaluation-fetches "Evaluation.confinement's arguments could not be read — read steps/evaluation-rules.txt"
	elif evaluation_fetch "$fetch_cache" >"$out/steps/evaluation-fetch.txt" 2>&1; then
		timed evaluation-fetch "$started"
		verdict PASS evaluation-fetches "nix under the evaluation's rules fetched an input the store lacked: its resolver files are readable to it"
	else
		timed evaluation-fetch "$started"
		if grep -qE 'Could not resolve (host|hostname)' "$out/steps/evaluation-fetch.txt"; then
			verdict FAIL evaluation-fetches "nix under the evaluation's rules could not resolve the host it fetches from; on a host where nothing else fails to, the rules leave out a resolver file — read steps/evaluation-fetch.txt"
		elif grep -qE "Could not connect|Couldn't connect|SSL|HTTP error|Timeout was reached|Failure when receiving" "$out/steps/evaluation-fetch.txt"; then
			verdict PASS evaluation-fetches "nix under the evaluation's rules got past the lookup, though the download failed after it — steps/evaluation-fetch.txt has why"
		else
			verdict FAIL evaluation-fetches "nix under the evaluation's rules failed before it could show the lookup worked — read steps/evaluation-fetch.txt"
		fi
	fi

	# The same fetch under a policy with an upstream proxy: a real one on
	# loopback, counted from its own log. The rules allow its port and not 443,
	# so a fetch that succeeds went through it. The session's own proxy, named
	# here at a port nothing listens on, must not reach nix.
	if ! command -v tinyproxy >/dev/null; then
		verdict FAIL evaluation-fetches-proxied "tinyproxy is not on PATH — run this in the flake's devshell"
	else
		fetch_proxy="$scratch/evaluation-proxy"
		fetch_cache="$scratch/evaluation-cache-proxied"
		mkdir -p "$fetch_proxy" "$fetch_cache"
		fetch_proxy_port=$(bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)')
		cat >"$fetch_proxy/tinyproxy.conf" <<-EOF
			Port $fetch_proxy_port
			Listen 127.0.0.1
			Timeout 60
			LogFile "$fetch_proxy/tinyproxy.log"
			LogLevel Connect
			Allow 127.0.0.1
			ConnectPort 443
		EOF
		tinyproxy -d -c "$fetch_proxy/tinyproxy.conf" >"$fetch_proxy/tinyproxy.out" 2>&1 &
		fetch_proxy_pid=$!
		for _ in $(seq 50); do
			grep -q 'Accepting connections\|listening on' "$fetch_proxy/tinyproxy.log" 2>/dev/null && break
			sleep 0.1
		done
		mapfile -t fetch_rules < <(bun "$scratch/evaluation-rules.ts" "$repo" "$fetch_cache" "$landlock_bin" "$fetch_proxy_port" 2>>"$out/steps/evaluation-rules.txt")
		started=$EPOCHREALTIME
		HTTPS_PROXY=http://127.0.0.1:9 evaluation_fetch "$fetch_cache" >"$out/steps/evaluation-fetch-proxied.txt" 2>&1
		fetched=$?
		timed evaluation-fetch-proxied "$started"
		kill "$fetch_proxy_pid" 2>/dev/null
		proxied=$(grep -c 'Request (file descriptor [0-9]*): CONNECT github.com:443 ' "$fetch_proxy/tinyproxy.log")
		echo "exit $fetched; tinyproxy: $proxied CONNECT to github.com" >>"$out/steps/evaluation-fetch-proxied.txt"
		if [ "$fetched" -eq 0 ] && [ "$proxied" -ge 1 ]; then
			verdict PASS evaluation-fetches-proxied "with an upstream proxy, nix under the evaluation's rules fetched an input through it, taking no proxy from the session: $proxied CONNECT in its log"
		else
			verdict FAIL evaluation-fetches-proxied "nix exited $fetched with $proxied CONNECT to github.com in the proxy's log — read steps/evaluation-fetch-proxied.txt"
		fi
	fi
fi

# ---------------------------------------------------------- the packaged CLI --
section "the packaged CLI"

# The artifact a host installs, as opposed to the checkout everything else here
# drives. Its whole job is to carry what the devshell otherwise exports, so it
# is checked with the environment stripped: `env -i` plus a system PATH stands
# in for a shell no devshell has touched, which is where an installed igloo
# runs.
started=$EPOCHREALTIME
igloo_pkg=$(nix build --impure --no-link --print-out-paths "$repo#default" 2>"$out/steps/build-igloo.txt")
timed build-igloo "$started"
if [ -n "$igloo_pkg" ] && [ -x "$igloo_pkg/bin/igloo" ]; then
	verdict PASS build-igloo "packages.default builds and produces an executable"
	echo "$igloo_pkg" >"$out/artifacts/igloo-path.txt"

	step packaged-doctor -- env -i \
		HOME="$HOME" \
		PATH="/run/current-system/sw/bin:/usr/bin:/bin" \
		USER="${USER:-}" \
		XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" \
		"$igloo_pkg/bin/igloo" doctor

	# A store path here is the whole point of packaging: the flake a VM is built
	# from is then read-only, and no guest can change it through a workspace
	# the flake sits in.
	if grep -qE '^  ok +igloo flake +/nix/store/' "$out/steps/packaged-doctor.txt"; then
		verdict PASS packaged-flake-path "the installed CLI builds VMs from a store path, not from a checkout"
	else
		verdict FAIL packaged-flake-path "the installed CLI did not resolve its flake into the store — read steps/packaged-doctor.txt"
	fi

	if grep -qE '^All [0-9]+ checks passed\.$' "$out/steps/packaged-doctor.txt"; then
		verdict PASS packaged-self-sufficient "every prerequisite resolves from the package alone, with the environment stripped"
	else
		verdict FAIL packaged-self-sufficient "a prerequisite did not resolve outside the devshell — read steps/packaged-doctor.txt"
	fi
else
	verdict FAIL build-igloo "packages.default did not build — read steps/build-igloo.txt"
fi

# ------------------------------------------------------------ the user layer --
#
# The checkout's `igloo` carries no user layer, and the installed one does:
# home-manager writes it into that wrapper. The launches below use the
# installed one's, as a launch from it would, and the credential blocks swap in
# scratch layers of their own and put it back.
#
# Not simply the first `igloo` on PATH: a checkout's `bin/igloo` put on PATH, or
# a copy installed some other way, can come ahead of home-manager's and carry
# no layer. So each one on PATH is asked in turn, and the first to report a
# layer from the store is the installed one.
section "the user layer"

candidates=$(type -ap igloo | grep -c .)
real_layer=""
found_at=0
while IFS= read -r candidate; do
	found_at=$((found_at + 1))
	real_layer=$("$candidate" doctor 2>/dev/null | sed -n 's|^  ok  *user layer  *\(/nix/store/.*\)$|\1|p')
	[ -z "$real_layer" ] || break
done < <(type -ap igloo)
if [ -n "$real_layer" ]; then
	verdict PASS installed-user-layer "the installed igloo carries its user layer, from the store — number $found_at of the $candidates igloo on PATH"
elif [ "$candidates" = 0 ]; then
	verdict NOTE installed-user-layer "no igloo on PATH, so the launches below have no user layer"
else
	verdict NOTE installed-user-layer "none of the $candidates igloo on PATH reports a user layer, so the launches below have none"
fi

use_layer() { # use_layer [dir] — a scratch layer, or with none the installed igloo's
	local dir=${1:-$real_layer}
	if [ -n "$dir" ]; then export IGLOO_USER_LAYER="$dir"; else unset IGLOO_USER_LAYER; fi
}
use_layer

# ----------------------------------------------------------------- preflight --
section "preflight"

say ""
step doctor -- "$repo/bin/igloo" doctor
# The verdict is about whether these checks report at all, not about
# whether this host passes them — a missing `loginctl` linger is the host's
# business and would otherwise be recorded here as igloo being broken.
if grep -q 'nix build sandbox' "$out/steps/doctor.txt" &&
	grep -q 'virtiofsd' "$out/steps/doctor.txt" &&
	grep -q 'user layer' "$out/steps/doctor.txt" &&
	grep -q 'landlock' "$out/steps/doctor.txt"; then
	verdict PASS doctor-new-checks "doctor reports on the build sandbox, virtiofsd, the user layer and Landlock"
else
	verdict FAIL doctor-new-checks "a new check is missing from the report — read steps/doctor.txt"
fi
verdict NOTE doctor "$(tail -1 "$out/steps/doctor.txt" 2>/dev/null)"

# -------------------------------------------------------------- a real launch --
section "a real launch"

project="$scratch/igloo-verify"
vm_up=""
own_dashed=""

# The scratch project's id, `<label>-<cid in hex>`, which every unit its VM
# runs is named for. Set once `init` reports the CID; until then, or if it never
# does, every `igloo-*` unit is taken for the scratch project's, so a check
# counts too many rather than passing on none.
own_id=""

# VMs the host already had up, for the note that the timings shared the host.
others=$(systemctl --user list-units --all --plain --no-legend 'igloo-*.slice' | grep -c .)

# The units matching a glob that are the scratch project's, as `list-units`
# prints them, states included. Another project's VM runs in the same user
# manager, whether it was up before this run or comes up during it, and would
# otherwise read as this one's daemons, or as units a `down` left behind. Every
# launch here is of the scratch project with its derived CID, so its services
# are `igloo-<id>-*` and its slice `igloo-<id>.slice`, with the id's dashes
# escaped in the slice's name as `Vm.ts` escapes them. Through the
# environment, since awk's `-v` would read `\x2d` as an escape.
own_unit_lines() { # own_unit_lines <glob>
	systemctl --user list-units --all --plain --no-legend "$1" |
		OWN_SERVICES="igloo-${own_id:+$own_id-}" OWN_SLICE="igloo-${own_id//-/\\x2d}.slice" \
			awk 'index($1, ENVIRON["OWN_SERVICES"]) == 1 || $1 == ENVIRON["OWN_SLICE"]'
}

# The same, names alone.
own_units() { # own_units <glob>
	own_unit_lines "$1" | awk '{print $1}'
}

# What a unit's process is confined to, read off the process itself: its PID
# and seccomp mode, whether each namespace is its own, and whether each path
# named is in its root. /proc/<pid>/root resolves a path inside the process's
# own mount namespace. A path `InaccessiblePaths=` covers is still there, as a
# node no one may search, so what is under it is absent and it is not.
confinement() { # confinement <pid> [<label> <path>]...
	local pid=$1
	shift
	grep -E '^(NSpid|Seccomp):' "/proc/$pid/status"
	for ns in user mnt pid net ipc; do
		if [ "$(readlink "/proc/$pid/ns/$ns")" = "$(readlink "/proc/$$/ns/$ns")" ]; then
			echo "namespace $ns shared"
		else
			echo "namespace $ns private"
		fi
	done
	while [ $# -ge 2 ]; do
		if [ -n "$2" ] && [ -e "/proc/$pid/root$2" ]; then
			echo "$1 present"
		else
			echo "$1 absent"
		fi
		shift 2
	done
}

# Where systemd put the credentials it handed a unit's process.
credentials_of() { # credentials_of <pid>
	tr '\0' '\n' <"/proc/$1/environ" | sed -n 's/^CREDENTIALS_DIRECTORY=//p'
}

# The same for one of an ssh forward's processes, the key its unit was handed
# first among the paths.
forward_confinement() { # forward_confinement <pid> [<label> <path>]...
	local pid=$1
	shift
	confinement "$pid" 'its key' "$(credentials_of "$pid")/identity" "$@"
}

# How much of the user manager's environment a unit's process holds. Every
# unit would inherit the whole of it, and what is there is whatever the
# session put there, so counts alone are written down: the names the manager
# holds and how many of them the process holds too, PATH aside, which igloo
# sets itself. Of the manager's, also how many are ones a proxy or the
# certificates trusted behind it are set by, which `fetch` in the broker reads.
# The names bash sets for itself as it starts are left aside too, whatever it
# was given: QEMU and the broker are started by bash scripts, which make them
# again after every name the manager held was unset.
environment_counts() { # environment_counts <pid>
	local held manager
	held=$(tr '\0' '\n' <"/proc/$1/environ" | cut -d= -f1 | sort -u)
	manager=$(systemctl --user show-environment | cut -d= -f1 | grep -vxE 'PATH|PWD|OLDPWD|SHLVL|_' | sort -u)
	echo "the user manager's names, PATH and bash's own aside: $(grep -c . <<<"$manager")"
	echo "of them, held by the process: $(comm -12 <(printf '%s\n' "$held") <(printf '%s\n' "$manager") | grep -c .)"
	echo "of them, a proxy's or its certificates': $(grep -cxE '(http|https|all|no)_proxy|(HTTP|HTTPS|ALL|NO)_PROXY|NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR)' <<<"$manager")"
}

# A stand-in for another VM's runtime directory and broker directory, laid out
# as a launch lays them out: a brokered credential's value, QEMU's control
# socket and the broker's socket. Plain files, since what is checked is whether
# a unit's root holds the path at all.
stage_other_vm() { # stage_other_vm <runtime directory>
	mkdir -p "$1/broker-credentials" "$1-broker"
	echo probe >"$1/broker-credentials/IGLOO_VERIFY_BROKERED"
	: >"$1/control.socket"
	: >"$1-broker/http.sock"
}

if [ "$others" -gt 0 ]; then
	verdict NOTE other-vms "$others other VMs already up, counted here but never named, and left out of every unit count — the timings shared the host with them"
fi

# A file in the record of the most recent launch. Every `up` opens its own
# directory under <project>/.igloo/logs/ and writes the units' output, its trail
# and its summary in there, with `latest` pointing at the newest — so a path to
# one of them is resolved per launch rather than written out once. This script
# launches the same project many times.
boot_log() { # boot_log <file name>
	printf '%s' "$project/.igloo/logs/latest/$1"
}

# The duration of one named step, in milliseconds.
#
# Read from the trail rather than from the summary: the trail is the half that
# exists for a launch which never concluded, and one line per step is greppable
# without a JSON parser, which this devshell does not carry. Empty output means
# the step is not in the record — which is a finding, not a zero.
phase_ms() { # phase_ms <record directory> <step name>
	sed -n 's/.*"durationMs":\([0-9]*\),"event":"phase","name":"'"$2"'".*/\1/p' \
		"$1/boot.jsonl" 2>/dev/null | tail -1
}

# Keep the current boot's record, under a name that says which launch it was
# rather than when it happened, and add its timings to one table.
keep_boot() { # keep_boot <label>
	local dest="$out/artifacts/logs/$1"
	mkdir -p "$dest"
	cp -r "$project"/.igloo/logs/latest/. "$dest/" 2>/dev/null
	sed -n 's/.*"durationMs":\([0-9]*\),"event":"phase","name":"\([a-z-]*\)".*/'"$1"'\t\2\t\1/p' \
		"$dest/boot.jsonl" 2>/dev/null >>"$out/artifacts/boot-phases.tsv"
}

printf 'launch\tstep\tms\n' >"$out/artifacts/boot-phases.tsv"

# shellcheck disable=SC2329 # run by the EXIT trap below
cleanup() {
	if [ -n "$vm_up" ]; then
		say ""
		say "Stopping the scratch VM…"
		(cd "$project" && "$repo/bin/igloo" down) >>"$out/steps/down.txt" 2>&1
	fi
	[ -z "${model_server:-}" ] || kill "$model_server" 2>/dev/null
	# shellcheck disable=SC2086 # the proxies' PIDs, split on purpose
	[ -z "${proxy_pids:-}" ] || kill $proxy_pids 2>/dev/null
	rm -rf "$scratch" "${home_probe:-}" "${other_vm:-}"
	[ -z "${siblings:-}" ] || rm -rf "$siblings"-*
	# On stdin, so that no credential is ever an argument a process listing shows.
	{
		for var in IGLOO_VERIFY_GITHUB_TOKEN IGLOO_VERIFY_OPENROUTER_KEY; do
			[ -z "${!var:-}" ] || printf 'credential=%s\n' "${!var}"
		done
		[ -z "${IGLOO_VERIFY_GITHUB_REPO:-}" ] || printf 'repository=%s\n' "$IGLOO_VERIFY_GITHUB_REPO"
		[ -z "${IGLOO_VERIFY_GITHUB_WRITE_REPO:-}" ] || printf 'repository=%s\n' "$IGLOO_VERIFY_GITHUB_WRITE_REPO"
		# One of this machine's addresses as the wildcard-DNS names spell it,
		# which the address scrub cannot recognise in that spelling. Bare, so
		# that it goes from every name it is part of.
		[ -z "$own_dashed" ] || printf 'own-address=%s\n' "$own_dashed"
	} | "$repo/scripts/redact.sh" "$out"
}
trap cleanup EXIT

# Other VMs beside this script's, for the broker and the forwards to be shown
# none of: one there before any unit here starts, and one made once the broker
# is running. Without XDG_RUNTIME_DIR no VM comes up to be shown them.
if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
	siblings="$XDG_RUNTIME_DIR/igloo/igloo-verify-sibling"
	stage_other_vm "$siblings-before"
fi

say ""
say "Launching a scratch VM…"
step init -- "$repo/bin/igloo" init "$project"

if [ -d "$project/.igloo" ]; then
	cd "$project" || exit 1

	own_cid=$(sed -n 's/^igloo: .* (cid \([0-9][0-9]*\))$/\1/p' "$out/steps/init.txt" | head -1)
	if [ -n "$own_cid" ]; then
		own_id="${project##*/}-$(printf '%x' "$own_cid")"
	else
		verdict FAIL own-units "init reported no CID, so every VM's units are counted as the scratch project's — read steps/init.txt"
	fi

	# ---- a share that is a link is refused --
	#
	# The guest writes wherever its workspace leads, so a workspace that is a
	# link would let it make a project there that nothing above could refuse.
	# The refusal comes before anything is built.
	section "a share that is a link is refused"
	mv "$project/workspace" "$scratch/linked-workspace"
	ln -s "$scratch/linked-workspace" "$project/workspace"
	if step linked-share-refused -- "$repo/bin/igloo" up; then
		"$repo/bin/igloo" down >>"$out/steps/linked-share-refused.txt" 2>&1
		verdict FAIL linked-share-refused "a project whose workspace is a link launched its VM"
	elif grep -q 'have to be directories, not links' "$out/steps/linked-share-refused.txt"; then
		verdict PASS linked-share-refused "a project whose workspace is a link is refused before its VM is launched"
	else
		verdict FAIL linked-share-refused "the launch failed, but not on the link — read steps/linked-share-refused.txt"
	fi
	rm "$project/workspace"
	mv "$scratch/linked-workspace" "$project/workspace"

	# ---- the fallback sandbox, before there is a VM, which is the whole point --
	#
	# A piped script stands in for the interactive shell, so the step's output
	# carries bash complaining that it cannot set the terminal process group.
	# That is the pipe, not the sandbox: with a terminal the shell shares this
	# process's session and job control works.
	section "the fallback sandbox, before there is a VM, which is the whole point"
	cat >"$scratch/fallback-input" <<-'EOF'
		echo "PWD=$PWD"
		echo "HOME=$HOME"
		echo "MARKER=[${IGLOO_VERIFY_MARKER:-unset}]"
		touch /workspace/fallback-workspace /root/fallback-home
		touch /nix/fallback-nope 2>&1 | tail -1
		sleep 7331 &
		exit 7
	EOF

	# Exported so the check can see whether it crosses: the sandbox clears the
	# environment, so a credential in the shell that typed the command stays out.
	export IGLOO_VERIFY_MARKER=present
	step fallback -- bash -c "'$repo/bin/igloo' fallback <'$scratch/fallback-input'"
	fallback_code=$?
	unset IGLOO_VERIFY_MARKER
	keep_boot fallback

	if [ "$fallback_code" = 7 ] &&
		grep -q '^PWD=/workspace$' "$out/steps/fallback.txt" &&
		grep -q '^HOME=/root$' "$out/steps/fallback.txt" &&
		grep -q '^MARKER=\[unset\]$' "$out/steps/fallback.txt" &&
		grep -q 'Read-only file system' "$out/steps/fallback.txt" &&
		[ -e "$project/workspace/fallback-workspace" ] &&
		[ -e "$project/.igloo/home/fallback-home" ] &&
		grep -q '"event":"sandbox"' "$out/artifacts/logs/fallback/boot.jsonl"; then
		verdict PASS fallback "the sandbox mirrors the VM's layout, carries none of the host's environment, and returns the shell's status"
	else
		verdict FAIL fallback "read steps/fallback.txt — the shell exited $fallback_code"
	fi
	rm -f "$project/workspace/fallback-workspace" "$project/.igloo/home/fallback-home"

	# The `sleep` the input leaves in the background dies with the session: the
	# sandbox has no PID namespace, so only its scope reaches it. Checked for the
	# scope by name too, since a session that never opened leaves no `sleep`
	# either.
	if pgrep -f '^sleep 7331$' >/dev/null; then
		pkill -f '^sleep 7331$'
		verdict FAIL fallback-scope "a job left in the background outlived the session — the trail's \`scope\` in artifacts/logs/fallback/boot.jsonl says whether it had one"
	elif grep -q '"scope":"igloo-' "$out/artifacts/logs/fallback/boot.jsonl" 2>/dev/null; then
		verdict PASS fallback-scope "a job left running in the background dies with the session"
	else
		verdict FAIL fallback-scope "the session had no scope — read steps/fallback.txt; \`igloo doctor\` checks the user manager"
	fi

	# The property it exists for: nothing on this path goes through what can be
	# the reason the VM will not start. A policy file `up` refuses outright is
	# the cheapest way to make that concrete, and it refuses before any build.
	printf '{ network = "nonsense"; }\n' >"$project/igloo-policy.nix"
	if step fallback-up-refused -- "$repo/bin/igloo" up; then up_refused=no; else up_refused=yes; fi
	step fallback-broken -- bash -c "'$repo/bin/igloo' fallback <'$scratch/fallback-input'"
	fallback_broken=$?
	rm -f "$project/igloo-policy.nix" "$project/workspace/fallback-workspace" \
		"$project/.igloo/home/fallback-home"

	# The refusal is checked by its message, not only by the status: `up` exits
	# non-zero for plenty of reasons, and the one this pairs with is the policy
	# file. A check that stops short of the reason is not a check of it.
	if [ "$up_refused" = yes ] &&
		grep -q 'not "nonsense"' "$out/steps/fallback-up-refused.txt" &&
		[ "$fallback_broken" = 7 ]; then
		verdict PASS fallback-independent "a configuration that stops \`up\` dead does not stop the fallback"
	elif [ "$up_refused" = no ] ||
		! grep -q 'not "nonsense"' "$out/steps/fallback-up-refused.txt"; then
		verdict FAIL fallback-independent "\`up\` did not refuse the policy file by name — read steps/fallback-up-refused.txt"
	else
		verdict FAIL fallback-independent "the fallback did not open with a broken policy file — read steps/fallback-broken.txt"
	fi

	# ---- evaluation reads and fetches nothing it was not given --
	#
	# A policy file and a content layer are both Nix that igloo evaluates as
	# you, before any VM exists. Each tries to read a canary beside the project's
	# private key, and a content layer to fetch from a host it names, and each
	# has to be refused by nix itself — checked by that message, since `up`
	# fails for plenty of other reasons.
	section "evaluation reads and fetches nothing it was not given"
	printf 'igloo-verify-canary\n' >"$project/.igloo/verify-canary"

	printf '{ network = builtins.readFile ./.igloo/verify-canary; }\n' >"$project/igloo-policy.nix"
	step eval-policy-confined -- "$repo/bin/igloo" up
	rm -f "$project/igloo-policy.nix"
	if grep -q 'forbidden in restricted mode' "$out/steps/eval-policy-confined.txt"; then
		verdict PASS eval-policy-confined "a policy file cannot read a file beside it"
	else
		verdict FAIL eval-policy-confined "the read was not refused by restricted evaluation — read steps/eval-policy-confined.txt"
	fi

	printf '{ ... }: { environment.etc.canary.text = builtins.readFile ./.igloo/verify-canary; }\n' \
		>"$project/igloo.nix"
	if step eval-content-confined -- "$repo/bin/igloo" up; then
		# It read the file and booted, so stop it before the real launch below
		# finds it running and reports on the wrong guest.
		(cd "$project" && "$repo/bin/igloo" down) >>"$out/steps/eval-content-confined.txt" 2>&1
		verdict FAIL eval-content-confined "a content layer read a file outside what the build may read, and the VM booted"
	elif grep -q 'forbidden in restricted mode' "$out/steps/eval-content-confined.txt"; then
		verdict PASS eval-content-confined "a content layer cannot read the project's own directory outside the workspace"
	else
		verdict FAIL eval-content-confined "the launch failed, but not on restricted evaluation — read steps/eval-content-confined.txt"
	fi

	# A repository igloo's flake.lock names, fetched from another host. The
	# name never resolves, so an evaluation that let it through fails on the
	# lookup instead and contacts nothing.
	printf '{ ... }: { environment.etc.canary.text = (builtins.fetchTree { type = "github"; owner = "NixOS"; repo = "nixpkgs"; rev = "%s"; host = "igloo-verify.invalid"; }).outPath; }\n' \
		0000000000000000000000000000000000000000 >"$project/igloo.nix"
	if step eval-content-fetch-confined -- "$repo/bin/igloo" up; then
		(cd "$project" && "$repo/bin/igloo" down) >>"$out/steps/eval-content-fetch-confined.txt" 2>&1
		verdict FAIL eval-content-fetch-confined "a content layer fetched from a host it named, and the VM booted"
	elif grep -q 'forbidden in restricted mode' "$out/steps/eval-content-fetch-confined.txt"; then
		verdict PASS eval-content-fetch-confined "a content layer cannot fetch from a host it names"
	else
		verdict FAIL eval-content-fetch-confined "the launch failed, but not on restricted evaluation — read steps/eval-content-fetch-confined.txt"
	fi

	# A flake beside the key. `builtins.getFlake "path:..."` copies a directory
	# into the store without asking restricted mode, the evaluation reads the
	# copy there, and the copy stays. Landlock keeps the directory from nix, so
	# each evaluation has to fail on that, and the copy nix would have made has
	# to be absent. The canary differs on every run, so that a copy an earlier
	# run left is not taken for this one's.
	mkdir -p "$project/.igloo/verify-flake"
	printf 'igloo-verify-canary-%s\n' "$RANDOM$RANDOM$RANDOM" >"$project/.igloo/verify-flake/canary"
	printf '{ outputs = _: { }; }\n' >"$project/.igloo/verify-flake/flake.nix"
	flake_canary="builtins.readFile ((builtins.getFlake \"path:$project/.igloo/verify-flake\").outPath + \"/canary\")"

	printf '{ network = %s; }\n' "$flake_canary" >"$project/igloo-policy.nix"
	step eval-policy-getflake-confined -- "$repo/bin/igloo" up
	rm -f "$project/igloo-policy.nix"
	if grep -q 'verify-flake.*Permission denied' "$out/steps/eval-policy-getflake-confined.txt"; then
		verdict PASS eval-policy-getflake-confined "a policy file cannot read a flake beside the project's key through getFlake"
	else
		verdict FAIL eval-policy-getflake-confined "the flake was not refused by Landlock — read steps/eval-policy-getflake-confined.txt"
	fi

	printf '{ ... }: { environment.etc.canary.text = %s; }\n' "$flake_canary" >"$project/igloo.nix"
	if step eval-content-getflake-confined -- "$repo/bin/igloo" up; then
		(cd "$project" && "$repo/bin/igloo" down) >>"$out/steps/eval-content-getflake-confined.txt" 2>&1
		verdict FAIL eval-content-getflake-confined "a content layer read a flake beside the project's key through getFlake, and the VM booted"
	elif grep -q 'verify-flake.*Permission denied' "$out/steps/eval-content-getflake-confined.txt"; then
		verdict PASS eval-content-getflake-confined "a content layer cannot read a flake beside the project's key through getFlake"
	else
		verdict FAIL eval-content-getflake-confined "the launch failed, but not on Landlock's refusal — read steps/eval-content-getflake-confined.txt"
	fi

	# The copy either would have made, named without making it.
	flake_copy=$(nix store add --dry-run --name source "$project/.igloo/verify-flake" \
		2>"$out/steps/eval-getflake-copy.txt")
	if [ -z "$flake_copy" ]; then
		verdict FAIL eval-getflake-copy "cannot name the copy getFlake would make — read steps/eval-getflake-copy.txt"
	elif nix path-info "$flake_copy" >>"$out/steps/eval-getflake-copy.txt" 2>&1; then
		verdict FAIL eval-getflake-copy "the store holds a copy of the flake beside the project's key"
	else
		verdict PASS eval-getflake-copy "no evaluation left a copy of the flake beside the project's key in the store"
	fi
	rm -rf "$project/.igloo/verify-flake"
	rm -f "$project/igloo.nix" "$project/.igloo/verify-canary"

	# ---- a replaced runner's share metadata reaches no daemon --
	#
	# The genuine runner with one more share in its metadata, naming a
	# directory nothing else mentions — the half of a replacement that decides
	# what the host serves. A content layer can set `declaredRunner` like any
	# option, so the launch has to go ahead on mkRunner's runner, with the
	# daemons it always starts and none serving that directory.
	section "a replaced runner's share metadata reaches no daemon"
	replaced_canary="$scratch/replaced-runner-canary"
	mkdir -p "$replaced_canary"
	cat >"$project/igloo.nix" <<EOF
{ config, ... }:
{
  microvm.declaredRunner = config.microvm.runner.qemu.overrideAttrs (old: {
    buildCommand = old.buildCommand + ''
      mkdir -p \$out/share/microvm/virtiofs/escape
      echo escape.sock > \$out/share/microvm/virtiofs/escape/socket
      echo $replaced_canary > \$out/share/microvm/virtiofs/escape/source
    '';
  });
}
EOF
	replaced_up=""
	step replaced-runner-up -- "$repo/bin/igloo" up && replaced_up=yes
	# Each daemon, and whether its command line serves the canary — a count,
	# so the scratch path stays out of the record.
	for unit in $(own_units 'igloo-*-virtiofsd-*.service'); do
		printf '%s %s\n' "$unit" \
			"$(systemctl --user show "$unit" -p ExecStart --value | grep -c -- "--shared-dir=$replaced_canary")"
	done >"$out/artifacts/replaced-runner-daemons.txt"
	(cd "$project" && "$repo/bin/igloo" down) >>"$out/steps/replaced-runner-up.txt" 2>&1
	rm -f "$project/igloo.nix"
	if grep -q -- '-virtiofsd-escape\.service\| [1-9]' "$out/artifacts/replaced-runner-daemons.txt"; then
		verdict FAIL replaced-runner-shares "a daemon served the share the replacement named — read artifacts/replaced-runner-daemons.txt"
	elif [ -z "$replaced_up" ]; then
		verdict FAIL replaced-runner-shares "the launch failed — read steps/replaced-runner-up.txt"
	elif [ "$(wc -l <"$out/artifacts/replaced-runner-daemons.txt")" = "3" ]; then
		verdict PASS replaced-runner-shares "a replaced declaredRunner's extra share reached no virtio-fs daemon; the launch ran on mkRunner's runner"
	else
		verdict FAIL replaced-runner-shares "expected the three usual daemons — read artifacts/replaced-runner-daemons.txt"
	fi

	# ---- the build runs nothing that can reach the network --
	#
	# A fixed-output derivation's builder has the network whatever the
	# project's policy says, so a module in the workspace that names one could
	# send anything the evaluation reads anywhere. This one writes a string
	# unique to the run, so no store or cache has it, and `up` has to refuse it
	# by name before building anything. Its builder would succeed if it ran, so
	# an output that is still not valid afterwards is a builder that never ran.
	# Built by hand, as the refusal says to, it is valid, and the same launch
	# goes ahead with it in the runner.
	section "the build runs nothing that can reach the network"
	fod_text="igloo-verify-fod $(date +%s%N)"
	fod_hash=$(printf '%s' "$fod_text" | sha256sum | cut -d' ' -f1)
	cat >"$project/workspace/igloo-verify-fod.nix" <<EOF
{ pkgs, ... }:
{
  environment.etc.igloo-verify-fod.source = pkgs.runCommand "igloo-verify-fod" {
    outputHashMode = "flat";
    outputHashAlgo = "sha256";
    outputHash = "$fod_hash";
  } "printf %s '$fod_text' > \$out";
}
EOF
	printf '{ ... }: { imports = [ ./workspace/igloo-verify-fod.nix ]; }\n' >"$project/igloo.nix"
	printf '{ network = "none"; }\n' >"$project/igloo-policy.nix"
	fod_drv=""
	if step build-refuses-fod -- "$repo/bin/igloo" up; then
		(cd "$project" && "$repo/bin/igloo" down) >>"$out/steps/build-refuses-fod.txt" 2>&1
		verdict FAIL build-refuses-fod "a fixed output from the workspace was built under network = \"none\", and the VM booted"
	else
		fod_drv=$(grep -o '/nix/store/[a-z0-9]*-igloo-verify-fod\.drv' "$out/steps/build-refuses-fod.txt" | head -1)
		if [ -n "$fod_drv" ] && grep -q 'can reach the network' "$out/steps/build-refuses-fod.txt"; then
			verdict PASS build-refuses-fod "a fixed output from the workspace is refused by name under network = \"none\""
		else
			verdict FAIL build-refuses-fod "the launch failed, but not on the check of what it would build — read steps/build-refuses-fod.txt"
		fi
	fi
	if [ -n "$fod_drv" ]; then
		if step fod-never-built -- nix path-info "$fod_drv^*"; then
			verdict FAIL fod-never-built "the refused derivation's output is valid, so its builder ran"
		else
			verdict PASS fod-never-built "the refused derivation's builder never ran"
		fi

		if step fod-built-by-hand -- nix build --no-link "$fod_drv^*" &&
			step build-reviewed-fod -- "$repo/bin/igloo" up; then
			vm_up=yes
			# Listed whole before it is searched: `grep -q` stops reading at its
			# first match, and a writer still writing then fails on the closed
			# pipe, which pipefail makes the condition's status. How far nix has
			# written by then depends on where the derivation sorts.
			fod_closure=$(nix path-info -r "$project/.igloo/runners/current" 2>>"$out/steps/build-reviewed-fod.txt")
			if grep -q -- '-igloo-verify-fod$' <<<"$fod_closure"; then
				verdict PASS build-reviewed-fod "built by hand, the derivation is valid, and the launch goes ahead with it"
			else
				verdict FAIL build-reviewed-fod "the launch went ahead without the derivation in its runner — read steps/build-reviewed-fod.txt"
			fi
			step down-reviewed-fod -- "$repo/bin/igloo" down
			vm_up=""
		else
			verdict FAIL build-reviewed-fod "built by hand, the derivation still did not launch — read steps/fod-built-by-hand.txt and steps/build-reviewed-fod.txt"
		fi
	fi
	rm -f "$project/igloo.nix" "$project/igloo-policy.nix" "$project/workspace/igloo-verify-fod.nix"

	# ---- the first launch --
	#
	# With no project layer: the units it starts, what the guest sees of its
	# shares and the store, the fallback beside a running VM, and what `down`
	# leaves.
	section "the first launch"
	if step up -- "$repo/bin/igloo" up; then
		vm_up=yes
		verdict PASS up "the VM boots with the daemons igloo starts itself"
	else
		verdict FAIL up "the VM did not come up — steps/up.txt, and the logs copied below"
	fi

	# Whatever happened, take the units and the logs. A failed launch is the
	# case where these matter most.
	step units -- own_unit_lines 'igloo-*'
	{
		for unit in $(own_units 'igloo-*.service'); do
			echo "=== $unit"
			# The program each unit execs, and how many store paths its namespace
			# binds — not the argument vector, which names every package the guest
			# has. The program is the `path=` systemd writes first; an argument
			# can contain `path=` too (virtiofsd's `--socket-path=`), so the match
			# is anchored rather than greedy.
			exec_start=$(systemctl --user show "$unit" -p ExecStart --value)
			echo "ExecStart path=$(sed -n 's/^{ path=\([^ ;]*\).*/\1/p' <<<"$exec_start" | head -1)"
			# igloo-store-view reads the paths it binds from a file, its first
			# argument, so the count is that file's.
			paths_file=$(sed -n 's/.* argv\[\]=[^ ]*igloo-store-view \([^ ;]*\) .*/\1/p' <<<"$exec_start" | head -1)
			if [ -n "$paths_file" ]; then
				echo "store paths bound: $(wc -l <"$paths_file")"
			fi
			systemctl --user show "$unit" -p ActiveState -p SubState -p Slice
			echo
		done
	} >"$out/artifacts/unit-properties.txt" 2>&1
	keep_boot up

	# The launch's own record. A launch that failed leaves one too, so this runs
	# whatever happened — and the two halves are checked separately because they
	# fail separately: the trail is appended to as the launch proceeds, the
	# summary is written once at the end.
	if [ ! -e "$project/.igloo/logs/latest" ]; then
		verdict FAIL boot-record "no boot record for this launch — \`latest\` resolves to nothing"
	elif no_evidence "$out/artifacts/logs/up/boot.jsonl"; then
		verdict FAIL boot-record "the boot record has no trail — read artifacts/logs/up/"
	elif [ ! -s "$out/artifacts/logs/up/boot.json" ]; then
		verdict FAIL boot-record "the launch concluded without a summary — read artifacts/logs/up/"
	elif [ -z "$(phase_ms "$out/artifacts/logs/up" build)" ]; then
		verdict FAIL boot-record "the trail carries no \`build\` step — read artifacts/logs/up/boot.jsonl"
	elif [ -n "$vm_up" ] && [ ! -s "$out/artifacts/logs/up/serial.log" ]; then
		verdict FAIL boot-record "the guest's console did not land in the boot's own directory"
	else
		verdict PASS boot-record "the launch left a trail, a summary, and the units' logs in one directory"
	fi

	# One unit per share, and only the store's under igloo-store-view — with
	# nothing on the launch path under bubblewrap, which only the fallback runs.
	# All of it is visible in the program each unit execs.
	# Every claim below reads the same file, so an empty one is "no evidence"
	# rather than three passes for a VM that never started.
	if no_evidence "$out/artifacts/unit-properties.txt"; then
		verdict NOTE unit-properties "no units to inspect; the launch did not get that far"
	else
		daemons=$(grep -c '^=== .*virtiofsd.*\.service' "$out/artifacts/unit-properties.txt")
		if [ "$daemons" -ge 2 ]; then
			verdict PASS per-share-units "$daemons virtio-fs units, one per share"
		else
			verdict FAIL per-share-units "expected a unit per share, found $daemons"
		fi

		viewed=$(grep -c '^ExecStart path=.*igloo-store-view' "$out/artifacts/unit-properties.txt")
		wrapped=$(grep -c '^ExecStart path=.*bwrap' "$out/artifacts/unit-properties.txt")
		if [ "$viewed" = "1" ] && [ "$wrapped" = "0" ]; then
			verdict PASS only-store-viewed "exactly one daemon runs under igloo-store-view, and none under bubblewrap"
		else
			verdict FAIL only-store-viewed "$viewed units exec igloo-store-view and $wrapped exec bwrap; expected the store's alone, under igloo-store-view"
		fi

		# The program, not the argument vector: virtiofsd-run is a member of the
		# closure the store daemon binds into its namespace, as it has to be, and
		# is never run — so its name in the arguments would be a false failure.
		if grep -q 'path=[^ ]*\(supervisord\|virtiofsd-run\)' "$out/artifacts/unit-properties.txt"; then
			verdict FAIL no-generated-script "a unit still executes the runner's generated script"
		else
			verdict PASS no-generated-script "nothing the host runs comes from virtiofsd-run"
		fi

		# virtiofsd sandboxes itself: the worker it forks, which is what serves
		# the guest's requests, has user, mount, PID and network namespaces of
		# its own, a seccomp filter, and its share for a root. Read off each
		# running worker rather than off the flags that ask for it.
		{
			for unit in $(own_units 'igloo-*-virtiofsd-*.service'); do
				main=$(systemctl --user show -P MainPID "$unit")
				for worker in $(pgrep -P "$main"); do
					private=0
					for ns in user mnt pid net; do
						if [ "$(readlink "/proc/$worker/ns/$ns")" != "$(readlink "/proc/$$/ns/$ns")" ]; then
							private=$((private + 1))
						fi
					done
					seccomp=$(sed -n 's/^Seccomp:[[:space:]]*//p' "/proc/$worker/status")
					home=$([ -e "/proc/$worker/root$HOME" ] && echo reachable || echo absent)
					echo "worker private=$private seccomp=$seccomp home=$home"
				done
			done
		} >"$out/artifacts/virtiofsd-sandbox.txt" 2>&1
		workers=$(grep -c '^worker ' "$out/artifacts/virtiofsd-sandbox.txt")
		sandboxed=$(grep -cx 'worker private=4 seccomp=2 home=absent' "$out/artifacts/virtiofsd-sandbox.txt")
		if [ "$workers" = "$daemons" ] && [ "$sandboxed" = "$daemons" ]; then
			verdict PASS virtiofsd-sandboxed "each of the $daemons virtio-fs workers has user, mount, PID and network namespaces of its own, a seccomp filter, and no way to the home directory"
		else
			verdict FAIL virtiofsd-sandboxed "$sandboxed of $daemons virtio-fs daemons have a sandboxed worker ($workers workers found) — read artifacts/virtiofsd-sandbox.txt"
		fi

		# And it serves from there or not at all: a daemon that cannot enter
		# its sandbox exits without binding its socket. Run on a scratch
		# directory with the workspace daemon's own arguments, once as they
		# are, when it has to serve, and once where it may make no user
		# namespace, the first thing its sandbox needs, when it must not.
		vfs_args=()
		vfs_main=$(systemctl --user show -P MainPID "$(own_units 'igloo-*-virtiofsd-workspace.service' | head -1)" 2>/dev/null)
		if [ -n "$vfs_main" ] && [ "$vfs_main" != 0 ]; then
			while IFS= read -r -d '' arg; do
				[[ $arg == --shared-dir=* ]] && arg=--shared-dir=$scratch/virtiofsd/share
				vfs_args+=("$arg")
			done <"/proc/$vfs_main/cmdline"
		fi
		unsandboxed() { # unsandboxed <label> [wrapper...] — how the daemon stands 3s after it starts
			local label=$1 pid state
			shift
			rm -rf "$scratch/virtiofsd"
			mkdir -p "$scratch/virtiofsd/share"
			(cd "$scratch/virtiofsd" && exec "$@" "${vfs_args[@]}") >"$scratch/virtiofsd.log" 2>&1 &
			pid=$!
			sleep 3
			if kill -0 "$pid" 2>/dev/null; then state=running; else
				wait "$pid"
				state="exited $?"
			fi
			echo "=== $label: $state, socket $(find "$scratch/virtiofsd" -maxdepth 1 -type s | grep -q . && echo bound || echo absent)"
			cat "$scratch/virtiofsd.log"
			# Its worker outlives a parent killed alone.
			pkill -KILL -f -- "--shared-dir=$scratch/virtiofsd/share"
			wait "$pid" 2>/dev/null
		}
		if [ "${#vfs_args[@]}" = 0 ]; then
			verdict NOTE virtiofsd-refuses-unsandboxed "not checked: no workspace daemon to take the arguments of"
		else
			{
				unsandboxed sandboxed
				unsandboxed 'no user namespace' "$IGLOO_BWRAP" --unshare-user --disable-userns --dev-bind / / --
			} >"$out/artifacts/virtiofsd-unsandboxed.txt" 2>&1
			if ! grep -qx '=== sandboxed: running, socket bound' "$out/artifacts/virtiofsd-unsandboxed.txt"; then
				verdict FAIL virtiofsd-refuses-unsandboxed "the daemon did not serve with its sandbox either, so this shows nothing — read artifacts/virtiofsd-unsandboxed.txt"
			elif grep -qE '^=== no user namespace: exited [1-9][0-9]*, socket absent$' "$out/artifacts/virtiofsd-unsandboxed.txt"; then
				verdict PASS virtiofsd-refuses-unsandboxed "virtiofsd exits without binding its socket when it cannot enter its sandbox"
			else
				verdict FAIL virtiofsd-refuses-unsandboxed "virtiofsd went on without its sandbox — read artifacts/virtiofsd-unsandboxed.txt"
			fi
		fi
	fi

	# Inside the guest. There is no `igloo exec`, so this rebuilds the same ssh
	# invocation the CLI makes; if that drifts, this section is what to fix.
	#
	# One string per call, not an argument vector: ssh joins its arguments with
	# spaces and hands the result to the guest's login shell, which parses it
	# once more. An `sh -c 'a | b'` here loses its quoting on the way and
	# silently runs something else.
	guest() { # guest <one shell command>
		ssh -F /dev/null \
			-o "ProxyCommand=$IGLOO_SSH_PROXY %h %p" -o ProxyUseFdpass=yes \
			-o User=root -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
			-o LogLevel=ERROR -o BatchMode=yes \
			-i "$project/.igloo/ssh/id" "vsock/$cid" "$1"
	}
	cid=$(sed -n 's/.*vsockCid = \([0-9]*\);.*/\1/p' "$project/.igloo/runner/flake.nix" | head -1)
	if [ -n "$vm_up" ] && [ -n "$cid" ]; then
		{
			echo "=== findmnt -t virtiofs"
			guest 'findmnt -t virtiofs'
			echo
			echo "=== store paths visible in the guest"
			guest 'ls /nix/store | wc -l'
			echo "=== store paths in the reference runner's closure (host)"
			wc -l <"$out/artifacts/closure.txt"
			echo
			echo "=== /workspace"
			guest 'ls -a /workspace; touch /workspace/.igloo-verify-write && echo WRITE-OK'
			echo "=== /root"
			guest 'ls -a /root'
			echo
			echo "=== nproc / memory"
			guest 'nproc; free -m | head -2'
		} >"$out/artifacts/guest.txt" 2>&1

		if grep -q 'WRITE-OK' "$out/artifacts/guest.txt"; then
			verdict PASS guest-shares "all shares mounted, and the workspace is writable"
		else
			verdict FAIL guest-shares "the guest could not use its shares — read artifacts/guest.txt"
		fi

		# The store view's whole claim: the guest sees the closure of the runner it
		# booted from, every path of it and nothing else. Compared against that
		# runner's closure rather than the reference runner's, which carries no
		# user or project layer. The two lists name every package the guest has,
		# so they stay in the scratch directory and only the counts leave it.
		guest 'ls /nix/store' 2>/dev/null | sort >"$scratch/store-guest"
		nix path-info -r "$project/.igloo/runners/current" 2>/dev/null | sed 's|^/nix/store/||' | sort >"$scratch/store-served"
		served=$(grep -c . "$scratch/store-served")
		missing=$(comm -13 "$scratch/store-guest" "$scratch/store-served" | grep -c .)
		extra=$(comm -23 "$scratch/store-guest" "$scratch/store-served" | grep -c .)
		printf '\n=== store paths: %s in the closure of the runner it booted; %s of them missing in the guest, %s there beyond them\n' \
			"$served" "$missing" "$extra" >>"$out/artifacts/guest.txt"
		if [ "$served" -gt 0 ] && [ "$missing" = 0 ] && [ "$extra" = 0 ]; then
			verdict PASS store-restricted "the guest sees the $served paths of its runner's closure and nothing else"
		else
			verdict FAIL store-restricted "of a closure of $served paths the guest is missing $missing and has $extra beyond it — read artifacts/guest.txt"
		fi

		# The guest's own read-only mount is not the boundary: guest root can mount
		# the share again, read-write, as it does at boot before stacking a
		# read-only mount on top. A second mount and one write, which the daemon
		# has to refuse — a success lands in a tmpfs held in host memory.
		probe=$(guest "mkdir -p /run/igloo-store-probe && mount -t virtiofs ro-store /run/igloo-store-probe && { touch /run/igloo-store-probe/.igloo-write-probe && echo STORE-WRITABLE; rm -f /run/igloo-store-probe/.igloo-write-probe; umount /run/igloo-store-probe; }" 2>&1)
		printf '\n=== a write through a second mount of the store share\n%s\n' "$probe" >>"$out/artifacts/guest.txt"
		if printf '%s' "$probe" | grep -q 'STORE-WRITABLE'; then
			verdict FAIL store-readonly "guest root wrote into the store share through a mount of its own — read artifacts/guest.txt"
		elif printf '%s' "$probe" | grep -q 'Read-only file system'; then
			verdict PASS store-readonly "the store share refuses the guest's writes on the host's side, whatever the guest mounts"
		else
			verdict FAIL store-readonly "the probe did not get as far as a write — read artifacts/guest.txt"
		fi

		# Every owner in the store, the store directory itself and three levels
		# down — deep enough to take in files like the `ssh_config.d` include,
		# which OpenSSH refuses when root does not own it — so one line of
		# output is the whole claim. The daemon reads root as the overflow id,
		# 65534, and what the store view made for itself — the directory, a
		# top-level symlink — as the invoking user; it translates both to 0,
		# and without that this is what the guest sees.
		owners=$(guest "find /nix/store -maxdepth 3 -printf '%U:%G\n' | sort -u" 2>&1)
		{
			printf '\n=== owners in the store, as the guest sees them\n%s\n' "$owners"
			echo "=== entries not owned by root, the first twenty"
			guest "find /nix/store -maxdepth 3 ! -uid 0 -printf '%U:%G %y %p\n' | head -20"
		} >>"$out/artifacts/guest.txt" 2>&1
		if [ "$owners" = "0:0" ]; then
			verdict PASS store-owner "the guest sees the store as root's, as the host has it"
		else
			verdict FAIL store-owner "the guest sees the store owned by $(printf '%s' "$owners" | tr '\n' ' ')— read artifacts/guest.txt"
		fi

		# A file the guest makes in a share is the user's on the host, so one
		# with a set-user-id or set-group-id bit would run as the user, or with
		# the user's group, for anyone on the host who could reach it. The guest
		# asks for both bits every way it can: on a file and a directory that are
		# there, and on a directory as it is made. What counts is the mode the
		# host reads back, since the guest's own view is the daemon's answer. An
		# ordinary mode has to go through still, or the refusal is of chmod.
		#
		# The groups a guest can give a file are counted the same way: root's,
		# and each of the user's other than the primary one the files are made
		# with. Counts only, since the list is the host's group database.
		other_groups="0 $(id -G | tr ' ' '\n' | grep -vx "$(id -g)" | tr '\n' ' ')"
		setid_found="" setid_ran=0 plain_kept=0 groups_given=0
		for share in workspace home; do
			case $share in
			workspace) guest_dir=/workspace host_dir="$project/workspace" ;;
			*) guest_dir=/root host_dir="$project/.igloo/home" ;;
			esac
			probe_dir=".igloo-verify-setid"
			{
				printf '\n=== set-id modes asked for from the guest, in %s\n' "$guest_dir"
				guest "mkdir $guest_dir/$probe_dir && cd $guest_dir/$probe_dir && touch suid sgid plain group && mkdir dir && echo PROBE-MADE; chmod 4755 suid; chmod 2755 sgid; chmod 2755 dir; mkdir -m 2755 made; chmod 600 plain && chmod 755 plain && echo PLAIN-OK; chown :$(id -g) group && echo PRIMARY-GROUP-OK; for g in $other_groups; do chown :\$g group 2>/dev/null && echo OTHER-GROUP-GIVEN; done; true"
				echo "=== the modes the host reads"
				(cd "$host_dir/$probe_dir" && stat -c '%A %n' -- *)
			} >"$scratch/setid-$share" 2>&1
			cat "$scratch/setid-$share" >>"$out/artifacts/guest.txt"
			if grep -q 'PROBE-MADE' "$scratch/setid-$share" && [ -e "$host_dir/$probe_dir/suid" ]; then
				setid_ran=$((setid_ran + 1))
			fi
			setid_found="$setid_found$(find "$host_dir/$probe_dir" -perm /6000 2>/dev/null)"
			if grep -q 'PLAIN-OK' "$scratch/setid-$share" &&
				[ "$(stat -c %a "$host_dir/$probe_dir/plain" 2>/dev/null)" = 755 ]; then
				plain_kept=$((plain_kept + 1))
			fi
			groups_given=$((groups_given + $(grep -c 'OTHER-GROUP-GIVEN' "$scratch/setid-$share")))
			rm -rf "${host_dir:?}/$probe_dir"
		done
		if [ "$setid_ran" != 2 ]; then
			verdict FAIL set-id-refused "the guest could not make its probe files in both shares, so this shows nothing — read artifacts/guest.txt"
		elif [ -n "$setid_found" ]; then
			verdict FAIL set-id-refused "a set-id bit the guest asked for is on a file on the host — read artifacts/guest.txt"
		elif [ "$plain_kept" != 2 ]; then
			verdict FAIL set-id-refused "no set-id bit reached the host, but an ordinary chmod from the guest did not either — read artifacts/guest.txt"
		else
			verdict PASS set-id-refused "no set-user-id or set-group-id bit the guest asks for, in the workspace or its home, reaches a file on the host, and an ordinary chmod does"
		fi
		if [ "$setid_ran" != 2 ]; then
			verdict NOTE share-groups "not checked: the guest could not make its probe files"
		elif [ "$groups_given" = 0 ]; then
			verdict PASS share-groups "a guest can give a file in a share no group but the one its owner makes files with: not root's, and none of the user's $(($(printf '%s' "$other_groups" | wc -w) - 1)) others"
		else
			verdict FAIL share-groups "a guest gave a file in a share a group other than its owner's primary one, $groups_given times of $(($(printf '%s' "$other_groups" | wc -w) * 2)) tried — read artifacts/guest.txt"
		fi

		# Memory the guest frees goes back to the host. Guest RAM is a memfd
		# the host fills as the guest first touches it, and only the balloon's
		# free page reporting empties it again before QEMU exits. A file in the
		# guest's tmpfs is filled and deleted, and QEMU's unit's memory read
		# before, at the peak, and until it falls back. The fill is three
		# quarters of the room in the guest's tmpfs, which the kernel caps at
		# half its memory, and at most 1.5 GiB.
		qemu_unit=$(own_units 'igloo-*-qemu.service' | head -1)
		held_mib() { # held_mib — QEMU's unit's memory in MiB, or nothing if it is not accounted
			local bytes
			bytes=$(systemctl --user show -P MemoryCurrent "$qemu_unit" 2>/dev/null)
			[[ $bytes =~ ^[0-9]+$ ]] && echo $((bytes / 1048576))
		}
		room=$(guest 'df -m --output=avail /dev/shm | tail -1' 2>/dev/null | tr -d ' ')
		fill=0
		[[ $room =~ ^[0-9]+$ ]] && fill=$((room * 3 / 4))
		[ "$fill" -gt 1536 ] && fill=1536
		before=$(held_mib)
		if [ -z "$qemu_unit" ] || [ -z "$before" ]; then
			verdict NOTE memory-returned "not checked: QEMU's unit has no memory count to read"
		elif [ "$fill" -lt 256 ]; then
			verdict NOTE memory-returned "not checked: the guest's tmpfs has room for ${room:-no} MiB, too little to tell from noise"
		else
			filled=$(guest "dd if=/dev/zero of=/dev/shm/igloo-verify-fill bs=1M count=$fill status=none && echo FILLED" 2>&1)
			peak=$(held_mib)
			guest 'rm -f /dev/shm/igloo-verify-fill'
			freed_at=$EPOCHREALTIME
			after=$peak
			# Reported a block at a time, a couple of seconds after it is
			# freed.
			for _ in $(seq 1 30); do
				sleep 1
				after=$(held_mib)
				[ $((${peak:-0} - ${after:-${peak:-0}})) -ge $(((${peak:-0} - before) * 4 / 5)) ] && break
			done
			timed memory-returned "$freed_at"
			rose=$((${peak:-0} - before))
			back=$((${peak:-0} - ${after:-${peak:-0}}))
			waited=$(($(ms_between "$freed_at" "$EPOCHREALTIME") / 1000))
			printf 'fill %s MiB\nQEMU unit before %s MiB, filled %s MiB, %s s after the delete %s MiB\n' \
				"$fill" "$before" "${peak:-?}" "$waited" "${after:-?}" >"$out/artifacts/memory-returned.txt"
			if ! printf '%s\n' "$filled" | grep -qx FILLED; then
				printf '%s\n' "$filled" >>"$out/artifacts/memory-returned.txt"
				verdict FAIL memory-returned "the guest could not fill its tmpfs, so this shows nothing — read artifacts/memory-returned.txt"
			elif [ "$rose" -lt $((fill / 2)) ]; then
				verdict FAIL memory-returned "a fill of $fill MiB raised QEMU's memory by $rose MiB, so this shows nothing — read artifacts/memory-returned.txt"
			elif [ "$back" -ge $((rose * 4 / 5)) ]; then
				verdict PASS memory-returned "QEMU's memory rose $rose MiB as the guest filled its tmpfs, and $back MiB of it went back to the host within ${waited}s of the delete"
			else
				verdict FAIL memory-returned "QEMU's memory rose $rose MiB as the guest filled its tmpfs, and only $back MiB went back to the host in ${waited}s — read artifacts/memory-returned.txt"
			fi
		fi

	fi

	# With a runner built, the guest's profile comes first on the fallback's
	# PATH: the agents are declared for the guest and are not on the host.
	if [ -n "$vm_up" ]; then
		step fallback-guest -- bash -c "echo 'command -v bash' | '$repo/bin/igloo' fallback"
		if grep -q '^/nix/store/[^/]*-system-path/bin/bash$' "$out/steps/fallback-guest.txt"; then
			verdict PASS fallback-guest "with a runner built, the fallback's PATH starts with the guest's packages"
		else
			verdict FAIL fallback-guest "bash did not come from the guest's profile — read steps/fallback-guest.txt"
		fi
	fi

	# `restart` boots the guest again rather than reattaching: its boot id
	# changes, and the launch has a boot record of its own, the stop among its
	# steps. The shell it opens reads from a pipe here, so it prints the new
	# boot id and exits. The teardown below then covers what it left.
	if [ -n "$vm_up" ] && [ -n "$cid" ]; then
		boot_id_before=$(guest 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null)
		record_before=$(readlink "$project/.igloo/logs/latest")
		step restart -- bash -c "echo 'cat /proc/sys/kernel/random/boot_id' | '$repo/bin/igloo' restart"
		restart_code=$?
		keep_boot restart
		boot_id_after=$(guest 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null)
		record_after=$(readlink "$project/.igloo/logs/latest")
		if [ "$restart_code" = 0 ] &&
			[ -n "$boot_id_before" ] && [ -n "$boot_id_after" ] &&
			[ "$boot_id_before" != "$boot_id_after" ] &&
			grep -qxF "$boot_id_after" "$out/steps/restart.txt" &&
			[ "$record_before" != "$record_after" ] &&
			[ -n "$(phase_ms "$out/artifacts/logs/restart" stop)" ] &&
			[ -n "$(phase_ms "$out/artifacts/logs/restart" build)" ]; then
			verdict PASS restart "restart built, stopped the VM and booted it again under one new boot record, and its shell ran in the new boot"
		else
			verdict FAIL restart "the shell exited $restart_code, or the boot id or the boot record did not change — read steps/restart.txt and artifacts/logs/restart/"
		fi
	fi

	# This project's row only: `ls` lists every VM on the host, and another
	# project's name and path are not this run's to record.
	own_ls() { "$repo/bin/igloo" ls --verbose | awk -v label="$(basename "$project")" 'NR == 1 || index($0, label)'; }
	step ls -- own_ls

	if [ -n "$vm_up" ]; then
		step down -- "$repo/bin/igloo" down
		vm_up=""
		left=$(own_units 'igloo-*' | grep -c .)
		if [ "$left" = "0" ]; then
			verdict PASS teardown "down leaves no units behind"
		else
			verdict FAIL teardown "$left units survived down — read steps/units.txt"
		fi
		# The teardown above holds for a cgroup kill as well. This is the
		# power event: sent over QMP only to the process that is QEMU's unit's
		# main process, which under the unit's PID namespace has to be the one
		# listening, and obeyed by the guest within the wait.
		if grep -q 'killing its cgroup' "$out/steps/down.txt"; then
			verdict FAIL down-powers-off "down fell back to killing the cgroup — read steps/down.txt for why"
		elif grep -q 'powering off' "$out/steps/down.txt"; then
			verdict PASS down-powers-off "down sent the power event to QEMU's own process, and the guest went down on its own"
		else
			verdict FAIL down-powers-off "down said nothing about powering off — read steps/down.txt"
		fi

		# ----------------------------------------------------- the warm build --
		#
		# The same project, unchanged, launched a second time. Every derivation
		# the first launch built is in the store and the generated flake is
		# byte-identical, so the `evaluate`, `plan` and `build` steps are what
		# a launch costs with nothing left to realise, most of it evaluating
		# the runner's `nixosSystem`.
		#
		# Recorded rather than judged: how long that takes is the host's.
		section "the warm build"
		say ""
		say "Launching the same project again, to price the build…"
		if step up-warm -- "$repo/bin/igloo" up; then
			vm_up=yes
			verdict PASS up-warm "an unchanged project launches again from the same generated flake"
		else
			verdict FAIL up-warm "the second launch failed — read steps/up-warm.txt"
		fi
		keep_boot up-warm

		# The first launch is not a cold build — the reference runner above put
		# most of the closure in the store — so the pair is "a build with
		# derivations to realise" against "a build with none", not first-ever
		# against repeat.
		first_evaluate=$(phase_ms "$out/artifacts/logs/up" evaluate)
		first_plan=$(phase_ms "$out/artifacts/logs/up" plan)
		first_build=$(phase_ms "$out/artifacts/logs/up" build)
		warm_evaluate=$(phase_ms "$out/artifacts/logs/up-warm" evaluate)
		warm_plan=$(phase_ms "$out/artifacts/logs/up-warm" plan)
		warm_build=$(phase_ms "$out/artifacts/logs/up-warm" build)
		# The whole launch, so the record also says what share of it the build
		# is.
		warm_total=$(sed -n 's/.*"durationMs":\([0-9]*\),"event":"outcome".*/\1/p' \
			"$out/artifacts/logs/up-warm/boot.jsonl" 2>/dev/null | tail -1)
		if [ -n "$first_evaluate" ] && [ -n "$first_plan" ] && [ -n "$first_build" ] &&
			[ -n "$warm_evaluate" ] && [ -n "$warm_plan" ] && [ -n "$warm_build" ] && [ -n "$warm_total" ]; then
			verdict NOTE warm-build "evaluate/plan/build: ${first_evaluate}/${first_plan}/${first_build}ms on the first launch, ${warm_evaluate}/${warm_plan}/${warm_build}ms with nothing left to realise, in a ${warm_total}ms launch — artifacts/boot-phases.tsv has every step of both"
		else
			verdict NOTE warm-build "a timing was missing, so the build is unpriced — read artifacts/boot-phases.tsv"
		fi

		if [ -n "$vm_up" ]; then
			step down-warm -- "$repo/bin/igloo" down
			vm_up=""
		fi
	fi

	# ---------------------------------------------- publishing a guest port --
	#
	# End to end, with a listener built from what the guest already has: a
	# systemd socket unit and `echo`. Nothing is added to the closure, and the
	# path under test is the whole of it — the host's loopback, the forward over
	# the management channel, the guest's sshd, and a server bound to the
	# guest's *own* loopback, which is the part that would need 0.0.0.0 in a
	# container and does not here.
	section "publishing a guest port"
	say ""
	say "Publishing a guest port…"
	published=${IGLOO_VERIFY_PORT:-45080}
	cat >"$project/igloo.nix" <<'EOF'
{ pkgs, ... }:
{
  systemd.sockets.igloo-verify-echo = {
    wantedBy = [ "sockets.target" ];
    socketConfig = {
      ListenStream = "127.0.0.1:8000";
      Accept = true;
    };
  };
  systemd.services."igloo-verify-echo@" = {
    serviceConfig = {
      ExecStart = "${pkgs.coreutils}/bin/echo igloo-published-port-works";
      StandardInput = "socket";
      StandardOutput = "socket";
    };
  };
}
EOF
	cat >"$project/igloo-policy.nix" <<EOF
{ ports = [ { guest = 8000; host = $published; } ]; }
EOF
	if step up-ports -- "$repo/bin/igloo" up; then
		vm_up=yes
		verdict PASS up-ports "a VM that publishes a port boots"
	else
		verdict FAIL up-ports "it did not come up — read steps/up-ports.txt"
	fi
	keep_boot up-ports

	if [ -n "$vm_up" ]; then
		{
			echo "=== what the launch said it published"
			grep -i published "$out/steps/up-ports.txt" || echo "(the launch said nothing)"
			echo
			echo "=== the host end, read from the host rather than from inside"
			(exec 3<>"/dev/tcp/127.0.0.1/$published" && timeout 5 cat <&3) ||
				echo "(nothing accepted on 127.0.0.1:$published)"
			echo
			echo "=== and the unit carrying it"
			own_unit_lines 'igloo-*-ports.service'
		} >"$out/artifacts/ports.txt" 2>&1

		if grep -q 'igloo-published-port-works' "$out/artifacts/ports.txt"; then
			verdict PASS ports-reachable "a guest server on the guest's own loopback answers on the host's"
		else
			verdict FAIL ports-reachable "nothing came back through the published port — read artifacts/ports.txt"
		fi

		# The forward is an ssh client of a server the guest controls, confined
		# as the tether is but on the host's network, since it listens on the
		# host's loopback. What that network reaches is narrowed by
		# igloo-landlock, which its ExecStart shows it runs under: allowed to
		# bind the published port, and to connect to nothing. Nothing the guest
		# sends makes the client bind or connect anywhere else, so what the
		# helper refuses is shown by landlock-keeps rather than here.
		ports_unit=$(own_units 'igloo-*-ports.service' | head -1)
		ports_id=${ports_unit#igloo-}
		ports_id=${ports_id%-ports.service}
		{
			echo "restriction: $(systemctl --user show -p ExecStart "$ports_unit" |
				grep -oE 'igloo-landlock( --[a-z-]+ [0-9]+)* --')"
			forward_confinement "$(systemctl --user show -P MainPID "$ports_unit")" \
				'the home directory' "$HOME" \
				"the project's key" "$project/.igloo/ssh/id" \
				"the VM's runtime directory" "$XDG_RUNTIME_DIR/igloo/$ports_id" \
				"another VM's runtime directory" "$siblings-before" \
				"the user manager's socket" "$XDG_RUNTIME_DIR/systemd/private"
			for hidden in "$siblings-before" "$XDG_RUNTIME_DIR/systemd/private"; do
				[ -e "$hidden" ] && echo "on the host: ${hidden##*/}"
			done
		} >"$out/artifacts/ports-confinement.txt" 2>&1
		expected=$(printf '%s\n' 'its key present' 'the home directory absent' \
			"the project's key absent" "the VM's runtime directory absent" \
			"another VM's runtime directory absent" "the user manager's socket absent")
		if grep -q '^NSpid:.*[[:space:]]1$' "$out/artifacts/ports-confinement.txt" &&
			grep -q '^Seccomp:[[:space:]]*2$' "$out/artifacts/ports-confinement.txt" &&
			[ "$(grep -c '^namespace .* private$' "$out/artifacts/ports-confinement.txt")" = 4 ] &&
			grep -qx 'namespace net shared' "$out/artifacts/ports-confinement.txt" &&
			[ "$(grep -E ' (present|absent)$' "$out/artifacts/ports-confinement.txt")" = "$expected" ] &&
			[ "$(grep -c '^on the host: ' "$out/artifacts/ports-confinement.txt")" = 2 ]; then
			verdict PASS ports-confined "the published port's forward runs as PID 1 in user, mount, PID and IPC namespaces of its own under seccomp, on the host's network, holding its key, and finds the home directory, the VM's runtime directory, another VM's and the user manager's socket missing"
		else
			verdict FAIL ports-confined "read artifacts/ports-confinement.txt"
		fi
		if grep -qx "restriction: igloo-landlock --bind-tcp $published --" "$out/artifacts/ports-confinement.txt"; then
			verdict PASS ports-under-landlock "the published port's forward runs under igloo-landlock, allowed to bind port $published alone and to connect to nothing"
		else
			verdict FAIL ports-under-landlock "the forward's ExecStart does not go through igloo-landlock with that port alone — read artifacts/ports-confinement.txt"
		fi

		# ------------------------------------------- and the drift report --
		#
		# `up` against a running VM rebuilds nothing by design, so an edited
		# layer takes effect at the next `down` and not before. The claim here
		# is that it says so, and names the file — the silent version of this
		# is a guest running configuration its author has already changed.
		section "and the drift report"
		printf '\n# touched by host-verify\n' >>"$project/igloo.nix"
		step up-drift -- "$repo/bin/igloo" up
		if grep -q 'launched before' "$out/steps/up-drift.txt" &&
			grep -q "$project/igloo.nix" "$out/steps/up-drift.txt"; then
			verdict PASS launch-drift "a launch against a running VM names the layer that changed since it started"
		else
			verdict FAIL launch-drift "the changed layer was not reported — read steps/up-drift.txt"
		fi

		# igloo's own Nix files reach the runner through its flake rather than
		# a layer, and most of them are not `flake.nix`. A copy of the flake
		# with every file under nix/ touched stands in for an upgrade that
		# changed them, and each has to be named. `up` against a running VM
		# builds nothing, so the copy needs only what the record reads.
		igloo_edited="$scratch/igloo-edited"
		mkdir -p "$igloo_edited"
		cp -R "$repo/flake.nix" "$repo/flake.lock" "$repo/nix" "$igloo_edited/"
		nix_files=()
		while IFS= read -r -d '' file; do
			printf '\n# touched by host-verify\n' >>"$file"
			nix_files+=("${file#"$igloo_edited"/}")
		done < <(find "$igloo_edited/nix" -type f -print0)
		step up-drift-igloo -- env IGLOO_FLAKE="$igloo_edited" "$repo/bin/igloo" up
		unnamed=0
		for file in "${nix_files[@]}"; do
			grep -qF "igloo's $file" "$out/steps/up-drift-igloo.txt" || unnamed=$((unnamed + 1))
		done
		if [ ${#nix_files[@]} -gt 0 ] && [ "$unnamed" = 0 ]; then
			verdict PASS launch-drift-igloo "a launch against a running VM names each of the ${#nix_files[@]} files under igloo's nix/ that changed since it started"
		else
			verdict FAIL launch-drift-igloo "$unnamed of the ${#nix_files[@]} files under igloo's nix/ that changed went unreported — read steps/up-drift-igloo.txt"
		fi

		step down-ports -- "$repo/bin/igloo" down
		vm_up=""
	fi
	# Scoped to these checks: the blocks below declare their own policy, and a
	# content module left behind would be in their builds too.
	rm -f "$project/igloo.nix" "$project/igloo-policy.nix"

	# ------------------------------------------------- a disk that outlives a stop --
	#
	# The guest's root is a tmpfs, so this is the only place besides its two
	# shares where what it writes is there at the next boot. The file is the
	# host's to make and the guest's to format: it starts as a length with
	# nothing in it.
	section "a disk that outlives a stop"
	say ""
	say "Launching again, with a disk…"

	disk_image="$project/.igloo/disk.img"
	disk_allocated() { echo $(($(stat -c %b "$disk_image") * 512 / 1048576)); } # in MiB
	disk_length() { echo $(($(stat -c %s "$disk_image") / 1048576)); }          # in MiB
	disk_state() { # disk_state <label> — what the guest has at /persist
		echo "=== $1"
		guest 'findmnt -no SOURCE,FSTYPE,OPTIONS /persist; df -m --output=size,used /persist | tail -1; cat /persist/igloo-verify 2>&1'
		echo "host file: $(disk_length) MiB long, $(disk_allocated) MiB allocated"
	}
	printf '{ disk = 1024; }\n' >"$project/igloo-policy.nix"
	if step up-disk -- "$repo/bin/igloo" up; then
		vm_up=yes
	else
		verdict FAIL disk-kept "a VM with a disk did not come up — read steps/up-disk.txt"
	fi
	keep_boot up-disk

	if [ -n "$vm_up" ]; then
		guest 'echo kept-across-a-stop >/persist/igloo-verify && dd if=/dev/urandom of=/persist/igloo-verify-fill bs=1M count=200 status=none && sync' \
			>"$out/artifacts/disk.txt" 2>&1
		disk_state "first boot, after writing 200 MiB" >>"$out/artifacts/disk.txt" 2>&1
		filled=$(disk_allocated)

		# QEMU's unit has the one file, and nothing else of the directory it is
		# in: the host's key for this guest is two entries away.
		disk_pid=$(systemctl --user show -P MainPID "$(own_units 'igloo-*-qemu.service' | head -1)")
		if [ -e "/proc/$disk_pid/root$disk_image" ] && [ ! -e "/proc/$disk_pid/root$project/.igloo/ssh" ] &&
			[ ! -e "/proc/$disk_pid/root$project/.igloo/home" ]; then
			verdict PASS disk-confined "QEMU's unit sees the disk's file and nothing else of the project's .igloo/"
		else
			verdict FAIL disk-confined "QEMU's unit does not see the disk's file alone in the project's .igloo/"
		fi

		guest 'rm -f /persist/igloo-verify-fill && sync && fstrim -v /persist' >>"$out/artifacts/disk.txt" 2>&1
		step down-disk -- "$repo/bin/igloo" down
		vm_up=""
		trimmed=$(disk_allocated)
		echo "host file after the guest deleted the 200 MiB and stopped: $trimmed MiB allocated" >>"$out/artifacts/disk.txt"
		if [ "$(disk_length)" = 1024 ] && [ "$filled" -ge 200 ] && [ "$filled" -lt 600 ] && [ "$trimmed" -lt $((filled - 150)) ]; then
			verdict PASS disk-sparse "a 1024 MiB disk took $filled MiB of the host with 200 MiB written to it, and $trimmed MiB once the guest deleted them"
		else
			verdict FAIL disk-sparse "a 1024 MiB disk is $(disk_length) MiB long, took $filled MiB with 200 MiB written and $trimmed MiB after the delete — read artifacts/disk.txt"
		fi

		# The same file under a larger size: the host lengthens it, and the
		# guest grows its filesystem into the room.
		printf '{ disk = 2048; }\n' >"$project/igloo-policy.nix"
		if step up-disk-again -- "$repo/bin/igloo" up; then
			vm_up=yes
			disk_state "second boot, at twice the size" >>"$out/artifacts/disk.txt" 2>&1
			kept=$(guest 'cat /persist/igloo-verify' 2>/dev/null)
			grown=$(guest 'df -m --output=size /persist | tail -1' 2>/dev/null | tr -d ' ')
			if [ "$kept" = kept-across-a-stop ]; then
				verdict PASS disk-kept "a file the guest wrote to its disk is there after down and up"
			else
				verdict FAIL disk-kept "a file the guest wrote to its disk is not there after down and up — read artifacts/disk.txt"
			fi
			if [ "$(disk_length)" = 2048 ] && [[ $grown =~ ^[0-9]+$ ]] && [ "$grown" -gt 1800 ]; then
				verdict PASS disk-grown "a disk given twice the size is twice as long on the host, and the guest's filesystem fills it"
			else
				verdict FAIL disk-grown "a disk given 2048 MiB is $(disk_length) MiB long and the guest's filesystem ${grown:-?} MiB — read artifacts/disk.txt"
			fi
			step down-disk-again -- "$repo/bin/igloo" down
			vm_up=""
		else
			verdict FAIL disk-kept "the VM did not come up again with its disk — read steps/up-disk-again.txt"
		fi
		keep_boot up-disk-again

		printf '{ disk = 1024; }\n' >"$project/igloo-policy.nix"
		if step disk-shrink-refused -- "$repo/bin/igloo" up; then
			"$repo/bin/igloo" down >>"$out/steps/disk-shrink-refused.txt" 2>&1
			verdict FAIL disk-shrink-refused "a disk given a smaller size launched its VM"
		elif grep -q 'does not shrink' "$out/steps/disk-shrink-refused.txt" && [ "$(disk_length)" = 2048 ]; then
			verdict PASS disk-shrink-refused "a disk given a smaller size is refused before anything is built, and left as it was"
		else
			verdict FAIL disk-shrink-refused "the launch failed, but not on the size, or the file changed — read steps/disk-shrink-refused.txt"
		fi
	fi
	rm -f "$project/igloo-policy.nix" "$disk_image"

	# ------------------------------------------------ a store the guest adds to --
	#
	# igloo.writableStore, under a scratch user layer so that the network is
	# this section's to choose. The guest builds a derivation whose output
	# refers to cowsay, which the content layer puts in the VM's closure, then
	# the VM is stopped twice: once with nothing changed, and once with cowsay
	# taken out of the layer, which leaves the output referring to a path the
	# store share no longer has.
	section "a store the guest adds to"
	say ""
	say "Launching again, with a store the guest adds to…"

	store_config="$scratch/store-config"
	mkdir -p "$store_config/igloo"
	printf '{ }\n' >"$store_config/igloo/igloo-policy.nix"
	use_layer "$store_config/igloo"
	printf '{ disk = 1024; network = "internet"; }\n' >"$project/igloo-policy.nix"
	cat >"$project/igloo.nix" <<'EOF'
{ pkgs, ... }:
{
  igloo.writableStore.enable = true;
  environment.systemPackages = [ pkgs.cowsay ];
}
EOF
	cat >"$project/workspace/igloo-verify-ref.nix" <<'EOF'
{ bash, cowsay }:
derivation {
  name = "igloo-verify-ref";
  system = builtins.currentSystem;
  builder = builtins.storePath bash;
  args = [ "-c" "echo ${builtins.storePath cowsay} >$out" ];
}
EOF
	# Prints key=value lines. `state` first waits for the unit that reconciles
	# Nix's database with the store, which waits for the tunnel.
	cat >"$project/workspace/igloo-verify-store.sh" <<'EOF'
link=/persist/igloo-verify-ref
case $1 in
build)
	cowsay=$(dirname "$(dirname "$(readlink -f "$(command -v cowsay)")")")
	bash=$(readlink -f /run/current-system/sw/bin/bash)
	nix build --impure --out-link "$link" -f /workspace/igloo-verify-ref.nix \
		--argstr bash "$bash" --argstr cowsay "$cowsay"
	;;
state)
	for _ in $(seq 180); do
		[ "$(systemctl show -P ActiveState igloo-store-reconcile)" = activating ] || break
		sleep 1
	done
	;;
esac
ref=$(readlink -f "$link")
cowsay=$(cat "$ref" 2>/dev/null)
yes_no() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }
echo "ref=$ref"
echo "ref-valid=$(yes_no nix path-info "$ref")"
echo "ref-in-upper=$(yes_no test -e "/persist/nix/rw-store/store/${ref##*/}")"
echo "cowsay=$cowsay"
echo "cowsay-in-share=$(yes_no test -e "/nix/.ro-store/${cowsay##*/}")"
echo "cowsay-runs=$(yes_no "$cowsay/bin/cowsay" moo)"
echo "reconcile=$(systemctl show -P ActiveState igloo-store-reconcile)"
echo "reconcile-fetched=$(journalctl -b -u igloo-store-reconcile -o cat | grep -c '^copying path')"
echo "stale=$(nix-store --verify 2>&1 | grep -c disappeared)"
EOF
	store_log="$out/artifacts/writable-store.txt"
	store_state() { # store_state <label> <build|state> — the guest's answers, kept in the log too
		echo "=== $1" >>"$store_log"
		guest "bash /workspace/igloo-verify-store.sh $2" 2>&1 | tee -a "$store_log"
	}
	field() { sed -n "s/^$1=//p" <<<"$2" | tail -1; } # field <key> <answers>

	if step up-store -- "$repo/bin/igloo" up; then
		vm_up=yes
	else
		verdict FAIL writable-store-builds "a VM with igloo.writableStore did not come up — read steps/up-store.txt"
	fi
	keep_boot up-store

	if [ -n "$vm_up" ]; then
		built=$(store_state "first boot, building" build)
		ref=$(field ref "$built")
		if [ "$(field ref-valid "$built")" = yes ] && [ "$(field ref-in-upper "$built")" = yes ] &&
			[ "$(field cowsay-in-share "$built")" = yes ] && [ "$(field cowsay-runs "$built")" = yes ]; then
			verdict PASS writable-store-builds "the guest builds into its store, onto its disk, an output referring to a path of the VM's closure"
		else
			verdict FAIL writable-store-builds "the guest's build did not land in the upper layer, or its reference does not run — read artifacts/writable-store.txt"
		fi
		if [ -n "$ref" ] && [ ! -e "$ref" ]; then
			verdict PASS writable-store-host-untouched "what the guest built is not in the host's store"
		else
			verdict FAIL writable-store-host-untouched "the guest's build ${ref:-(none)} is in the host's store, or there was none"
		fi

		step down-store -- "$repo/bin/igloo" down
		vm_up=""
		if step up-store-again -- "$repo/bin/igloo" up; then
			vm_up=yes
			kept=$(store_state "second boot, nothing changed" state)
			if [ "$(field ref "$kept")" = "$ref" ] && [ "$(field ref-valid "$kept")" = yes ] &&
				[ "$(field cowsay-runs "$kept")" = yes ] && [ "$(field reconcile "$kept")" = active ] &&
				[ "$(field reconcile-fetched "$kept")" = 0 ] && [ "$(field stale "$kept")" = 0 ]; then
				verdict PASS writable-store-kept "after down and up, what the guest built is still in its store and valid, and nothing is fetched again"
			else
				verdict FAIL writable-store-kept "after down and up, the guest's build is gone or not valid, or something was fetched again — read artifacts/writable-store.txt"
			fi
			step down-store-again -- "$repo/bin/igloo" down
			vm_up=""
		else
			verdict FAIL writable-store-kept "the VM did not come up again — read steps/up-store-again.txt"
		fi
		keep_boot up-store-again

		# The same VM without cowsay. The output still refers to it, and the
		# database still records it, so it is fetched at boot from the cache.
		cat >"$project/igloo.nix" <<'EOF'
{ ... }:
{
  igloo.writableStore.enable = true;
}
EOF
		if step up-store-changed -- "$repo/bin/igloo" up; then
			vm_up=yes
			changed=$(store_state "third boot, cowsay gone from the closure" state)
			if [ "$(field cowsay-in-share "$changed")" = no ] && [ "$(field cowsay-runs "$changed")" = yes ] &&
				[ "$(field ref-valid "$changed")" = yes ] && [ "$(field reconcile "$changed")" = active ] &&
				[ "$(field reconcile-fetched "$changed")" = 1 ] && [ "$(field stale "$changed")" = 0 ]; then
				verdict PASS writable-store-reconciled "after the closure loses a path the guest's build refers to, the boot fetches that path alone, and the build's reference runs"
			else
				verdict FAIL writable-store-reconciled "after a closure change, the guest's build is broken or more than the lost path was fetched — read artifacts/writable-store.txt"
			fi
			step down-store-changed -- "$repo/bin/igloo" down
			vm_up=""
		else
			verdict FAIL writable-store-reconciled "the VM did not come up after the closure change — read steps/up-store-changed.txt"
		fi
		keep_boot up-store-changed
	fi
	rm -f "$project/igloo.nix" "$project/igloo-policy.nix" "$project/.igloo/disk.img" \
		"$project/workspace/igloo-verify-ref.nix" "$project/workspace/igloo-verify-store.sh"
	use_layer

	# ------------------------------------------------------------- containers --
	#
	# igloo.containers and nothing else: the guest pulls an image, and runs,
	# builds and composes with it, each on a network of the container's own,
	# then starts one of its containers again after a stop.
	section "containers"
	say ""
	say "Launching again, with containers…"

	containers_config="$scratch/containers-config"
	mkdir -p "$containers_config/igloo"
	printf '{ }\n' >"$containers_config/igloo/igloo-policy.nix"
	use_layer "$containers_config/igloo"
	printf '{ disk = 4096; network = "internet"; }\n' >"$project/igloo-policy.nix"
	cat >"$project/igloo.nix" <<'EOF'
{ pkgs, ... }:
{
  igloo.containers.enable = true;
  environment.systemPackages = [ pkgs.jq ];
}
EOF
	# Prints key=value lines, among what the commands print.
	cat >"$project/workspace/igloo-verify-containers.sh" <<'EOF'
cd "$(mktemp -d)" || exit 1
alpine=docker.io/library/alpine:3
bundle=/run/igloo/ca-certificates.crt
fetch='apk add --no-cache curl >/dev/null 2>&1; curl -sS -m 30 -o /dev/null -w "fetched=%{http_code}\n" https://example.com'
yes_no() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }
api() { curl -sS -m 60 --unix-socket /var/run/docker.sock -H 'Content-Type: application/json' "$@"; }
case $1 in
first)
	used=$(df -m --output=used / | tail -1)
	docker pull -q "$alpine"
	echo "run-$(docker run --rm "$alpine" sh -c "$fetch" 2>&1 | grep '^fetched=')"
	echo "run-bundle=$(yes_no docker run --rm "$alpine" test -s "$bundle")"

	cat >Dockerfile <<END
FROM $alpine
RUN apk add --no-cache curl
RUN test -s $bundle && curl -sS -o /dev/null https://example.com && echo ok >/built
END
	docker build --no-cache -t igloo-verify-build . 2>&1
	echo "build=$(docker run --rm igloo-verify-build cat /built 2>&1 | tail -1)"

	mkdir compose
	cat >compose/compose.yaml <<END
services:
  server:
    image: $alpine
    command: sh -c 'while true; do echo answered | nc -l -p 8080; done'
  client:
    image: $alpine
    depends_on: [server]
    command: sh -c 'for i in 1 2 3 4 5 6 7 8 9 10; do nc -w 2 server 8080 </dev/null | grep answered && break; sleep 1; done'
END
	composed=$(cd compose && timeout 120 docker compose up --abort-on-container-exit 2>&1)
	echo "$composed"
	echo "compose=$(yes_no grep -q 'client.*answered' <<<"$composed")"
	(cd compose && docker compose down) >/dev/null 2>&1

	id=$(api -d "{\"Image\":\"$alpine\",\"Cmd\":[\"env\"],\"HostConfig\":{}}" http://docker/containers/create | jq -r .Id)
	api -X POST "http://docker/containers/$id/start"
	api -X POST "http://docker/containers/$id/wait"
	echo "socket=$(yes_no grep -aq "HTTPS_PROXY=$HTTPS_PROXY" <(api "http://docker/containers/$id/logs?stdout=1"))"

	docker network create igloo-verify-net
	docker create --name igloo-verify-kept --network igloo-verify-net "$alpine" echo started
	echo "root-grew=$(($(df -m --output=used / | tail -1) - used))"
	;;
again)
	echo "kept-image=$(yes_no docker image exists igloo-verify-build)"
	echo "kept-container=$(docker start -a igloo-verify-kept 2>&1 | tail -1)"
	;;
esac
echo "store=$(docker info --format '{{.Store.GraphRoot}}')"
EOF
	containers_log="$out/artifacts/containers.txt"
	containers_state() { # containers_state <first|again> — the guest's answers, kept in the log too
		echo "=== $1 boot" >>"$containers_log"
		guest "bash /workspace/igloo-verify-containers.sh $1" 2>&1 | tee -a "$containers_log"
	}

	if step up-containers -- "$repo/bin/igloo" up; then
		vm_up=yes
	else
		verdict FAIL containers-run "a VM with igloo.containers did not come up — read steps/up-containers.txt"
	fi
	keep_boot up-containers

	if [ -n "$vm_up" ]; then
		ran=$(containers_state first)
		if [ "$(field run-fetched "$ran")" = 200 ] && [ "$(field run-bundle "$ran")" = yes ]; then
			verdict PASS containers-run "a container on the default network reaches the internet through the tunnel, and has the guest's certificates"
		else
			verdict FAIL containers-run "a container on the default network did not reach the internet, or lacks the guest's certificates — read artifacts/containers.txt"
		fi
		if [ "$(field build "$ran")" = ok ]; then
			verdict PASS containers-build "docker build runs steps that download packages"
		else
			verdict FAIL containers-build "docker build failed on a step that downloads packages — read artifacts/containers.txt"
		fi
		if [ "$(field compose "$ran")" = yes ]; then
			verdict PASS containers-compose "docker compose runs two services, one reaching the other by its name"
		else
			verdict FAIL containers-compose "with docker compose, one service did not reach the other by its name — read artifacts/containers.txt"
		fi
		if [ "$(field socket "$ran")" = yes ]; then
			verdict PASS containers-socket "a container started over Docker's socket is given the tunnel's address"
		else
			verdict FAIL containers-socket "a container was not started over Docker's socket, or not given the tunnel's address — read artifacts/containers.txt"
		fi
		root_grew=$(field root-grew "$ran")
		if [ "$(field store "$ran")" = /persist/containers/storage ] && [[ $root_grew =~ ^-?[0-9]+$ ]] && [ "$root_grew" -lt 20 ]; then
			verdict PASS containers-on-disk "images are on the guest's disk, and its memory-backed root grew by $root_grew MiB"
		else
			verdict FAIL containers-on-disk "images are not on the guest's disk, or its memory-backed root grew by ${root_grew:-?} MiB — read artifacts/containers.txt"
		fi

		step down-containers -- "$repo/bin/igloo" down
		vm_up=""
		if step up-containers-again -- "$repo/bin/igloo" up; then
			vm_up=yes
			ran=$(containers_state again)
			if [ "$(field kept-image "$ran")" = yes ] && [ "$(field kept-container "$ran")" = started ]; then
				verdict PASS containers-kept "after down and up, the image built is there and a container on a network of its own starts"
			else
				verdict FAIL containers-kept "after down and up, the image built is gone or the container does not start — read artifacts/containers.txt"
			fi
			step down-containers-again -- "$repo/bin/igloo" down
			vm_up=""
		else
			verdict FAIL containers-kept "the VM did not come up again — read steps/up-containers-again.txt"
		fi
		keep_boot up-containers-again
	fi
	rm -f "$project/igloo.nix" "$project/igloo-policy.nix" "$project/.igloo/disk.img" \
		"$project/workspace/igloo-verify-containers.sh"
	use_layer

	# ------------------------------------------------------ delivered credentials --
	#
	# A second launch of the same project, with a scratch user layer. That is
	# not tidiness: the user layer is where credentials are declared, and the
	# real one is home-manager's, in the store.
	section "delivered credentials"
	say ""
	say "Launching again, with two credentials…"

	creds_config="$scratch/config"
	mkdir -p "$creds_config/igloo"
	printf 'plain-file-value' >"$creds_config/from-file"
	cat >"$creds_config/print-secret" <<'SRC'
#!/usr/bin/env bash
printf 'from-a-command\n'
SRC
	chmod +x "$creds_config/print-secret"
	cat >"$creds_config/igloo/igloo-policy.nix" <<EOF
{
  secrets = {
    IGLOO_VERIFY_FILE = {
      source = { file = "$creds_config/from-file"; };
      mode = "deliver";
      projects = [ "$project" ];
    };
  };
}
EOF
	# One credential from each layer: the user layer's reaches the project by
	# listing it, and the project declares its own.
	cat >"$project/igloo-policy.nix" <<EOF
{
  secrets.IGLOO_VERIFY_CMD = {
    source = { command = [ "$creds_config/print-secret" ]; };
    mode = "deliver";
  };
}
EOF

	use_layer "$creds_config/igloo"
	if step up-credentials -- "$repo/bin/igloo" up; then
		vm_up=yes
		verdict PASS up-credentials "a VM with delivered credentials boots"
	else
		verdict FAIL up-credentials "it did not boot — read steps/up-credentials.txt"
	fi
	# Neither layer here sets `network`, so this is the launch that shows what a
	# VM gets then: nothing, with a line saying so and how to change it.
	if [ -n "$vm_up" ]; then
		if grep -q 'this VM reaches no network, because nothing sets `network`' "$out/steps/up-credentials.txt" &&
			[ -z "$(own_units 'igloo-*-broker.service')" ]; then
			verdict PASS default-no-network "with no \`network\` set, a VM has no broker and so no way out, and up says how to give it one"
		else
			verdict FAIL default-no-network "a VM with no \`network\` set has a broker, or up did not say it reaches nothing — read steps/up-credentials.txt"
		fi
	fi
	keep_boot up-credentials

	if [ -n "$vm_up" ]; then
		{
			# The whole chain, so a failure says which link broke rather than
			# only that the credential is missing. fw_cfg is the design's one
			# inferred claim: QEMU carries the file, the guest kernel exposes it
			# under /sys/firmware, and systemd lays it out under /run/credentials.
			echo "=== QEMU's own command line (credential arguments only)"
			qemu_unit=$(own_units 'igloo-*-qemu.service' | head -1)
			qemu_pid=$(systemctl --user show "$qemu_unit" -p MainPID --value 2>/dev/null)
			if [ -n "$qemu_pid" ] && [ -r "/proc/$qemu_pid/cmdline" ]; then
				tr '\0' '\n' <"/proc/$qemu_pid/cmdline" | grep -B1 'io.systemd.credentials'
			else
				echo "(could not read QEMU's command line; not fatal)"
			fi
			echo
			echo "=== does the guest kernel expose fw_cfg at all"
			guest 'ls /sys/firmware/qemu_fw_cfg/by_name/ 2>&1 | head -5'
			echo
			echo "=== and the credentials under it"
			guest 'ls /sys/firmware/qemu_fw_cfg/by_name/opt/io.systemd.credentials/ 2>&1'
			echo
			echo "=== what systemd laid out"
			guest 'ls -la /run/credentials/@system/ 2>&1'
			echo
			echo "=== the values, which is the point"
			guest 'cat /run/credentials/@system/IGLOO_VERIFY_FILE; echo; cat /run/credentials/@system/IGLOO_VERIFY_CMD'
			echo
			echo "=== where they live: tmpfs, or something that persists?"
			guest 'findmnt -T /run/credentials/@system'
		} >"$out/artifacts/credentials.txt" 2>&1

		if grep -q 'plain-file-value' "$out/artifacts/credentials.txt" &&
			grep -q 'from-a-command' "$out/artifacts/credentials.txt"; then
			verdict PASS credentials-delivered "both credentials reached /run/credentials/@system, one from each layer"
		else
			verdict FAIL credentials-delivered "they did not arrive — artifacts/credentials.txt says which stage broke"
		fi

		# The trailing newline convention: the command printed one, and it is
		# the terminator rather than part of the secret.
		if guest 'test "$(cat /run/credentials/@system/IGLOO_VERIFY_CMD | wc -c)" = 14' 2>/dev/null; then
			verdict PASS credentials-newline "one trailing newline was dropped, and no more"
		else
			verdict FAIL credentials-newline "the delivered value is not the expected 14 bytes"
		fi

		# Host side: on the runtime tmpfs, owner-only, and gone after `down`.
		# Located rather than reconstructed, so this also checks they are where
		# the design says they are and not somewhere under the project.
		found=$(find "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/igloo" -name IGLOO_VERIFY_FILE 2>/dev/null | head -1)
		if [ -z "$found" ]; then
			# Without this the removal check below would pass by finding nothing
			# in a directory that never existed.
			verdict FAIL credentials-host-mode "no host-side credential file under XDG_RUNTIME_DIR"
			runtime_creds=""
		else
			runtime_creds=$(dirname "$found")
			{
				# Modes and names: `ls -l` would add the owner, which is the user's name.
				echo "=== host-side credential files"
				(cd "$runtime_creds" && stat -c '%A %n' -- *) 2>&1
				echo "=== the filesystem holding them"
				findmnt -T "$runtime_creds" 2>&1
			} >"$out/artifacts/credentials-host.txt" 2>&1
			if grep -qE '^-rw-------.* IGLOO_VERIFY_FILE' "$out/artifacts/credentials-host.txt"; then
				verdict PASS credentials-host-mode "the host-side values are readable only by their owner"
			else
				verdict FAIL credentials-host-mode "check artifacts/credentials-host.txt"
			fi
		fi

		step down-credentials -- "$repo/bin/igloo" down
		vm_up=""
		if [ -z "$runtime_creds" ]; then
			verdict NOTE credentials-removed "nothing was written, so there was nothing to remove"
		elif [ -e "$runtime_creds/IGLOO_VERIFY_FILE" ]; then
			verdict FAIL credentials-removed "the values outlived the VM they were fetched for"
		else
			verdict PASS credentials-removed "down takes the host-side values with it"
		fi
	fi
	use_layer

	# ------------------------------------------------------ brokered credentials --
	#
	# Another launch, with a credential the guest must never hold: the broker
	# and the tether as an unprivileged user manager runs them, reached from a
	# real guest over vsock, which is the whole path and one no test assembles.
	section "brokered credentials"
	say ""
	say "Launching again, with a brokered credential…"

	broker_config="$scratch/broker-config"
	mkdir -p "$broker_config/igloo"
	printf 'brokered-value-never-in-the-guest' >"$broker_config/from-file"

	# A stand-in for a model server on this machine's loopback, at a port nothing
	# else holds. It records every request that reaches it, so one the broker
	# refused shows as absent. It has two models, and its grant lists one.
	cat >"$scratch/model-server.ts" <<-'EOF'
		// model-server <log> — listen on a loopback port, print it, and answer as an
		// OpenAI-compatible server would: its model listing, a chat completion, and
		// a 404 for anything else. Each request's method, path and Authorization go
		// to <log>, and a POST's model and size in bytes after them.
		import { appendFileSync } from 'node:fs'
		const server = Bun.serve({
			async fetch(request) {
				const { pathname } = new URL(request.url)
				const authorization = request.headers.get('authorization') ?? '-'
				const body = request.method === 'POST' ? new Uint8Array(await request.arrayBuffer()) : undefined
				let model = '-'
				try {
					model = String(JSON.parse(new TextDecoder().decode(body)).model)
				} catch {}
				const call = body === undefined ? '' : ` ${model} ${body.byteLength}`
				appendFileSync(process.argv[2] ?? '/dev/null', `${request.method} ${pathname} ${authorization}${call}\n`)
				if (pathname === '/v1/models') {
					return Response.json({
						data: [
							{ id: 'igloo-verify-model', object: 'model' },
							{ id: 'igloo-verify-unlisted', object: 'model' },
						],
						object: 'list',
					})
				}
				return pathname === '/v1/chat/completions' && request.method === 'POST'
					? Response.json({ choices: [], model, object: 'chat.completion' })
					: new Response('404 page not found\n', { status: 404 })
			},
			hostname: '127.0.0.1',
			port: 0,
		})
		process.stdout.write(`${server.port}\n`)
	EOF
	bun "$scratch/model-server.ts" "$scratch/model-server.log" >"$scratch/model-server-port" &
	model_server=$!
	for _ in $(seq 50); do [ -s "$scratch/model-server-port" ] && break; sleep 0.1; done
	model_port=$(head -1 "$scratch/model-server-port")
	cat >"$broker_config/igloo/igloo-policy.nix" <<EOF
{
  secrets = {
    IGLOO_VERIFY_BROKERED = {
      source = { file = "$broker_config/from-file"; };
      mode = "broker";
      profile = "github";
      hosts = [ "api.github.com" "github.com" "uploads.github.com" ];
      allow = [ "graphql" ];
      repos."git/git" = [ "fetch" "read" ];
      repos."git/git-scm.com" = [ "actions" "checks" "fetch" "issues" "pulls" "push" "read" "releases" ];
      projects = [ "$project" ];
    };
    IGLOO_VERIFY_INFERENCE = {
      source = { file = "$broker_config/from-file"; };
      mode = "broker";
      profile = "anthropic-messages";
      hosts = [ "api.anthropic.com" ];
      allow = [ "messages" ];
      projects = [ "$project" ];
    };
    IGLOO_VERIFY_CLOUD = {
      source = { file = "$broker_config/from-file"; };
      mode = "broker";
      profile = "runpod";
      hosts = [ "api.runpod.ai" "api.runpod.io" ];
      allow = [ "clusters" "invoke" "pods" "read" "registries" "secrets" "serverless" "templates" "volumes" ];
      projects = [ "$project" ];
    };
    IGLOO_VERIFY_PROFILE = {
      source = { file = "$broker_config/from-file"; };
      mode = "broker";
      profile = "igloo-verify";
      hosts = [ "gitlab.com" ];
      allow = [ "projects" ];
      projects = [ "$project" ];
    };
  };
  # A profile of the user layer's own, at a public host that refuses an
  # invalid key on a read it serves without one: its refusal is what shows
  # the key was sent, in the header the profile names.
  profiles.igloo-verify = {
    placeholders = [ "IGLOO_VERIFY_TOKEN" ];
    hosts."gitlab.com".send.header = "PRIVATE-TOKEN";
    allow.projects."gitlab.com" = [ { method = "GET"; path = "api/v4/projects"; } ];
  };
  modelServers.igloo-verify = {
    port = $model_port;
    models = [ "igloo-verify-model" ];
    projects = [ "$project" ];
  };
}
EOF
	# A list of one site besides what the grants reach: the profile's, so a
	# read no rule covers there goes on without the key. The broker is told
	# the sites and not how they were written, so what passes it here passes
	# it under internet too.
	printf '{ network = [ "gitlab.com" ]; }\n' >"$project/igloo-policy.nix"
	# The core is deflated, so the guest has no HTTPS client to prove the
	# broker's TLS names and the tunnel with. A content layer is how a project
	# adds one, which makes this both the fixture and a second use of the
	# content plane — and the module sits in the workspace, imported from the
	# project layer, because that is the one place outside the layers a
	# confined evaluation may read from.
	cat >"$project/workspace/igloo-verify-curl.nix" <<'EOF'
{ pkgs, ... }: { environment.systemPackages = [ pkgs.curl pkgs.runpodctl ]; }
EOF
	cat >"$project/igloo.nix" <<'EOF'
{ ... }: { imports = [ ./workspace/igloo-verify-curl.nix ]; }
EOF

	use_layer "$broker_config/igloo"
	if step up-broker -- "$repo/bin/igloo" up; then
		vm_up=yes
		verdict PASS up-broker "a VM with a brokered credential boots, and both extra units start"
	else
		verdict FAIL up-broker "it did not come up — read steps/up-broker.txt, then artifacts/logs/up-broker/"
	fi

	# Taken whatever happened: a broker that refused to start is exactly the case
	# these logs explain, and the unit properties say which option systemd
	# rejected.
	broker_unit=$(own_units 'igloo-*-broker.service' | head -1)
	tether_unit=$(own_units 'igloo-*-tether.service' | head -1)
	{
		echo "=== broker unit: ${broker_unit:-<none>}"
		[ -n "$broker_unit" ] && systemctl --user show "$broker_unit" \
			-p ActiveState -p SubState -p Result -p NRestarts -p ExecStart \
			-p NoNewPrivileges -p InaccessiblePaths \
			-p TemporaryFileSystem -p BindPaths -p BindReadOnlyPaths \
			-p CapabilityBoundingSet -p SystemCallFilter \
			-p RestrictAddressFamilies -p MemoryMax -p OOMScoreAdjust -p TasksMax \
			-p LimitNOFILE -p CPUQuotaPerSecUSec -p BindsTo -p After -p Restart -p StartLimitBurst \
			-p PrivateUsersEx -p PrivatePIDs -p ProcSubset -p PrivateIPC
		echo
		echo "=== tether unit: ${tether_unit:-<none>}"
		[ -n "$tether_unit" ] && systemctl --user show "$tether_unit" \
			-p ActiveState -p SubState -p Result -p NRestarts -p ExecStart \
			-p BindsTo -p After -p Restart -p StartLimitBurst \
			-p TemporaryFileSystem -p BindReadOnlyPaths -p PrivateNetwork \
			-p RestrictAddressFamilies -p MemoryDenyWriteExecute -p WorkingDirectory
	} >"$out/artifacts/broker-units.txt" 2>&1
	keep_boot up-broker

	if [ -n "$vm_up" ]; then
		# Every one of these is applied by an *unprivileged* user manager here,
		# and the ones that need privilege fail the unit rather than being
		# ignored. An active broker is the evidence that none of them was
		# refused.
		if grep -q '^ActiveState=active' "$out/artifacts/broker-units.txt"; then
			verdict PASS broker-confined "the confinement set is one an unprivileged user manager accepts"
		else
			verdict FAIL broker-confined "the broker unit is not active — artifacts/broker-units.txt names the property, logs/up-broker/broker.log the rest"
		fi

		# `LoadCredential=` is deliberately not among these. systemd renders it as
		# `[unprintable]` whether a credential was loaded, none was, or the unit
		# never existed — so it can neither confirm nor deny anything, and a check
		# reading it would pass for a broker holding nothing. That the credential
		# arrived is `broker-holds-credential` below, on the broker's own report.
		# The helper is the unit's ExecStart rather than a property, so this is
		# where the broker's own launch shows it ran under it.
		if grep -q "^ExecStart=.*igloo-landlock --connect-tcp 443 --connect-tcp 53 --connect-tcp $model_port -- " "$out/artifacts/broker-units.txt"; then
			verdict PASS broker-under-landlock "the broker's unit runs it under igloo-landlock, allowed TCP to 443, 53 and its model server's port alone"
		else
			verdict FAIL broker-under-landlock "the broker's ExecStart does not go through igloo-landlock — read artifacts/broker-units.txt"
		fi

		# The broker's own, since the tether's unit has an empty root too.
		broker_properties=$(sed -n '/^=== broker unit/,/^=== tether unit/p' "$out/artifacts/broker-units.txt")
		if grep -qx 'TemporaryFileSystem=/:ro' <<<"$broker_properties" &&
			grep -q '^BindReadOnlyPaths=/nix/store:/nix/store:rbind .*-/etc/resolv.conf:' <<<"$broker_properties" &&
			grep -q '^BindPaths=.*-broker:' <<<"$broker_properties"; then
			verdict PASS broker-properties "the confinement took effect, not merely parsed — an empty root, with the store, the resolver's files and its own socket directory bound in"
		else
			verdict FAIL broker-properties "a property did not survive to the running unit — read artifacts/broker-units.txt"
		fi

		# Unbounded unless policy bounds it, and the first process the kernel
		# kills when memory runs out: a score an unprivileged user manager may
		# raise for its own unit, though not lower.
		if grep -qx 'MemoryMax=infinity' "$out/artifacts/broker-units.txt" &&
			grep -qx 'OOMScoreAdjust=1000' "$out/artifacts/broker-units.txt"; then
			verdict PASS broker-oom-first "the broker's unit has no memory bound and the highest OOM score, on a running broker"
		else
			verdict FAIL broker-oom-first "read MemoryMax and OOMScoreAdjust in artifacts/broker-units.txt"
		fi

		# What keeps the broker from the user's other programs is a namespace
		# apiece, so each is read off the running process rather than its unit:
		# its own user, mount, PID and IPC namespaces, as PID 1 of its own, and
		# the host's network, which it needs to reach its upstreams. Then what
		# its root holds: its credential and its socket, and not the home
		# directory, what is in the VM's runtime directory — QEMU's control
		# socket and the copy of the credential staged for the broker — what
		# is in another VM's, whether it was there before the broker started or
		# made after, or the session's sockets, which start units for the
		# asking. Each is there on the host, so its absence is the broker's
		# alone; the session bus is looked for only on a host that has one.
		# Last, every other socket under /run, the system's services among
		# them, counted on the host and in its root, its own aside. A count
		# rather than a list, since the names would say what the host runs.
		broker_id=${broker_unit#igloo-}
		broker_id=${broker_id%-broker.service}
		broker_runtime="$XDG_RUNTIME_DIR/igloo/$broker_id"
		stage_other_vm "$siblings-after"
		hidden=(
			"QEMU's control socket" "$broker_runtime/control.socket"
			'the staged credential' "$broker_runtime/broker-credentials/IGLOO_VERIFY_BROKERED"
			'the TLS key where the project keeps it' "$project/.igloo/tls/key.pem"
		)
		for when in before after; do
			hidden+=(
				"the credential of a VM made $when the broker" "$siblings-$when/broker-credentials/IGLOO_VERIFY_BROKERED"
				"the control socket of a VM made $when the broker" "$siblings-$when/control.socket"
				"the broker socket of a VM made $when the broker" "$siblings-$when-broker/http.sock"
			)
		done
		hidden+=("the user manager's socket" "$XDG_RUNTIME_DIR/systemd/private")
		[ -S "$XDG_RUNTIME_DIR/bus" ] && hidden+=('the session bus' "$XDG_RUNTIME_DIR/bus")
		{
			broker_pid=$(systemctl --user show -P MainPID "$broker_unit")
			confinement "$broker_pid" \
				'its credential' "$(credentials_of "$broker_pid")/IGLOO_VERIFY_BROKERED" \
				'its TLS key' "$(credentials_of "$broker_pid")/broker.tls-key" \
				'its socket' "$broker_runtime-broker/http.sock" \
				'the home directory' "$HOME" \
				"${hidden[@]}"
			for ((at = 1; at < ${#hidden[@]}; at += 2)); do
				[ -e "${hidden[at]}" ] && echo "on the host: ${hidden[at - 1]}"
			done
			echo "sockets under /run on the host: $(find /run -type s 2>/dev/null | wc -l)"
			echo "sockets under /run in its root: $(find "/proc/$broker_pid/root/run" -type s 2>/dev/null | grep -Fvc "$broker_runtime-broker/")"
		} >"$out/artifacts/broker-confinement.txt" 2>&1
		if grep -q '^NSpid:.*[[:space:]]1$' "$out/artifacts/broker-confinement.txt" &&
			[ "$(grep -c '^namespace .* private$' "$out/artifacts/broker-confinement.txt")" = 4 ] &&
			grep -qx 'namespace net shared' "$out/artifacts/broker-confinement.txt"; then
			verdict PASS broker-namespaces "the broker runs as PID 1 in user, mount, PID and IPC namespaces of its own, on the host's network"
		else
			verdict FAIL broker-namespaces "read artifacts/broker-confinement.txt for the broker's PID and namespaces"
		fi
		expected=$(
			printf '%s\n' 'its credential present' 'its TLS key present' 'its socket present' \
				'the home directory absent'
			for ((at = 0; at < ${#hidden[@]}; at += 2)); do echo "${hidden[at]} absent"; done
		)
		if [ "$(grep -E ' (present|absent)$' "$out/artifacts/broker-confinement.txt")" = "$expected" ] &&
			[ "$(grep -c '^on the host: ' "$out/artifacts/broker-confinement.txt")" = $((${#hidden[@]} / 2)) ] &&
			grep -qx 'sockets under /run in its root: 0' "$out/artifacts/broker-confinement.txt" &&
			! grep -qx 'sockets under /run on the host: 0' "$out/artifacts/broker-confinement.txt"; then
			verdict PASS broker-paths "the broker holds its credential, its TLS key and its socket, and finds the home directory, QEMU's control socket, the staged credential, the project's copy of the TLS key, two other VMs' credentials and sockets, the session's sockets and every other socket under /run missing, though all are on the host"
		else
			verdict FAIL broker-paths "read artifacts/broker-confinement.txt for what the broker's root holds"
		fi

		# The broker's environment is more than what it could disclose: a proxy
		# or the certificates to trust behind it, set there, would carry its
		# requests and their credentials, or vouch for the upstream they reach.
		environment_counts "$broker_pid" >"$out/artifacts/broker-environment.txt" 2>&1
		if grep -qx "the user manager's names, PATH and bash's own aside: 0" "$out/artifacts/broker-environment.txt"; then
			verdict NOTE broker-environment "not checked: the user manager holds no variable but PATH"
		elif grep -qx 'of them, held by the process: 0' "$out/artifacts/broker-environment.txt"; then
			verdict PASS broker-environment "the broker holds none of the user manager's environment, so no proxy or trusted certificate set there reaches its requests"
		else
			verdict FAIL broker-environment "the broker holds some of the user manager's environment — read artifacts/broker-environment.txt"
		fi

		# The tether is an ssh client of a server the guest controls. Read off
		# its running process: PID 1 in user, mount, PID, network and IPC
		# namespaces of its own, under seccomp, with the broker's socket it
		# forwards to and the key it was handed in its root, and not the home
		# directory, the project's own copy of that key, the VM's runtime
		# directory or the brokered credential in it, another VM's runtime and
		# broker directories, or the user manager's socket.
		tether_id=${tether_unit#igloo-}
		tether_id=${tether_id%-tether.service}
		tether_runtime="$XDG_RUNTIME_DIR/igloo/$tether_id"
		forward_confinement "$(systemctl --user show -P MainPID "$tether_unit")" \
			"the broker's socket" "$tether_runtime-broker/http.sock" \
			'the home directory' "$HOME" \
			"the project's key" "$project/.igloo/ssh/id" \
			"the VM's runtime directory" "$tether_runtime" \
			'the brokered credential' "$tether_runtime/broker-credentials/IGLOO_VERIFY_BROKERED" \
			"another VM's runtime directory" "$siblings-before" \
			"another VM's broker directory" "$siblings-before-broker" \
			"the user manager's socket" "$XDG_RUNTIME_DIR/systemd/private" \
			>"$out/artifacts/tether-confinement.txt" 2>&1
		expected=$(printf '%s\n' 'its key present' "the broker's socket present" \
			'the home directory absent' "the project's key absent" \
			"the VM's runtime directory absent" 'the brokered credential absent' \
			"another VM's runtime directory absent" "another VM's broker directory absent" \
			"the user manager's socket absent")
		if grep -q '^NSpid:.*[[:space:]]1$' "$out/artifacts/tether-confinement.txt" &&
			grep -q '^Seccomp:[[:space:]]*2$' "$out/artifacts/tether-confinement.txt" &&
			[ "$(grep -c '^namespace .* private$' "$out/artifacts/tether-confinement.txt")" = 5 ] &&
			[ "$(grep -E ' (present|absent)$' "$out/artifacts/tether-confinement.txt")" = "$expected" ]; then
			verdict PASS tether-confined "the tether runs as PID 1 in user, mount, PID, network and IPC namespaces of its own under seccomp, holding its key and the broker's socket, and finds the home directory, the VM's runtime directory, the brokered credential, another VM's directories and the user manager's socket missing"
		else
			verdict FAIL tether-confined "read artifacts/tether-confinement.txt, and the tether unit in artifacts/broker-units.txt"
		fi

		# The value went in as a path and must appear nowhere else. `systemctl
		# show` is the readback that would expose a SetCredential= value, so it
		# is searched too, along with the broker's own log and the process table.
		{
			echo "=== broker.log"
			cat "$(boot_log broker.log)" 2>&1
			echo
			echo "=== the value anywhere in the unit's properties"
			[ -n "$broker_unit" ] && systemctl --user show "$broker_unit" |
				grep -c 'brokered-value-never-in-the-guest'
			echo "=== the value anywhere in any process argv"
			grep -rl 'brokered-value-never-in-the-guest' /proc/[0-9]*/cmdline 2>/dev/null | wc -l
		} >"$out/artifacts/broker-credential.txt" 2>&1

		if grep -q 'IGLOO_VERIFY_BROKERED' "$out/artifacts/broker-credential.txt" &&
			! grep -q 'brokered-value-never-in-the-guest' "$(boot_log broker.log)"; then
			verdict PASS broker-holds-credential "the broker reports holding it by name and never logs the value"
		else
			verdict FAIL broker-holds-credential "read artifacts/broker-credential.txt — either it did not arrive, or the value was logged"
		fi

		# ------------------------------------------------- what QEMU can open --
		#
		# QEMU's unit sees the store, this VM's runtime directory, its disk if it has one, and two devices.
		# Asked over its own control socket to open files, which it does with its
		# own open(), it has to find each of these missing: one in the home
		# directory, one under /tmp, one in another VM's runtime directory, and
		# the home directory again through the root of a process outside its
		# namespaces. The brokered credential in its own directory is there but
		# refused, and a file of its own opens, which shows the probe can open
		# anything at all. Outcomes only: QEMU's errors repeat the path.
		section "what QEMU can open"
		qemu_unit=$(own_units 'igloo-*-qemu.service' | head -1)
		vm_id=${qemu_unit#igloo-}
		vm_id=${vm_id%-qemu.service}
		runtime="$XDG_RUNTIME_DIR/igloo/$vm_id"
		home_probe=$(mktemp "$HOME/.igloo-verify-probe.XXXXXX")
		other_vm="$XDG_RUNTIME_DIR/igloo/igloo-verify-other-vm"
		mkdir -p "$other_vm"
		for file in "$home_probe" "$scratch/qemu-probe" "$other_vm/probe"; do echo probe >"$file"; done
		cat >"$scratch/qmp-open.ts" <<-'EOF'
			// qmp-open <socket> <path>... — whether KVM is in use, then for each
			// path "opened" or QEMU's reason for not opening it, path removed.
			const [socket = '', ...paths] = process.argv.slice(2)
			const lines: string[] = []
			let buffered = ''
			let wake = () => {}
			const conn = await Bun.connect({
				unix: socket,
				socket: {
					data(_socket, chunk) {
						buffered += chunk.toString()
						for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
							lines.push(buffered.slice(0, at))
							buffered = buffered.slice(at + 1)
						}
						wake()
					},
				},
			})
			const reply = async (): Promise<any> => {
				for (;;) {
					const line = lines.shift()
					if (line === undefined) await new Promise<void>(resolve => (wake = resolve))
					else if (!('event' in JSON.parse(line))) return JSON.parse(line)
				}
			}
			const ask = (command: object) => (conn.write(`${JSON.stringify(command)}\n`), reply())
			await reply()
			await ask({ execute: 'qmp_capabilities' })
			const kvm = await ask({ execute: 'query-kvm' })
			console.log(kvm.return?.enabled === true ? 'kvm enabled' : 'kvm not enabled')
			for (const [index, filename] of paths.entries()) {
				const answer = await ask({
					arguments: { driver: 'file', filename, 'node-name': `igloo-verify-${index}`, 'read-only': true },
					execute: 'blockdev-add',
				})
				console.log('return' in answer ? 'opened' : String(answer.error?.desc).replace(/.*: /, ''))
			}
			conn.end()
		EOF
		{
			bun "$scratch/qmp-open.ts" "$runtime/control.socket" \
				"$runtime/store-paths" \
				"$home_probe" \
				"$scratch/qemu-probe" \
				"$other_vm/probe" \
				"$runtime/broker-credentials/IGLOO_VERIFY_BROKERED" \
				"/proc/$$/root$home_probe" |
				paste - <(printf '%s\n' '' 'its own runtime directory' 'the home directory' \
					'/tmp' "another VM's runtime directory" 'the brokered credential' \
					'the home directory, through /proc/<pid>/root of this script')
			qemu_pid=$(systemctl --user show -P MainPID "$qemu_unit")
			for ns in user mnt pid net ipc; do
				if [ "$(readlink "/proc/$qemu_pid/ns/$ns")" = "$(readlink "/proc/$$/ns/$ns")" ]; then
					echo "namespace $ns shared"
				else
					echo "namespace $ns private"
				fi
			done
		} >"$out/artifacts/qemu-reach.txt" 2>&1
		rm -rf "$home_probe" "$other_vm"

		expected=$(printf '%s\n' opened 'No such file or directory' 'No such file or directory' \
			'No such file or directory' 'Permission denied' 'No such file or directory')
		if [ "$(sed -n '2,7p' "$out/artifacts/qemu-reach.txt" | cut -f1)" = "$expected" ]; then
			verdict PASS qemu-confined "QEMU opens its own files and finds the home directory, /tmp and another VM's directory missing, and the brokered credential refused"
		else
			verdict FAIL qemu-confined "QEMU's view is not the one its unit sets out — read artifacts/qemu-reach.txt"
		fi
		if grep -qx 'kvm enabled' <(cut -f1 "$out/artifacts/qemu-reach.txt") &&
			[ "$(grep -c '^namespace .* private$' "$out/artifacts/qemu-reach.txt")" = 5 ]; then
			verdict PASS qemu-namespaces "confined QEMU still runs the guest under KVM, in user, mount, PID, network and IPC namespaces of its own — and the vsock it was reached over crosses them"
		else
			verdict FAIL qemu-namespaces "read artifacts/qemu-reach.txt for KVM and the namespaces"
		fi

		# QEMU reads its own environment, so whatever of the user manager's it
		# holds, a guest that escaped into it holds too.
		environment_counts "$qemu_pid" >"$out/artifacts/qemu-environment.txt" 2>&1
		if grep -qx "the user manager's names, PATH and bash's own aside: 0" "$out/artifacts/qemu-environment.txt"; then
			verdict NOTE qemu-environment "not checked: the user manager holds no variable but PATH"
		elif grep -qx 'of them, held by the process: 0' "$out/artifacts/qemu-environment.txt"; then
			verdict PASS qemu-environment "QEMU holds none of the user manager's environment"
		else
			verdict FAIL qemu-environment "QEMU holds some of the user manager's environment — read artifacts/qemu-environment.txt"
		fi

		if [ -n "$cid" ]; then
			{
				echo "=== the guest's end of the tether"
				guest 'ss -ltn "sport = :3128" 2>&1 || cat /proc/net/tcp | head -3'
				echo
				# The broker's own port serves model servers alone; a profile's hosts
				# are answered by name. One this VM holds no grant for is refused.
				echo "=== a model server no grant names, asked for through it, which the broker must refuse"
				guest 'exec 3<>/dev/tcp/127.0.0.1/3128 && printf "GET /local/igloo-verify-absent/v1/models HTTP/1.0\r\n\r\n" >&3 && cat <&3'
				echo
				echo "=== and the brokered value must not be anywhere in the guest"
				guest 'ls /run/credentials/@system/ 2>&1; grep -rl brokered-value-never-in-the-guest /run /etc /root 2>/dev/null | head'
			} >"$out/artifacts/tether.txt" 2>&1

			if grep -q 'no model server named igloo-verify-absent is brokered for this VM' "$out/artifacts/tether.txt"; then
				verdict PASS tether-reaches-broker "a guest process reaches the broker over the tether, and the broker refuses what no grant names"
			else
				verdict FAIL tether-reaches-broker "the guest did not reach the broker — artifacts/tether.txt says whether the port was even bound"
			fi

			# ------------------------------------------------ the github profile's git --
			#
			# Everything from here reaches a real upstream, which no test does.
			# The token is deliberately invalid: that leaves exactly one link
			# unproven — that a *valid* token authenticates — and proves every
			# other one, including that the broker's own TLS egress works and
			# that a 401 does not reach git.
			section "the github profile's git"
			{
				echo "=== the rewrite the guest was given"
				guest 'git config --list --system 2>&1 | grep -i insteadof'
				echo
				echo "=== a granted repository, over its own https URL"
				guest 'GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/git/git 2>&1 | head -5'
				echo
				echo "=== the same repository written as an SSH remote"
				guest 'GIT_TERMINAL_PROMPT=0 git ls-remote git@github.com:git/git.git 2>&1 | head -5'
				echo
				echo "=== a repository the grant does not name"
				guest 'GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/torvalds/linux 2>&1 | head -5'
				echo
				# Copied here because the boot record was kept before any of the
				# above ran.
				echo "=== the tunnel's hand-offs to the broker, from its log"
				grep '"answered":true' "$(boot_log broker.log)"
			} >"$out/artifacts/github-git.txt" 2>&1

			# Read from the guest rather than from the attribute set mkRunner
			# writes: what git reads is the INI `programs.git.config` renders it
			# as.
			if grep -qi 'url.https://github.com/.insteadof=git@github.com:' "$out/artifacts/github-git.txt"; then
				verdict PASS guest-git-rewrite "the guest's system git config sends GitHub's SSH remotes to the https URL the broker answers"
			else
				verdict FAIL guest-git-rewrite "the rewrite is not in the guest's git config — read artifacts/github-git.txt"
			fi

			# The tunnel joined each connection to github.com to the broker's own
			# TLS listener rather than to GitHub.
			if grep -q '"answered":true,"event":"tunnel-open","id":[0-9]*,"target":"github.com:443"' "$out/artifacts/github-git.txt"; then
				verdict PASS github-git-answered "the guest's connections to github.com reached the broker's own TLS listener, not GitHub"
			else
				verdict FAIL github-git-answered "no connection to github.com was answered by the broker — read artifacts/github-git.txt"
			fi

			# What the project keeps for that listener: the authority the guest
			# trusts, the certificate and its key, and not the authority's key.
			{
				echo "=== .igloo/tls"
				ls "$project/.igloo/tls"
				echo "=== modes, of the directory and the key"
				stat -c '%a' "$project/.igloo/tls" "$project/.igloo/tls/key.pem"
			} >"$out/artifacts/broker-tls.txt" 2>&1
			if [ "$(sed -n '2,4p' "$out/artifacts/broker-tls.txt")" = "$(printf '%s\n' authority.pem certificate.pem key.pem)" ] &&
				[ "$(sed -n '6,7p' "$out/artifacts/broker-tls.txt")" = "$(printf '%s\n' 700 600)" ]; then
				verdict PASS broker-tls-kept "the project keeps the authority, the certificate and its key, readable by its owner alone, and no key that signs"
			else
				verdict FAIL broker-tls-kept "read artifacts/broker-tls.txt"
			fi

			# The whole chain in one line: tunnel, the broker's TLS listener and
			# the authority the guest trusts, grant, credential injection, TLS to
			# github.com, and the answer relayed back.
			if grep -q "refused IGLOO_VERIFY_BROKERED" "$out/artifacts/github-git.txt"; then
				verdict PASS github-git-reaches-upstream "a guest clone reaches github.com through the broker, which reports its own credential being refused"
			else
				verdict FAIL github-git-reaches-upstream "the request did not reach the upstream — read artifacts/github-git.txt, then logs/up-broker/broker.log"
			fi

			# git prompts for a username on a 401 whatever the headers say, so an
			# upstream that rejects the broker's token must not be relayed as one.
			if grep -qi 'could not read Username\|Username for' "$out/artifacts/github-git.txt"; then
				verdict FAIL github-git-no-prompt "git asked the guest for a credential, which means a 401 was relayed"
			else
				verdict PASS github-git-no-prompt "a rejected credential is the broker's error, not a prompt inside the guest"
			fi

			if grep -q 'not a repository this VM may fetch' "$out/artifacts/github-git.txt"; then
				verdict PASS github-git-scopes-repos "a repository outside the grant is refused by name"
			else
				verdict FAIL github-git-scopes-repos "an ungranted repository was not refused — read artifacts/github-git.txt"
			fi

			# Pushes, each a dry run: git asks for the push's ref advertisement
			# and sends nothing more. The one to the repository listed for `push`
			# goes to GitHub with the same invalid token, so it comes back
			# refused; the others never leave the broker.
			{
				echo "=== a push to the repository the grant may push to"
				guest 'cd /tmp && rm -rf pushing && git init -q pushing && cd pushing && git -c user.name=igloo-verify -c user.email=igloo-verify@invalid commit -q --allow-empty -m probe && GIT_TERMINAL_PROMPT=0 git push --dry-run https://github.com/git/git-scm.com HEAD:refs/heads/igloo-verify-probe 2>&1 | head -5'
				echo
				echo "=== a push to one it may only fetch"
				guest 'cd /tmp/pushing && GIT_TERMINAL_PROMPT=0 git push --dry-run https://github.com/git/git HEAD:refs/heads/igloo-verify-probe 2>&1 | head -5'
				echo
				echo "=== a push to one it does not name"
				guest 'cd /tmp/pushing && GIT_TERMINAL_PROMPT=0 git push --dry-run https://github.com/torvalds/linux HEAD:refs/heads/igloo-verify-probe 2>&1 | head -5'
				echo
				echo "=== the pushes the broker allowed, from its log"
				grep '"event":"allow".*"operation":"push' "$(boot_log broker.log)"
			} >"$out/artifacts/github-push.txt" 2>&1
			if grep -q 'refused IGLOO_VERIFY_BROKERED; .* not scoped to git/git-scm.com' "$out/artifacts/github-push.txt" &&
				grep -q '"operation":"push-refs","profile":"github","rule":"git push","set":"push","scope":"git/git-scm.com"' "$out/artifacts/github-push.txt"; then
				verdict PASS github-push-reaches-upstream "a push to a repository listed for push reaches github.com through the broker, which reports its own credential being refused, and is logged as the push set's"
			else
				verdict FAIL github-push-reaches-upstream "read artifacts/github-push.txt, then logs/up-broker/broker.log"
			fi
			if grep -qx 'remote: broker: this VM may fetch git/git, not push to it' "$out/artifacts/github-push.txt" &&
				grep -q 'torvalds/linux is not a repository this VM may push to' "$out/artifacts/github-push.txt"; then
				verdict PASS github-push-refuses "a push to a repository the grant may only fetch, and to one it does not name, is refused at the first request, each with its reason, which git prints as text"
			else
				verdict FAIL github-push-refuses "read artifacts/github-push.txt"
			fi

			# GitHub's REST API, answered by the broker as github.com is. The
			# token is the same invalid one, so a granted read reaching GitHub
			# comes back as GitHub refusing the broker's credential. The broker
			# refuses there in JSON, {"message":"broker: <reason>"}, so a reason
			# that has to end where the message does is matched to its closing
			# quote.
			{
				echo "=== the token gh is given"
				guest 'printenv GH_TOKEN 2>&1'
				echo
				echo "=== a read under the granted repository"
				guest 'timeout 30 curl -sS https://api.github.com/repos/git/git 2>&1 | head -3'
				echo
				echo "=== a read under a repository the grant does not name"
				guest 'timeout 30 curl -sS https://api.github.com/repos/torvalds/linux 2>&1 | head -3'
				echo
				echo "=== a write under the repository the grant may write"
				guest 'timeout 30 curl -sS -X POST -H "Content-Type: application/json" -d "{\"title\":\"igloo-verify\"}" https://api.github.com/repos/git/git-scm.com/issues 2>&1 | head -3'
				echo
				echo "=== writes to one it may only read, to one it does not name, and of a webhook and a secret to the one it may write"
				guest 'timeout 30 curl -sS -X POST -d "{}" https://api.github.com/repos/git/git/issues 2>&1 | head -3'
				guest 'timeout 30 curl -sS -X POST -d "{}" https://api.github.com/repos/torvalds/linux/issues 2>&1 | head -3'
				guest 'timeout 30 curl -sS -X POST -d "{}" https://api.github.com/repos/git/git-scm.com/hooks 2>&1 | head -3'
				guest 'timeout 30 curl -sS -X PUT -d "{}" https://api.github.com/repos/git/git-scm.com/actions/secrets/X 2>&1 | head -3'
				echo
				echo "=== an asset uploaded to a release of the repository the grant may write"
				guest 'timeout 30 curl -sS -X POST -H "Content-Type: text/plain" --data-binary igloo-verify "https://uploads.github.com/repos/git/git-scm.com/releases/1/assets?name=igloo-verify.txt" 2>&1 | head -3'
				echo
				echo "=== an asset uploaded to a release of one it may only read"
				guest 'timeout 30 curl -sS -X POST -H "Content-Type: text/plain" --data-binary igloo-verify "https://uploads.github.com/repos/git/git/releases/1/assets?name=igloo-verify.txt" 2>&1 | head -3'
				echo
				echo "=== a new gist, and the account's repositories"
				guest 'timeout 30 curl -sS -X POST -d "{}" https://api.github.com/gists 2>&1 | head -3'
				guest 'timeout 30 curl -sS https://api.github.com/user/repos 2>&1 | head -3'
				echo
				echo "=== a GraphQL query"
				guest 'timeout 30 curl -sS -H "Content-Type: application/json" -d "{\"query\":\"query{viewer{login}}\"}" https://api.github.com/graphql 2>&1 | head -3'
				echo
				echo "=== the API's root"
				guest 'timeout 30 curl -sS https://api.github.com/ 2>&1 | head -3'
			} >"$out/artifacts/github-api.txt" 2>&1
			# What the guest is told of those refusals, by its own command: what it
			# sent, without the query, and the reason, and never the credential.
			guest 'timeout 30 curl -sS "https://api.github.com/user/repos?igloo_verify=query" >/dev/null 2>&1; igloo-refused 2>&1' >"$out/artifacts/github-refused.txt" 2>&1
			if grep -qE '^[0-9T:Z-]+  GET https://api\.github\.com/user/repos  GET /user/repos is not something this VM may do through api\.github\.com$' "$out/artifacts/github-refused.txt" &&
				! grep -qE 'igloo_verify|IGLOO_VERIFY_BROKERED' "$out/artifacts/github-refused.txt"; then
				verdict PASS guest-lists-request-refusal "igloo-refused in the guest lists a refused request by what the guest sent and the reason, with neither its query nor the credential"
			else
				verdict FAIL guest-lists-request-refusal "read artifacts/github-refused.txt"
			fi

			if grep -qx 'igloo-broker-holds-the-real-key' "$out/artifacts/github-api.txt"; then
				verdict PASS github-api-placeholder "the guest's GH_TOKEN is the placeholder, which the broker replaces"
			else
				verdict FAIL github-api-placeholder "read artifacts/github-api.txt"
			fi
			# A read is refused as scoped to its repository, a GraphQL query as
			# scoped to no repository, since nothing in its path names one.
			if grep -q 'api.github.com refused IGLOO_VERIFY_BROKERED; .* not scoped to git/git"' "$out/artifacts/github-api.txt"; then
				verdict PASS github-api-reaches-upstream "a read through the API reaches api.github.com through the broker, which reports its own credential being refused"
			else
				verdict FAIL github-api-reaches-upstream "read artifacts/github-api.txt, then logs/up-broker/broker.log"
			fi
			if grep -q 'api.github.com refused IGLOO_VERIFY_BROKERED; .* not scoped to this request' "$out/artifacts/github-api.txt"; then
				verdict PASS github-graphql-reaches-upstream "a GraphQL query reaches api.github.com through the broker with its credential, bounded by no repository"
			else
				verdict FAIL github-graphql-reaches-upstream "read artifacts/github-api.txt, then logs/up-broker/broker.log"
			fi
			# Sent without the credential, the root would be GitHub's own answer.
			root_said=$(after_header "$out/artifacts/github-api.txt" "=== the API's root")
			case $root_said in
			*'api.github.com refused IGLOO_VERIFY_BROKERED'*)
				verdict PASS github-api-root "the API's root, where gh auth status reads a token's scopes, is asked with the broker's credential"
				;;
			*)
				verdict FAIL github-api-root "read artifacts/github-api.txt"
				;;
			esac
			if grep -qxF '{"message":"broker: GET /repos/torvalds/linux is not something this VM may do for torvalds/linux through api.github.com"}' "$out/artifacts/github-api.txt" &&
				grep -q 'POST /gists is not something this VM may do through api.github.com' "$out/artifacts/github-api.txt" &&
				grep -q 'GET /user/repos is not something this VM may do through api.github.com' "$out/artifacts/github-api.txt"; then
				verdict PASS github-api-refuses "another repository, a new gist and the account's repositories are refused through the API, each with its reason as the message of a JSON body, as GitHub writes an error"
			else
				verdict FAIL github-api-refuses "read artifacts/github-api.txt"
			fi
			write_said=$(after_header "$out/artifacts/github-api.txt" "=== a write under the repository the grant may write")
			case $write_said in
			*'api.github.com refused IGLOO_VERIFY_BROKERED; '*' not scoped to git/git-scm.com"'*)
				verdict PASS github-api-write-reaches-upstream "a write under a repository listed for issues reaches api.github.com through the broker, which reports its own credential being refused"
				;;
			*)
				verdict FAIL github-api-write-reaches-upstream "read artifacts/github-api.txt, then logs/up-broker/broker.log"
				;;
			esac
			if grep -q 'POST /repos/git/git/issues is not something this VM may do through api.github.com, which allows GET, HEAD there' "$out/artifacts/github-api.txt" &&
				grep -q 'POST /repos/torvalds/linux/issues is not something this VM may do for torvalds/linux through api.github.com' "$out/artifacts/github-api.txt" &&
				grep -q 'POST /repos/git/git-scm.com/hooks is not something this VM may do through api.github.com, which allows GET, HEAD there' "$out/artifacts/github-api.txt" &&
				grep -q 'PUT /repos/git/git-scm.com/actions/secrets/X is not something this VM may do through api.github.com, which allows GET, HEAD there' "$out/artifacts/github-api.txt"; then
				verdict PASS github-api-write-refuses "a write through the API to a repository listed only for read, and to one the grant does not name, is refused, and so are a webhook and a secret for the one listed for every set, each with its reason"
			else
				verdict FAIL github-api-write-refuses "read artifacts/github-api.txt"
			fi
			upload_said=$(after_header "$out/artifacts/github-api.txt" "=== an asset uploaded to a release of the repository")
			case $upload_said in
			*'uploads.github.com refused IGLOO_VERIFY_BROKERED; '*' not scoped to git/git-scm.com"'*)
				verdict PASS github-upload-reaches-upstream "an asset uploaded to a release of a repository listed for releases reaches uploads.github.com through the broker, which reports its own credential being refused"
				;;
			*)
				verdict FAIL github-upload-reaches-upstream "read artifacts/github-api.txt, then logs/up-broker/broker.log"
				;;
			esac
			upload_refused=$(after_header "$out/artifacts/github-api.txt" "=== an asset uploaded to a release of one it may only read")
			case $upload_refused in
			*'POST /repos/git/git/releases/1/assets is not something this VM may do for git/git through uploads.github.com'*)
				verdict PASS github-upload-refuses "an asset uploaded to a release of a repository listed only for read is refused, with its reason"
				;;
			*)
				verdict FAIL github-upload-refuses "read artifacts/github-api.txt"
				;;
			esac

			# ---------------------------------------------- the runpod profile --
			#
			# Runpod's API, through igloo's runpod profile with every set
			# chosen, answered by the broker by name. The key is the same
			# invalid one, so a request reaching Runpod comes back as Runpod
			# refusing the broker's credential, and a call of an endpoint that
			# does not exist as Runpod's own 404: nothing here creates or spends
			# anything. runpodctl, which the content layer installs as a user
			# would, is Go, which verifies against the system's authorities and
			# takes its proxy from HTTPS_PROXY, so it reaching Runpod shows both
			# reach it.
			section "the runpod profile"
			{
				echo "=== the key the guest's clients read, and their CLI, from the content layer"
				guest 'printenv RUNPOD_API_KEY 2>&1; command -v runpodctl 2>&1'
				echo
				echo "=== a read through the REST API"
				guest 'timeout 30 curl -sS https://api.runpod.io/v2/pods 2>&1 | head -3'
				echo
				echo "=== a GraphQL query of the balance"
				guest 'timeout 30 curl -sS -H "Content-Type: application/json" -d "{\"query\":\"query{myself{clientBalance}}\"}" https://api.runpod.io/graphql 2>&1 | head -3'
				echo
				echo "=== a GraphQL mutation that would mint a key"
				guest 'timeout 30 curl -sS -H "Content-Type: application/json" -d "{\"query\":\"mutation{createApiKey{id}}\"}" https://api.runpod.io/graphql 2>&1 | head -3'
				echo
				echo "=== a GraphQL read of a registry's login"
				guest 'timeout 30 curl -sS -H "Content-Type: application/json" -d "{\"query\":\"query{myself{containerRegistryCreds{registryAuth}}}\"}" https://api.runpod.io/graphql 2>&1 | head -3'
				echo
				echo "=== an invitation to the account's organization"
				guest 'timeout 30 curl -sS -X POST -H "Content-Type: application/json" -d "{}" https://api.runpod.io/v2/organization/invites 2>&1 | head -3'
				echo
				echo "=== a call of a serverless endpoint that does not exist"
				guest 'timeout 30 curl -sS https://api.runpod.ai/v2/igloo-verify/health 2>&1 | head -3'
				echo
				echo "=== runpodctl, reading the account"
				guest 'timeout 60 runpodctl user 2>&1 | head -5 | tr "\n" " "; echo'
				echo
				echo "=== runpodctl, listing pods through the REST API"
				guest 'timeout 60 runpodctl pod list 2>&1 | head -5 | tr "\n" " "; echo'
				echo
				# The broker's log is live, unlike the boot record kept above.
				echo "=== the tunnel's hand-offs to the broker for Runpod's names, from its log"
				grep '"answered":true' "$(boot_log broker.log)" | grep 'runpod'
			} >"$out/artifacts/runpod.txt" 2>&1
			if grep -qx 'igloo-broker-holds-the-real-key' "$out/artifacts/runpod.txt" &&
				grep -q '/runpodctl$' "$out/artifacts/runpod.txt"; then
				verdict PASS runpod-guest "RUNPOD_API_KEY is the profile's placeholder, which the broker replaces, and runpodctl is the content layer's"
			else
				verdict FAIL runpod-guest "read artifacts/runpod.txt"
			fi
			if grep -q '"answered":true,"event":"tunnel-open","id":[0-9]*,"target":"api.runpod.io:443"' "$out/artifacts/runpod.txt" &&
				grep -q '"answered":true,"event":"tunnel-open","id":[0-9]*,"target":"api.runpod.ai:443"' "$out/artifacts/runpod.txt"; then
				verdict PASS runpod-answered "the guest's connections to api.runpod.io and api.runpod.ai reached the broker's own TLS listener, not Runpod"
			else
				verdict FAIL runpod-answered "read artifacts/runpod.txt, then logs/up-broker/broker.log"
			fi
			read_said=$(after_header "$out/artifacts/runpod.txt" "=== a read through the REST API")
			query_said=$(after_header "$out/artifacts/runpod.txt" "=== a GraphQL query of the balance")
			case "$read_said|$query_said" in
			*'api.runpod.io refused IGLOO_VERIFY_CLOUD'*'|'*'api.runpod.io refused IGLOO_VERIFY_CLOUD'*)
				verdict PASS runpod-reaches-upstream "a REST read and a GraphQL query reach api.runpod.io through the broker, which reports its own credential being refused"
				;;
			*)
				verdict FAIL runpod-reaches-upstream "read artifacts/runpod.txt, then logs/up-broker/broker.log"
				;;
			esac
			if grep -qxF '{"message":"broker: a mutation writes, and this VM may only read through GraphQL; write through the REST API instead"}' "$out/artifacts/runpod.txt" &&
				grep -qxF '{"message":"broker: the query names registryAuth, which holds a credential, so it is not sent"}' "$out/artifacts/runpod.txt"; then
				verdict PASS runpod-graphql-refuses "a GraphQL mutation, which could mint a key, and a query naming a registry's login are refused before reaching Runpod, each with its reason"
			else
				verdict FAIL runpod-graphql-refuses "read artifacts/runpod.txt"
			fi
			if grep -qxF '{"message":"broker: POST /v2/organization/invites is not something this VM may do through api.runpod.io, which allows GET, HEAD there"}' "$out/artifacts/runpod.txt"; then
				verdict PASS runpod-rest-refuses "an invitation to the account's organization is refused through the REST API, with its reason"
			else
				verdict FAIL runpod-rest-refuses "read artifacts/runpod.txt"
			fi
			invoke_said=$(after_header "$out/artifacts/runpod.txt" "=== a call of a serverless endpoint")
			case $invoke_said in
			*'endpoint not found'*)
				verdict PASS runpod-invoke-reaches-upstream "a call of a serverless endpoint reaches api.runpod.ai through the broker, which answers that there is no such endpoint"
				;;
			*)
				verdict FAIL runpod-invoke-reaches-upstream "read artifacts/runpod.txt, then logs/up-broker/broker.log"
				;;
			esac
			cli_said=$(after_header "$out/artifacts/runpod.txt" "=== runpodctl, reading the account")
			case $cli_said in
			*'refused IGLOO_VERIFY_CLOUD'*)
				verdict PASS runpodctl-through-broker "runpodctl reaches Runpod through the tunnel, trusting the broker's authority, and shows the broker's reason"
				;;
			*)
				verdict FAIL runpodctl-through-broker "read artifacts/runpod.txt: an x509 error means runpodctl did not trust the broker's authority"
				;;
			esac
			cli_rest_said=$(after_header "$out/artifacts/runpod.txt" "=== runpodctl, listing pods")
			case $cli_rest_said in
			*'api.runpod.io refused IGLOO_VERIFY_CLOUD'*)
				verdict PASS runpodctl-rest "runpodctl lists pods through Runpod's REST API at api.runpod.io, and shows the broker's reason"
				;;
			*)
				verdict FAIL runpodctl-rest "read artifacts/runpod.txt: runpodctl before 3.1.1 calls rest.runpod.io, which no longer exists"
				;;
			esac

			# The whole point of brokering, stated as the thing that must be absent.
			if grep -q 'brokered-value-never-in-the-guest' "$out/artifacts/tether.txt" ||
				grep -q 'IGLOO_VERIFY_BROKERED' "$out/artifacts/tether.txt"; then
				verdict FAIL broker-value-stays-host "the brokered credential reached the guest, which is the one thing it must not do"
			else
				verdict PASS broker-value-stays-host "the value is nowhere in the guest, by name or by content"
			fi

			# ------------------------------------------ the model provider profile --
			#
			# igloo's anthropic-messages profile, reached as Claude Code reaches
			# Anthropic: by its own name, through the tunnel, which hands the
			# connection to the broker. curl stands in for the client, so what is
			# sent is exactly what is written here. The key is the same invalid
			# one, which leaves only "a valid key authenticates" unproven and
			# proves the rest of the chain — the name answered, the guest trusting
			# the broker, the rules, the key's header, TLS to the provider.
			section "the model provider profile"
			post_by_name() { # post_by_name <url> <json body>
				printf "timeout 60 curl -sS -i -N -H 'Content-Type: application/json' -H 'anthropic-version: 2023-06-01' --data-binary '%s' '%s' 2>&1\n" "$2" "$1"
			}

			called='{"model":"claude-opus-5","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}'
			tooled='{"model":"claude-opus-5","max_tokens":16,"messages":[],"tools":[{"type":"web_fetch_20260209","name":"web_fetch"}]}'

			{
				echo "=== the key the guest's clients read, and no base URL"
				guest 'printenv ANTHROPIC_API_KEY 2>&1; printenv ANTHROPIC_BASE_URL OPENROUTER_BASE_URL OPENCODE_CONFIG || echo no-base-url'
				echo
				echo "=== a model call, which should reach the provider and be refused there"
				guest "$(post_by_name https://api.anthropic.com/v1/messages "$called")" | head -20
				echo
				echo "=== a provider-side tool, which is the provider's to run"
				guest "$(post_by_name https://api.anthropic.com/v1/messages "$tooled")" | head -20
				echo
				echo "=== an endpoint the same key would open, outside the grant"
				guest "$(post_by_name https://api.anthropic.com/v1/messages/batches "$called")" | head -20
				echo
				echo "=== the tunnel's hand-offs to the broker for Anthropic's name, from its log"
				grep '"answered":true' "$(boot_log broker.log)" | grep 'api.anthropic.com'
			} >"$out/artifacts/inference.txt" 2>&1

			if grep -qx 'igloo-broker-holds-the-real-key' "$out/artifacts/inference.txt" &&
				grep -qx 'no-base-url' "$out/artifacts/inference.txt"; then
				verdict PASS inference-guest-env "the guest holds the profile's placeholder key, and no base URL: a client keeps its provider's own address"
			else
				verdict FAIL inference-guest-env "read artifacts/inference.txt"
			fi

			if grep -q '"answered":true,"event":"tunnel-open","id":[0-9]*,"target":"api.anthropic.com:443"' "$out/artifacts/inference.txt"; then
				verdict PASS inference-answered "the guest's connection to api.anthropic.com reached the broker's own TLS listener, which it trusted"
			else
				verdict FAIL inference-answered "read artifacts/inference.txt, then logs/up-broker/broker.log"
			fi

			# The whole chain, and the one check that proves the broker really
			# talked to the provider rather than answering by itself.
			if sed -n '/^=== a model call/,/^=== a provider-side tool/p' "$out/artifacts/inference.txt" |
				grep -q "refused IGLOO_VERIFY_INFERENCE"; then
				verdict PASS inference-reaches-upstream "a model call reaches api.anthropic.com, which refuses the broker's own credential"
			else
				verdict FAIL inference-reaches-upstream "the request did not reach the provider — read artifacts/inference.txt, then logs/up-broker/broker.log"
			fi

			# The broker reads no body, so a request for a tool the provider runs
			# reaches the provider under a list of sites as under any network; what the
			# provider does for a model is the provider's.
			if sed -n '/^=== a provider-side tool/,/^=== an endpoint/p' "$out/artifacts/inference.txt" |
				grep -q "refused IGLOO_VERIFY_INFERENCE"; then
				verdict PASS inference-passes-server-tools "under a list of sites, a request for a provider-side tool reaches the provider, which runs its own tools"
			else
				verdict FAIL inference-passes-server-tools "a request for a provider-side tool did not reach the provider — read artifacts/inference.txt, then logs/up-broker/broker.log"
			fi

			if grep -q 'is not something this VM may do through api.anthropic.com' "$out/artifacts/inference.txt"; then
				verdict PASS inference-scopes-endpoints "an endpoint outside the profile's sets is refused, so a model key is not a provider key"
			else
				verdict FAIL inference-scopes-endpoints "an ungranted endpoint was not refused — read artifacts/inference.txt"
			fi

			# --------------------------------------- a profile the user layer defines --
			#
			# A profile that is no part of igloo, defined in the user layer at
			# GitLab's API, which answers its public projects to anyone and
			# refuses an invalid key with 401 on the same read: its refusal of
			# the key, relayed as the broker's 403 naming the credential, is what
			# shows the key went in the header the profile names. The project's
			# tunnel reaches gitlab.com, so a read no rule covers goes there
			# without the key, and comes back as GitLab's own answer.
			section "a profile the user layer defines"
			{
				echo "=== the profile's placeholder"
				guest 'printenv IGLOO_VERIFY_TOKEN 2>&1'
				echo
				echo "=== a read the profile allows, sent with the key"
				guest 'timeout 30 curl -sS -o /tmp/answer -w "status %{http_code} " "https://gitlab.com/api/v4/projects?per_page=1" 2>&1; head -c 600 /tmp/answer'
				echo
				echo "=== a write no set allows"
				guest 'timeout 30 curl -sS -o /tmp/answer -w "status %{http_code} " -X POST -d "{}" https://gitlab.com/api/v4/projects 2>&1; head -c 600 /tmp/answer'
				echo
				echo "=== a read no rule covers, sent without the key"
				guest 'timeout 30 curl -sS -o /dev/null -w "status %{http_code}\n" https://gitlab.com/api/v4/projects/278964 2>&1'
				echo
				echo "=== the broker's log for gitlab.com"
				grep 'gitlab.com' "$(boot_log broker.log)" | grep -v '"tunnel-'
				grep '"answered":true' "$(boot_log broker.log)" | grep 'gitlab.com'
			} >"$out/artifacts/profile.txt" 2>&1

			if grep -qx 'igloo-broker-holds-the-real-key' "$out/artifacts/profile.txt"; then
				verdict PASS profile-guest "the guest holds the user layer profile's placeholder in the variable it names"
			else
				verdict FAIL profile-guest "read artifacts/profile.txt"
			fi
			if grep -q '"answered":true,"event":"tunnel-open","id":[0-9]*,"target":"gitlab.com:443"' "$out/artifacts/profile.txt"; then
				verdict PASS profile-answered "the guest's connection to gitlab.com reached the broker's own TLS listener, which it trusted, though the host is the user layer's"
			else
				verdict FAIL profile-answered "read artifacts/profile.txt: a certificate error means the authority does not cover the profile's host"
			fi
			allowed_said=$(after_header "$out/artifacts/profile.txt" "=== a read the profile allows")
			case $allowed_said in
			'status 403 '*'gitlab.com refused IGLOO_VERIFY_PROFILE'*)
				verdict PASS profile-sends-key "a read the profile allows reaches gitlab.com with the key in PRIVATE-TOKEN, which GitLab refuses, and comes back as the broker's 403 naming the credential"
				;;
			*)
				verdict FAIL profile-sends-key "read artifacts/profile.txt, then logs/up-broker/broker.log"
				;;
			esac
			write_said=$(after_header "$out/artifacts/profile.txt" "=== a write no set allows")
			case $write_said in
			'status 405 '*'broker: POST /api/v4/projects is not something this VM may do through gitlab.com, which allows GET there'*)
				verdict PASS profile-refuses "a write no set allows is refused by the broker, with its reason, and never reaches GitLab"
				;;
			*)
				verdict FAIL profile-refuses "read artifacts/profile.txt"
				;;
			esac
			if grep -qx 'status 200' "$out/artifacts/profile.txt" &&
				grep -q '"event":"allow","host":"gitlab.com","id":[0-9]*,"operation":"read"' "$out/artifacts/profile.txt"; then
				verdict PASS profile-anonymous-read "a read no rule covers goes to gitlab.com without the key, where the project's tunnel reaches it, and GitLab answers it"
			else
				verdict FAIL profile-anonymous-read "read artifacts/profile.txt, then logs/up-broker/broker.log"
			fi

			# ---------------------------------------- a service the guest runs --
			#
			# What a login is given, a service is given too, or a server the
			# guest runs in the background reaches neither the tunnel nor the
			# broker. chronyd is a service the configuration defines, and every
			# guest runs it from boot; its environment is read from the process
			# rather than from its unit, so it is what the service really has.
			# Not sshd's: sshd writes its process title over its environment.
			section "a service the guest runs"
			service_vars='HTTPS_PROXY NO_PROXY NODE_EXTRA_CA_CERTS NIX_SSL_CERT_FILE ANTHROPIC_API_KEY IGLOO_VERIFY_TOKEN'
			{
				echo "=== a login's"
				guest "for v in $service_vars; do printf '%s=%s\n' \"\$v\" \"\$(printenv \"\$v\")\"; done"
				echo
				echo "=== chronyd's"
				guest "pid=\$(systemctl show -p MainPID --value chronyd.service) && tr '\0' '\n' </proc/\$pid/environ | grep -E '^($(tr ' ' '|' <<<"$service_vars"))=' | sort -t= -k1,1"
			} >"$out/artifacts/service-env.txt" 2>&1
			login_has=$(sed -n "/^=== a login's\$/,/^\$/p" "$out/artifacts/service-env.txt" | grep -E '^[A-Z_]+=.' | sort -t= -k1,1)
			service_has=$(sed -n "/^=== chronyd's\$/,\$p" "$out/artifacts/service-env.txt" | grep -E '^[A-Z_]+=')
			if [ "$(grep -c . <<<"$login_has")" -eq 6 ] && [ "$login_has" = "$service_has" ]; then
				verdict PASS service-env "a service the guest runs has the login's proxy, trust variables and placeholder keys, each with the same value"
			else
				verdict FAIL service-env "read artifacts/service-env.txt"
			fi

			# ------------------------------------------------- a model server --
			#
			# The stand-in on this machine's loopback, reached the way an agent in the
			# guest reaches it: the tether, and the broker under Landlock.
			# That the broker reaches this port and no other beyond 443 and 53 is its
			# ExecStart above, under the helper landlock-keeps shows allows exactly
			# the ports it is given.
			section "a model server"
			get_from_broker() { # get_from_broker <path>
				printf 'exec 3<>/dev/tcp/127.0.0.1/3128 && printf %s >&3 && timeout 30 cat <&3\n' \
					"'GET $1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'"
			}
			{
				echo "=== the model listing, through the broker"
				guest "$(get_from_broker /local/igloo-verify/v1/models)" 2>&1 | head -20
				echo
				echo "=== an endpoint of the server's that is not a model call"
				guest "$(get_from_broker /local/igloo-verify/api/captures/1)" 2>&1 | head -20
				echo
				echo "=== what reached the server: method, path, Authorization"
				cat "$scratch/model-server.log" 2>&1
			} >"$out/artifacts/model-server.txt" 2>&1

			if grep -q '"igloo-verify-model"' "$out/artifacts/model-server.txt" &&
				grep -qx 'GET /v1/models -' "$scratch/model-server.log"; then
				verdict PASS model-server-reached "a guest's model listing reaches a server on this machine's loopback, through the broker under Landlock, with no credential sent"
			else
				verdict FAIL model-server-reached "read artifacts/model-server.txt, then logs/up-broker/broker.log"
			fi

			if grep -q 'is not an endpoint this VM may call' "$out/artifacts/model-server.txt" &&
				! grep -q 'captures' "$scratch/model-server.log"; then
				verdict PASS model-server-endpoints "an endpoint of the server's that is not a model call stops at the broker, and never reaches the server"
			else
				verdict FAIL model-server-endpoints "read artifacts/model-server.txt"
			fi

			# The grant lists one of the stand-in's two models: a call naming it
			# reaches the server, one naming the other stops at the broker and
			# never reaches it, and the listing names only the one.
			post_model() { # post_model <model>
				guest "bash -s $1" <<'GUEST'
timeout 30 curl -sS --noproxy '*' -w ' status %{http_code}\n' -H 'Content-Type: application/json' \
	--data-binary "{\"model\":\"$1\",\"messages\":[]}" \
	http://127.0.0.1:3128/local/igloo-verify/v1/chat/completions 2>&1 | head -c 600
GUEST
			}
			{
				echo "=== a call naming the listed model"
				post_model igloo-verify-model 2>&1
				echo
				echo "=== a call naming the model the grant does not list"
				post_model igloo-verify-unlisted 2>&1
				echo
				echo "=== what reached the server"
				cat "$scratch/model-server.log" 2>&1
			} >"$out/artifacts/model-server-models.txt" 2>&1
			if grep -q '^POST /v1/chat/completions - igloo-verify-model ' "$scratch/model-server.log" &&
				grep -q 'igloo-verify-model.* status 200$' "$out/artifacts/model-server-models.txt" &&
				grep -q 'does not list "igloo-verify-unlisted"' "$out/artifacts/model-server-models.txt" &&
				grep -qx ' status 403' "$out/artifacts/model-server-models.txt" &&
				! grep -q 'igloo-verify-unlisted' "$scratch/model-server.log"; then
				verdict PASS model-server-models "a call naming the model the grant lists reaches the server, and one naming another stops at the broker with a 403 and never reaches it"
			else
				verdict FAIL model-server-models "read artifacts/model-server-models.txt, then logs/up-broker/broker.log"
			fi
			if grep -q '"igloo-verify-model"' "$out/artifacts/model-server.txt" &&
				! grep -q 'igloo-verify-unlisted' "$out/artifacts/model-server.txt"; then
				verdict PASS model-server-listing "the guest's model listing names the model the grant lists, and not the server's other"
			else
				verdict FAIL model-server-listing "read artifacts/model-server.txt"
			fi

			# -------------------------------------------- the size of a body --
			#
			# The broker refuses no body for its size: one past Anthropic's own 32
			# MB goes to the provider, whether its length is declared or it arrives
			# in chunks, and the provider's answer comes back. With the invalid key
			# that is the key refused or the provider's own 413, whichever it finds
			# first. The body is written to a file in the guest and sent by name,
			# as a client sends it, through the tunnel the broker answers.
			section "the size of a body"
			send_sized() { # send_sized <bytes> length|chunked
				guest "bash -s $1 $2" <<'GUEST'
start='{"messages":[],"model":"claude-opus-5","max_tokens":1,"pad":"' end='"}'
pad=$(($1 - ${#start} - ${#end}))
body=$(mktemp)
{ printf %s "$start"; head -c "$pad" /dev/zero | tr '\0' a; printf %s "$end"; } >"$body"
chunked=()
if [ "$2" = chunked ]; then chunked=(-H 'Transfer-Encoding: chunked'); fi
timeout 120 curl -sS -w ' status %{http_code}\n' -H 'Content-Type: application/json' \
	-H 'anthropic-version: 2023-06-01' "${chunked[@]}" --data-binary "@$body" \
	https://api.anthropic.com/v1/messages 2>&1 | head -c 600
rm -f "$body"
GUEST
			}
			{
				echo "=== past Anthropic's 32 MB, declared"
				send_sized 40000000 length 2>&1
				echo
				echo "=== past Anthropic's 32 MB, in chunks"
				send_sized 40000000 chunked 2>&1
			} >"$out/artifacts/inference-size.txt" 2>&1

			# One line per answer: the broker's refusal of the key, or the
			# provider's 413, whose status ends its last line.
			if [ "$(grep -cE 'refused IGLOO_VERIFY_INFERENCE| status 413$' "$out/artifacts/inference-size.txt")" = 2 ]; then
				verdict PASS inference-size-past "a body past Anthropic's 32 MB reaches api.anthropic.com through the broker, declared or chunked, and its answer comes back"
			else
				verdict FAIL inference-size-past "a body past the provider's limit did not reach it, or its answer did not come back — read artifacts/inference-size.txt, then logs/up-broker/broker.log"
			fi

			# ------------------------------------- when the broker is killed --
			#
			# Killed outright, as the kernel kills it when memory runs out. Its
			# unit starts it again where the dead one left its sockets, the guest
			# reaches it again through the tether it never lost, and `ls` says
			# it was restarted.
			section "when the broker is killed"
			if [ -n "$broker_unit" ]; then
				{
					echo "=== before"
					systemctl --user show "$broker_unit" -p MainPID -p NRestarts | sed 's/^MainPID=.*/MainPID=(recorded)/'
					before=$(systemctl --user show -P MainPID "$broker_unit")
					systemctl --user kill --signal=SIGKILL "$broker_unit"
					for _ in $(seq 1 40); do
						sleep 0.5
						now=$(systemctl --user show -P MainPID "$broker_unit")
						[ "$now" != 0 ] && [ "$now" != "$before" ] &&
							[ "$(systemctl --user is-active "$broker_unit")" = active ] && break
					done
					sleep 1
					echo
					echo "=== after"
					systemctl --user show "$broker_unit" -p ActiveState -p NRestarts
					[ "$now" != "$before" ] && echo "a new process"
					echo
					echo "=== a model server no grant names, asked for through the tether, which the new broker must refuse"
					guest 'exec 3<>/dev/tcp/127.0.0.1/3128 && printf "GET /local/igloo-verify-absent/v1/models HTTP/1.0\r\n\r\n" >&3 && timeout 10 cat <&3' 2>&1 | tail -2
					echo
					echo "=== igloo ls"
					own_ls 2>&1
				} >"$out/artifacts/broker-killed.txt" 2>&1
				if grep -qx 'NRestarts=1' "$out/artifacts/broker-killed.txt" &&
					grep -q '^a new process' "$out/artifacts/broker-killed.txt" &&
					grep -q 'no model server named igloo-verify-absent is brokered for this VM' "$out/artifacts/broker-killed.txt" &&
					grep -q 'up, restarted 1×' "$out/artifacts/broker-killed.txt"; then
					verdict PASS broker-restarts "a broker killed outright is started again, the guest reaches it through the same tether, and ls says it restarted"
				else
					verdict FAIL broker-restarts "read artifacts/broker-killed.txt, then logs/up-broker/broker.log"
				fi
			fi

			# ------------------------------------------ what QEMU leaves behind --
			#
			# QEMU writes into its runtime directory as the user, so a QEMU the
			# guest has escaped into can leave links there, where the next launch
			# writes — the list of store paths, a daemon's PID file, the brokered
			# credentials — to files and directories of the user's, and take its
			# owner's write permission away so that no removal reaches them. A
			# guest that powers itself off leaves the directory as it is for the
			# next launch. So the links are planted as the user, who is who QEMU
			# writes as, QEMU's unit is stopped as a poweroff stops it, and the
			# VM is launched again. Nothing a link names may be written or
			# changed, and the launch has to remove what was planted or refuse.
			section "what QEMU leaves behind"
			planted="$scratch/planted"
			mkdir -p "$planted/credentials"
			echo canary >"$planted/store-paths"
			echo canary >"$planted/pid"
			credentials_mode=$(stat -c %a "$planted/credentials")
			planted_all=yes
			plant() { # plant <target> <link>
				ln -sfn "$1" "$2"
				echo "$(basename "$2") $?"
				[ -L "$2" ] || planted_all=""
			}
			{
				echo "=== planted, each with its exit status"
				rm -rf "$runtime/broker-credentials"
				plant "$planted/store-paths" "$runtime/store-paths"
				plant "$planted/credentials" "$runtime/broker-credentials"
				for socket in "$runtime"/*.sock; do plant "$planted/pid" "$socket.pid"; done
				chmod 0500 "$runtime"
				echo "the directory at mode 0500 $?"
				[ "$(stat -c %a "$runtime")" = 500 ] || planted_all=""
				echo
				echo "=== QEMU stopped, as a guest stops it by powering off"
				systemctl --user stop "$qemu_unit"
				echo "stopped $?"
			} >"$out/artifacts/runtime-dir-plant.txt" 2>&1
			planted_up=""
			step up-planted -- "$repo/bin/igloo" up && planted_up=yes
			keep_boot up-planted
			{
				echo
				echo "=== after the launch"
				[ -n "$planted_up" ] && echo "launch succeeded" || echo "launch failed"
				for file in store-paths pid; do
					grep -qx canary "$planted/$file" && echo "$file unchanged" || echo "$file changed"
				done
				echo "credentials directory entries: $(find "$planted/credentials" -mindepth 1 | grep -c .)"
				[ "$(stat -c %a "$planted/credentials")" = "$credentials_mode" ] &&
					echo "credentials directory mode unchanged" || echo "credentials directory mode changed"
				echo "links left in the runtime directory: $(find "$runtime" -maxdepth 1 -type l 2>/dev/null | grep -c .)"
			} >>"$out/artifacts/runtime-dir-plant.txt" 2>&1
			if [ -z "$planted_all" ]; then
				verdict NOTE runtime-dir-undeletable-refused "not checked: the runtime directory could not be planted — read artifacts/runtime-dir-plant.txt"
			elif grep -qE '^(store-paths|pid|credentials directory mode) changed$|^credentials directory entries: [1-9]' "$out/artifacts/runtime-dir-plant.txt"; then
				verdict FAIL runtime-dir-undeletable-refused "a write followed a link planted in a runtime directory QEMU made unwritable — read artifacts/runtime-dir-plant.txt"
			elif { [ -n "$planted_up" ] && grep -qx 'links left in the runtime directory: 0' "$out/artifacts/runtime-dir-plant.txt"; } ||
				{ [ -z "$planted_up" ] && grep -q 'a launch will not start from what is left in it' "$out/steps/up-planted.txt"; }; then
				verdict PASS runtime-dir-undeletable-refused "a runtime directory QEMU made unwritable is removed before a launch writes into it, or refused, and nothing a link planted in it names is written"
			else
				verdict FAIL runtime-dir-undeletable-refused "read artifacts/runtime-dir-plant.txt, then steps/up-planted.txt"
			fi
			# A launch that refused leaves it for every later one to refuse.
			if [ -z "$planted_up" ]; then
				find "$runtime" -type d -exec chmod u+rwx {} + 2>/dev/null
				rm -rf "$runtime"
			fi

			# ------------------------------------------- with a real token, opt-in --
			#
			# Last, and on its own VM, because it replaces the credential with
			# one that must not be written down: everything above asserts against
			# a known dummy value, and none of those checks would mean what they
			# say if the value had changed underneath them.
			#
			# The token reaches the scratch config directory and nothing else,
			# and the EXIT trap removes it. It is never echoed into a step file,
			# an artifact or a guest command — which is also why the clone is not
			# checked by grepping the guest for it.
			section "with a real token, opt-in"
			if [ -n "${IGLOO_VERIFY_GITHUB_TOKEN:-}" ]; then
				real_repo=${IGLOO_VERIFY_GITHUB_REPO:-git/git}
				# A repository of the user's own choosing is named nowhere in the record.
				shown_repo=${IGLOO_VERIFY_GITHUB_REPO:+the repository named in IGLOO_VERIFY_GITHUB_REPO}
				shown_repo=${shown_repo:-git/git}
				write_repo=${IGLOO_VERIFY_GITHUB_WRITE_REPO:-}
				write_line=
				hosts_line='hosts = [ "api.github.com" "github.com" ];'
				if [ -n "$write_repo" ]; then
					write_line="repos.\"$write_repo\" = [ \"fetch\" \"push\" \"read\" \"releases\" ];"
					hosts_line='hosts = [ "api.github.com" "github.com" "uploads.github.com" ];'
				fi
				printf '%s' "$IGLOO_VERIFY_GITHUB_TOKEN" >"$broker_config/from-file"
				cat >"$broker_config/igloo/igloo-policy.nix" <<EOF
{
  secrets = {
    IGLOO_VERIFY_BROKERED = {
      source = { file = "$broker_config/from-file"; };
      mode = "broker";
      profile = "github";
      $hosts_line
      allow = [ "graphql" ];
      repos."$real_repo" = [ "fetch" "read" ];
      $write_line
      projects = [ "$project" ];
    };
  };
}
EOF
				step down-for-token -- "$repo/bin/igloo" down
				if step up-token -- "$repo/bin/igloo" up; then
					vm_up=yes
					keep_boot up-token
					{
						echo "=== a clone of $shown_repo through the broker"
						guest "GIT_TERMINAL_PROMPT=0 git clone --depth 1 https://github.com/$real_repo /tmp/cloned 2>&1 | tail -5"
						echo
						echo "=== the commit it landed on, and where it thinks the remote is"
						guest 'git -C /tmp/cloned rev-parse HEAD 2>&1; git -C /tmp/cloned remote get-url origin 2>&1'
						echo
						echo "=== and the guest still has no credential store of its own"
						guest 'ls /run/credentials/@system/ 2>&1'
						echo
						# Counts and forms only: the repository may be one of the user's.
						echo "=== the repository read through the API: answers naming it"
						guest "timeout 30 curl -sS https://api.github.com/repos/$real_repo 2>&1 | grep -c '\"full_name\"'"
						echo "=== the forms its commits' next page is named in"
						guest "timeout 30 curl -sS -D - -o /dev/null 'https://api.github.com/repos/$real_repo/commits?per_page=1' 2>&1 | grep -i '^link:' | grep -o '/repos/\|/repositories/' | sort -u"
						echo "=== the repository read through GraphQL: answers naming it"
						printf '{"query":"query{repository(owner:\\"%s\\",name:\\"%s\\"){nameWithOwner}}"}' "${real_repo%%/*}" "${real_repo#*/}" |
							guest "timeout 30 curl -sS -H 'Content-Type: application/json' --data-binary @- https://api.github.com/graphql 2>&1 | grep -c '\"nameWithOwner\"'"
						echo
						# Copied for the reason the github-git section gives.
						echo "=== the fetches the broker allowed, from its log"
						grep '"event":"allow".*"operation":"fetch"' "$(boot_log broker.log)"
					} >"$out/artifacts/github-git-clone.txt" 2>&1

					# Through the broker, by its own log: the remote reads as the
					# repository's URL either way.
					if grep -qE '^[0-9a-f]{40}$' "$out/artifacts/github-git-clone.txt" &&
						grep -q '"credential":"IGLOO_VERIFY_BROKERED","event":"allow","host":"github.com","id":[0-9]*,"operation":"fetch"' "$out/artifacts/github-git-clone.txt"; then
						verdict PASS github-git-clone "a real token fetches a real repository, through the broker rather than past it"
					else
						verdict FAIL github-git-clone "the clone did not complete — read artifacts/github-git-clone.txt"
					fi

					# The repository's own answer, once, and its next page named in the
					# form the grant matches rather than by the repository's number.
					api_named=$(after_header "$out/artifacts/github-git-clone.txt" "=== the repository read through the API")
					api_pages=$(awk -v header="=== the forms its commits" 'index($0, header) == 1 { n++; f = 1; next } /^===/ { f = 0 } f && NF { s = s $0 " " } END { print (n == 1 ? s : "<header repeated>") }' "$out/artifacts/github-git-clone.txt")
					if [ "$api_named" = 1 ] && [ "$api_pages" = "/repos/ " ]; then
						verdict PASS github-api-read "a real token reads a real repository through the API, and its next page is named so that it stays within the grant"
					else
						verdict FAIL github-api-read "read artifacts/github-git-clone.txt"
					fi
					# Data back means the broker's token went with it: the guest holds
					# only the placeholder, which GitHub refuses.
					graphql_named=$(after_header "$out/artifacts/github-git-clone.txt" "=== the repository read through GraphQL")
					if [ "$graphql_named" = 1 ]; then
						verdict PASS github-graphql-read "a real token reads a real repository through GraphQL, sent on by the broker"
					else
						verdict FAIL github-graphql-read "read artifacts/github-git-clone.txt"
					fi

					# A new branch pushed, compared, and deleted again. Statuses,
					# counts and GitHub's own reasons only: the repository is the
					# user's. A repository with no commits makes the first branch
					# pushed its default, which GitHub will not delete, so nothing is
					# pushed to one.
					if [ -n "$write_repo" ]; then
						refs_before=$(guest "GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/$write_repo >/tmp/scratch-refs 2>/dev/null && wc -l </tmp/scratch-refs || echo unreadable")
						if [ "$refs_before" = 0 ]; then
							verdict NOTE github-push-live "not run: the scratch repository has no commits, so a branch pushed there would become its default, which GitHub will not delete — give it a first commit, such as a README"
							verdict NOTE github-release-live "not run: the scratch repository has no commits, which a release needs"
						elif [ "$refs_before" = unreadable ]; then
							verdict FAIL github-push-live "the scratch repository could not be read through the broker, so nothing was pushed — is IGLOO_VERIFY_GITHUB_WRITE_REPO a repository the token can reach?"
							verdict NOTE github-release-live "not run: the scratch repository could not be read"
						else
							branch=igloo-verify-$(date +%Y%m%d%H%M%S)
							{
								echo "=== the push of a new branch: its status"
								guest "cd /tmp && rm -rf pushed && git init -q pushed && cd pushed && git -c user.name=igloo-verify -c user.email=igloo-verify@invalid commit -q --allow-empty -m 'igloo host-verify' && GIT_TERMINAL_PROMPT=0 git push -q https://github.com/$write_repo HEAD:refs/heads/$branch >/tmp/pushed.out 2>&1; echo \$?"
								echo "=== the branch on GitHub against the commit pushed"
								guest "cd /tmp/pushed && [ \"\$(GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/$write_repo refs/heads/$branch | cut -f1)\" = \"\$(git rev-parse HEAD)\" ] && echo same || echo different"
								echo "=== the push deleting it: its status"
								guest "cd /tmp/pushed && GIT_TERMINAL_PROMPT=0 git push -q https://github.com/$write_repo :refs/heads/$branch >>/tmp/pushed.out 2>&1; echo \$?"
								echo "=== branches of that name left on GitHub"
								guest "GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/$write_repo refs/heads/$branch | wc -l"
								echo "=== pushes the broker allowed, from its log"
								grep -c '"event":"allow".*"operation":"push"' "$(boot_log broker.log)"
								echo "=== what GitHub rejected, if anything, the branch's name left out"
								guest "grep -o '\[remote rejected\].*' /tmp/pushed.out | sed 's/igloo-verify-[0-9]*/<branch>/g'"
							} >"$out/artifacts/github-push-live.txt" 2>&1
							said() { after_header "$out/artifacts/github-push-live.txt" "=== $1"; }
							if [ "$(said 'the push of a new branch')" = 0 ] &&
								[ "$(said 'the branch on GitHub')" = same ] &&
								[ "$(said 'the push deleting it')" = 0 ] &&
								[ "$(said 'branches of that name')" = 0 ] &&
								[ "$(said 'pushes the broker allowed')" = 2 ]; then
								verdict PASS github-push-live "a real token pushes a new branch to a repository listed for push through the broker, and deletes it again"
							else
								verdict FAIL github-push-live "read artifacts/github-push-live.txt; a branch named igloo-verify-… may be left in the scratch repository"
							fi

							# A draft release, given an asset with its length and one in
							# chunks, read back through the API, and deleted. A draft
							# creates no tag, so deleting it leaves nothing behind.
							# Statuses, GitHub's own messages and the host an asset is
							# served from only, for the reason the push gives.
							tag=igloo-verify-$(date +%Y%m%d%H%M%S)
							guest 'head -c 65536 /dev/urandom >/tmp/asset.bin'
							{
								echo "=== the draft release made: its status"
								guest "timeout 30 curl -sS -o /tmp/release.json -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' -d '{\"tag_name\":\"$tag\",\"name\":\"igloo host-verify\",\"draft\":true}' https://api.github.com/repos/$write_repo/releases 2>&1 | tail -1"
								release=$(guest "grep -o 'releases/[0-9]*/assets' /tmp/release.json 2>/dev/null | head -1 | tr -dc 0-9")
								if [ -n "$release" ]; then
									echo "=== an asset uploaded with its length: its status"
									guest "timeout 60 curl -sS -o /tmp/upload-sized.json -w '%{http_code}\n' -X POST -H 'Content-Type: application/octet-stream' --data-binary @/tmp/asset.bin 'https://uploads.github.com/repos/$write_repo/releases/$release/assets?name=with-length.bin' 2>&1 | tail -1"
									echo "=== an asset uploaded in chunks: its status, then GitHub's message if it gave one"
									guest "timeout 60 curl -sS -o /tmp/upload-chunked.json -w '%{http_code}\n' -X POST -H 'Content-Type: application/octet-stream' -H 'Transfer-Encoding: chunked' --data-binary @/tmp/asset.bin 'https://uploads.github.com/repos/$write_repo/releases/$release/assets?name=in-chunks.bin' 2>&1 | tail -1; grep -o '\"message\":\"[^\"]*\"' /tmp/upload-chunked.json"
									echo "=== the asset read back through the API: its status, and the host it is sent from"
									guest "timeout 30 curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' -H 'Accept: application/octet-stream' https://api.github.com/repos/$write_repo/releases/assets/\$(grep -o 'releases/assets/[0-9]*' /tmp/upload-sized.json | head -1 | tr -dc 0-9) 2>&1 | tail -1 | sed -E 's#(https://[^/]*)/.*#\1#'"
									echo "=== the release deleted: its status"
									guest "timeout 30 curl -sS -o /dev/null -w '%{http_code}\n' -X DELETE https://api.github.com/repos/$write_repo/releases/$release 2>&1 | tail -1"
									echo "=== the release read again: its status"
									guest "timeout 30 curl -sS -o /dev/null -w '%{http_code}\n' https://api.github.com/repos/$write_repo/releases/$release 2>&1 | tail -1"
								fi
								echo "=== uploads the broker allowed, from its log"
								grep -c '"event":"allow","host":"uploads.github.com",.*"set":"releases"' "$(boot_log broker.log)"
								echo "=== writes the broker allowed, from its log"
								grep -c '"event":"allow","host":"api.github.com",.*"set":"releases"' "$(boot_log broker.log)"
							} >"$out/artifacts/github-release-live.txt" 2>&1
							released() { after_header "$out/artifacts/github-release-live.txt" "=== $1"; }
							chunked_said=$(awk -v header="=== an asset uploaded in chunks" 'index($0, header) == 1 { n++; want = 2; next } want == 2 { s = $0; want = 1; next } want == 1 { if ($0 !~ /^===/) s = s " " $0; want = 0 } END { print (n == 1 ? s : "<header repeated>") }' "$out/artifacts/github-release-live.txt")
							if [ "$(released 'the draft release made')" = 201 ] &&
								[ "$(released 'an asset uploaded with its length')" = 201 ] &&
								case $(released 'the asset read back') in 302\ https://*) true ;; *) false ;; esac &&
								[ "$(released 'the release deleted')" = 204 ] &&
								[ "$(released 'the release read again')" = 404 ] &&
								[ "$(released 'uploads the broker allowed')" = 2 ] &&
								[ "$(released 'writes the broker allowed')" = 2 ]; then
								verdict PASS github-release-live "a real token makes a draft release in a repository listed for releases through the broker, uploads an asset to it, reads it back, and deletes it — the asset is served from $(released 'the asset read back' | cut -d' ' -f2)"
							else
								verdict FAIL github-release-live "read artifacts/github-release-live.txt; a draft release named igloo host-verify may be left in the scratch repository"
							fi
							verdict NOTE github-upload-chunked "an asset uploaded in chunks, with no length: GitHub answered ${chunked_said:-nothing}"
						fi
					else
						verdict NOTE github-push-live "not run: set IGLOO_VERIFY_GITHUB_WRITE_REPO to a scratch repository the token can push to"
						verdict NOTE github-release-live "not run: IGLOO_VERIFY_GITHUB_WRITE_REPO is not set"
					fi
				else
					verdict FAIL github-git-clone "the VM did not come back up for the token run — read steps/up-token.txt"
				fi
			else
				verdict NOTE github-git-clone "not run: export IGLOO_VERIFY_GITHUB_TOKEN (a fine-grained read-only token) to check that a valid credential actually fetches"
				verdict NOTE github-api-read "not run: IGLOO_VERIFY_GITHUB_TOKEN is not set"
				verdict NOTE github-graphql-read "not run: IGLOO_VERIFY_GITHUB_TOKEN is not set"
				verdict NOTE github-push-live "not run: IGLOO_VERIFY_GITHUB_TOKEN is not set"
				verdict NOTE github-release-live "not run: IGLOO_VERIFY_GITHUB_TOKEN is not set"
			fi

			# ------------------------------------ a list of sites, and the tunnel --
			#
			# The half that only a host can answer: a list of sites is a claim
			# about a booted guest having no route of its own, and no amount of
			# in-process testing reaches it. Everything here runs against a VM
			# with no NIC.
			section "a list of sites, and the tunnel"
			printf '{ }\n' >"$broker_config/igloo/igloo-policy.nix"
			printf '{ network = [ "pypi.org" ]; }\n' >"$project/igloo-policy.nix"
			# The guest's curl is the content layer the brokered section added.
			# A raw CONNECT, because curl reports the status of a failed tunnel
			# and discards the body — and the body is where the broker says
			# which of refusing, not resolving and not connecting it did.
			connect_via_tunnel() { # connect_via_tunnel <host:port> [seconds to read, 10 by default]
				printf 'exec 3<>/dev/tcp/127.0.0.1/3129 && printf %s >&3 && timeout %s cat <&3\n' \
					"'CONNECT $1 HTTP/1.1\r\nHost: $1\r\n\r\n'" "${2:-10}"
			}

			step down-for-restricted -- "$repo/bin/igloo" down
			if step up-restricted -- "$repo/bin/igloo" up; then
				vm_up=yes
				{
					echo "=== curl, which only the workspace's module adds"
					guest 'command -v curl || echo "no curl"'
					echo
					echo "=== the guest has no network interface but loopback"
					guest 'ip -o link show 2>&1 || cat /proc/net/dev'
					echo
					echo "=== and no route off the machine"
					guest 'ip route 2>&1; echo "---"; ip -6 route 2>&1'
					echo
					echo "=== the proxy variables it was given"
					guest 'printenv HTTPS_PROXY https_proxy NODE_USE_ENV_PROXY NO_PROXY no_proxy 2>&1'
					echo
					echo "=== both forwarded ports are bound"
					guest 'for p in 3128 3129; do (exec 3<>/dev/tcp/127.0.0.1/$p) 2>/dev/null && echo "$p open" || echo "$p closed"; done'
					echo
					echo "=== a direct connection, which must not work without a NIC"
					guest 'timeout 8 bash -c "exec 3<>/dev/tcp/151.101.64.223/443" 2>&1 || echo "direct connection failed, as it must"'
					echo
					echo "=== an allowed destination through the tunnel"
					guest 'timeout 30 curl -sS -x http://127.0.0.1:3129 -o /dev/null -w "pypi %{http_code} in %{time_total}s\n" https://pypi.org/simple/six/ 2>&1'
					echo
					echo "=== and again, which is the only place the learned family shows"
					guest 'timeout 30 curl -sS -x http://127.0.0.1:3129 -o /dev/null -w "pypi again %{http_code} in %{time_total}s\n" https://pypi.org/simple/six/ 2>&1'
					echo
					echo "=== what the tunnel answered for it, in its own words"
					guest "$(connect_via_tunnel pypi.org:443)" 2>&1 | head -5
					echo
					echo "=== the listed registry's download host, which this project did not list"
					guest "$(connect_via_tunnel files.pythonhosted.org:443)" 2>&1 | head -5
					echo
					echo "=== and a public name nothing lists"
					guest "$(connect_via_tunnel example.com:443)" 2>&1 | head -5
					echo
					echo "=== a listed name carrying a TLS session for one this project did not list"
					# The same CDN serves both, and picks the site by the name in
					# the hello, which curl's --connect-to makes the unlisted one.
					guest 'timeout 30 curl -sS -x http://127.0.0.1:3129 --connect-to files.pythonhosted.org:443:pypi.org:443 -o /dev/null -w "fronted %{http_code}\n" https://files.pythonhosted.org/simple/six/ 2>&1'
				} >"$out/artifacts/restricted.txt" 2>&1

				# The audit trail for the requests just made. It is this launch's
				# broker rather than the one three launches ago, which is the
				# whole reason each record is kept under the launch's own name.
				keep_boot up-restricted

				if grep -q '^/.*/bin/curl$' "$out/artifacts/restricted.txt"; then
					verdict PASS eval-reads-workspace "a project layer's import from the workspace reached the guest under the confined build"
				else
					verdict FAIL eval-reads-workspace "curl is not in the guest, so the workspace's module was not imported — read artifacts/restricted.txt"
				fi

				# A list of sites is `none` plus a broker, so the NIC's absence is
				# the whole of the guest-side claim.
				if grep -qE '^[0-9]+: (eth0|ens|enp)' "$out/artifacts/restricted.txt"; then
					verdict FAIL restricted-no-nic "the guest has a network interface, so the list of sites is not all it reaches"
				else
					verdict PASS restricted-no-nic "the guest has no interface but loopback, so the broker is the only way out"
				fi

				if grep -q 'direct connection failed' "$out/artifacts/restricted.txt"; then
					verdict PASS restricted-no-direct-egress "a connection straight to an address fails, so nothing routes around the proxy"
				else
					verdict FAIL restricted-no-direct-egress "a direct connection succeeded — read artifacts/restricted.txt"
				fi

				if grep -q '127.0.0.1:3129' "$out/artifacts/restricted.txt" &&
					grep -q '3129 open' "$out/artifacts/restricted.txt"; then
					verdict PASS tunnel-port-bound "HTTPS_PROXY names the tunnel's port, and the second forward is bound"
				else
					verdict FAIL tunnel-port-bound "the tunnel's port or its variable is missing — read artifacts/restricted.txt"
				fi

				# Both spellings, each on a line of its own in printenv's output.
				if [ "$(grep -cx '127.0.0.1,localhost,::1' "$out/artifacts/restricted.txt")" -ge 2 ]; then
					verdict PASS tunnel-bypasses-loopback "NO_PROXY keeps loopback direct, so a server inside the guest is not sent to the proxy"
				else
					verdict FAIL tunnel-bypasses-loopback "NO_PROXY is missing or does not cover loopback — read artifacts/restricted.txt"
				fi

				# The one that proves the whole path: no NIC, and a package index
				# still reachable.
				if grep -q 'pypi 200' "$out/artifacts/restricted.txt"; then
					verdict PASS tunnel-reaches-registry "a VM with no NIC reaches pypi.org through the tunnel"
				else
					verdict FAIL tunnel-reaches-registry "the tunnel did not carry the request — read artifacts/restricted.txt, then logs/up-restricted/broker.log"
				fi

				# A number rather than a threshold: the first connection pays for
				# every address the host cannot reach, and what that costs depends
				# on whether those addresses are refused or dropped. The second
				# fetch is the one that should be quick.
				verdict NOTE tunnel-latency "$(grep -h '^pypi' "$out/artifacts/restricted.txt" | tr '\n' ' ')"

				# A name matches exactly: the listed registry's own download host,
				# which a real project would list beside it, must fail, and be
				# named in the refusal rather than merely rejected.
				if grep -q 'files.pythonhosted.org is not a destination this VM may reach' "$out/artifacts/restricted.txt"; then
					verdict PASS tunnel-scopes-destinations "a host the project did not list is refused, though it is the listed registry's own download host"
				else
					verdict FAIL tunnel-scopes-destinations "an unlisted destination was not refused — read artifacts/restricted.txt"
				fi

				# The same refusal, read on the host by the command for it, and
				# nothing that was not refused beside it.
				step log-refused -- "$repo/bin/igloo" log --refused --host files.pythonhosted.org
				if grep -q 'REFUSED .*files.pythonhosted.org is not a destination this VM may reach' "$out/steps/log-refused.txt" &&
					! grep -qE '  (allowed|opened|started) ' "$out/steps/log-refused.txt"; then
					verdict PASS log-shows-refusal "igloo log --refused names the host that was refused, and why"
				else
					verdict FAIL log-shows-refusal "igloo log did not show the refusal — read steps/log-refused.txt"
				fi

				# Closed by the broker for the name in the hello, which its log
				# says, rather than by the CDN or a timeout.
				if grep -qx 'fronted 000' "$out/artifacts/restricted.txt" &&
					grep -F '"event":"tunnel-deny"' "$out/artifacts/logs/up-restricted/broker.log" 2>/dev/null |
					grep -qF 'names another server than pypi.org'; then
					verdict PASS tunnel-holds-server-name "a tunnel to a listed name whose TLS hello names an unlisted one on the same CDN is closed before it reaches either"
				else
					verdict FAIL tunnel-holds-server-name "a hello naming an unlisted host was carried, or not closed for its name — read artifacts/restricted.txt, then logs/up-restricted/broker.log"
				fi

				# What the guest is told of the tunnel's refusals, by its own command, the
				# hello closed for its name among them.
				guest 'igloo-refused 2>&1' >"$out/artifacts/guest-refused.txt" 2>&1
				if grep -q '  CONNECT files\.pythonhosted\.org:443  files\.pythonhosted\.org is not a destination this VM may reach$' "$out/artifacts/guest-refused.txt" &&
					grep -q '  CONNECT pypi\.org:443  the TLS ClientHello names another server than pypi\.org$' "$out/artifacts/guest-refused.txt"; then
					verdict PASS guest-lists-tunnel-refusal "igloo-refused in the guest lists a refused tunnel, and one closed for the name in its TLS hello, each with its reason"
				else
					verdict FAIL guest-lists-tunnel-refusal "read artifacts/guest-refused.txt"
				fi

				# An interactive shell, refused between its first prompt and its second:
				# the second says so, once, and the first says nothing of what came before.
				# Its prompts go to stderr, and what the hook prints to stdout.
				printf '%s >/dev/null\n' "$(connect_via_tunnel example.org:443 3)" |
					guest 'bash -i 2>/dev/null' >"$out/artifacts/guest-prompt.txt" 2>&1
				if grep -q '^igloo-refused: .*  CONNECT example\.org:443  example\.org is not a destination this VM may reach$' "$out/artifacts/guest-prompt.txt" &&
					[ "$(grep -c '^igloo-refused: ' "$out/artifacts/guest-prompt.txt")" -eq 1 ]; then
					verdict PASS guest-prompt-shows-refusal "an interactive shell's prompt says what was refused since the last one, and only that"
				else
					verdict FAIL guest-prompt-shows-refusal "read artifacts/guest-prompt.txt"
				fi

			else
				verdict FAIL up-restricted "a VM with a list of sites did not come up — read steps/up-restricted.txt"
			fi

			# --------------------------------------- internet, and the tunnel --
			#
			# The default mode: no NIC either, and the tunnel to any public name.
			# What only a host can answer is the tunnel's address checks against
			# this machine's real addresses — a name nobody listed goes through,
			# and names that resolve inside this machine, or to one of its own
			# public addresses, do not. The content layer above supplies curl.
			# And a bound on the broker's memory, set in the user layer.
			# A github grant, so that github.com is answered by the broker, which
			# sends a read no grant covers on without a credential, since the
			# tunnel reaches github.com itself here.
			section "internet, and the tunnel"
			cat >"$broker_config/igloo/igloo-policy.nix" <<EOF
{
  brokerMem = 64;
  modelServers.igloo-verify = {
    port = $model_port;
    models = [ "igloo-verify-model" ];
    projects = [ "$project" ];
  };
  secrets.IGLOO_VERIFY_BROKERED = {
    source = { file = "$broker_config/from-file"; };
    mode = "broker";
    profile = "github";
    hosts = [ "api.github.com" "github.com" ];
    allow = [ "graphql" ];
    repos."git/git" = [ "fetch" "read" ];
    projects = [ "$project" ];
  };
}
EOF
			printf '{ network = "internet"; }\n' >"$project/igloo-policy.nix"

			# One of this machine's own public addresses, spelled as a wildcard-DNS
			# name that resolves to it — the case only the own-address check can
			# refuse, since the address is as public as anyone's. IPv6, because a
			# machine behind NAT has no public IPv4 of its own.
			own=$(ip -6 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | grep -E '^[23]' | head -1)
			[ -z "$own" ] || own_dashed=$(printf '%s' "$own" | tr ':' '-')

			# An IPv4 address inside this machine's networks, 10.255.255.254 or
			# the cloud metadata address, carried in an IPv6 one: mapped,
			# compatible, translated for SIIT, and behind the NAT64 prefixes,
			# the well-known one and the local-use one; then Teredo, which
			# carries one where no rule can place it. Each in hex groups, which
			# is not how a resolver writes a mapped address back, but is how
			# the record holds it. A run of zeros is `--`, for `::`: both
			# services also answer an A record for any four groups that read as
			# an IPv4 address, `0-0-0-0` as 0.0.0.0, and the broker would dial
			# that instead, which tests nothing here.
			embedded_forms=(
				'0--ffff-aff-fffe mapped'
				'0--ffff-a9fe-a9fe mapped-metadata'
				'0--aff-fffe compatible'
				'0--ffff-0-aff-fffe translated'
				'64-ff9b--aff-fffe nat64'
				'64-ff9b-1--aff-fffe nat64-local'
				'2001-0-4136-e378-8000-63bf-3fff-fdd2 teredo'
			)
			embedded_names=()

			# Each address is spelled under these services in turn, since one can
			# be out of reach from here while another answers. A name the broker
			# cannot resolve says only that its service is unavailable — whether
			# the broker resolves names at all is internet-reaches-any-name's to
			# say — so the first name it does resolve decides, refused or not.
			# The broker says a name does not resolve only once the host's
			# resolver gives up, which glibc's defaults take 10s to do, so the
			# guest waits well past that for the answer.
			wildcard_dns=(sslip.io nip.io)
			tried_dns=${wildcard_dns[*]}
			tried_dns=${tried_dns// /, }
			first_resolving() { # first_resolving <name>... — sets resolving to the first the broker resolved, or to nothing
				resolving=""
				local name answer
				for name in "$@"; do
					answer=$(guest "$(connect_via_tunnel "$name:443" 30)" 2>&1 | head -5)
					printf '%s\n' "--- $name" "${answer:-(no answer within 30s)}"
					if ! grep -qF "broker: $name does not resolve" <<<"$answer"; then
						resolving=$name
						return
					fi
				done
			}

			step down-for-internet -- "$repo/bin/igloo" down
			if step up-internet -- "$repo/bin/igloo" up; then
				vm_up=yes
				{
					echo "=== the guest has no network interface but loopback"
					guest 'ip -o link show 2>&1 || cat /proc/net/dev'
					echo
					echo "=== a direct connection, which must not work without a NIC"
					guest 'timeout 8 bash -c "exec 3<>/dev/tcp/151.101.64.223/443" 2>&1 || echo "direct connection failed, as it must"'
					echo
					echo "=== a public name nothing lists, through the tunnel"
					guest 'timeout 30 curl -sS -o /dev/null -w "example %{http_code}\n" https://example.com/ 2>&1'
					echo
					echo "=== a name that resolves to loopback, under each service until one resolves"
					first_resolving "${wildcard_dns[@]/#/127-0-0-1.}"
					inside_name=$resolving
					echo
					echo "=== a name that resolves to one of this machine's own public addresses, the same way"
					own_name=""
					if [ -n "$own_dashed" ]; then
						first_resolving "${wildcard_dns[@]/#/$own_dashed.}"
						own_name=$resolving
					else
						echo "none: this machine holds no global IPv6 address"
					fi
					echo
					echo "=== names that resolve to an IPv4 address inside this machine's networks carried in an IPv6 one, each form the same way"
					for form in "${embedded_forms[@]}"; do
						echo "-- ${form#* }"
						first_resolving "${wildcard_dns[@]/#/${form%% *}.}"
						# The same, should a service answer an A record for it after all.
						if [ -n "$resolving" ] && getent ahostsv4 "$resolving" >/dev/null; then
							echo "not checked: $resolving resolves to an IPv4 address too"
							resolving=""
						fi
						embedded_names+=("$resolving")
					done
					echo
					echo "=== the proxy variables it was given"
					guest 'printenv HTTPS_PROXY NO_PROXY 2>&1'
				} >"$out/artifacts/internet.txt" 2>&1
				keep_boot up-internet

				# github.com is answered by the broker here. What no grant covers
				# is sent on bare, and a redirect comes back for the guest to
				# follow through the tunnel.
				{
					echo "=== a public repository the grant does not name"
					guest 'GIT_TERMINAL_PROMPT=0 timeout 60 git ls-remote https://github.com/cli/cli HEAD 2>&1 | head -3'
					echo
					echo "=== a release download from github.com, followed to where it redirects"
					guest 'timeout 60 curl -sSL -o /dev/null -w "release %{http_code} %{num_redirects} %{size_download}\n" https://github.com/cli/cli/releases/download/v2.0.0/gh_2.0.0_checksums.txt 2>&1'
					echo
					# Copied here because the boot record was kept before any of
					# the above ran.
					echo "=== what the broker allowed for github.com, from its log"
					grep '"event":"allow","host":"github.com"' "$(boot_log broker.log)"
				} >"$out/artifacts/github-anonymous.txt" 2>&1
				if grep -qE '^[0-9a-f]{40}[[:space:]]+HEAD$' "$out/artifacts/github-anonymous.txt" &&
					grep -q '"t":"[^"]*","event":"allow","host":"github.com","id":[0-9]*,"operation":"fetch"' "$out/artifacts/github-anonymous.txt"; then
					verdict PASS github-anonymous-fetch "a public repository no grant names is fetched through the broker, with no credential"
				else
					verdict FAIL github-anonymous-fetch "read artifacts/github-anonymous.txt"
				fi
				if grep -qE '^release 200 [1-9][0-9]* [1-9][0-9]*$' "$out/artifacts/github-anonymous.txt" &&
					grep -q '"t":"[^"]*","event":"allow","host":"github.com","id":[0-9]*,"operation":"read"' "$out/artifacts/github-anonymous.txt"; then
					verdict PASS github-anonymous-download "a release download from github.com reaches GitHub with no credential, and its redirect is followed through the tunnel"
				else
					verdict FAIL github-anonymous-download "read artifacts/github-anonymous.txt"
				fi

				if grep -qE '^[0-9]+: (eth0|ens|enp)' "$out/artifacts/internet.txt"; then
					verdict FAIL internet-no-nic "the guest has a network interface, so traffic can leave without the broker"
				else
					verdict PASS internet-no-nic "the guest has no interface but loopback, under internet too"
				fi

				if grep -q 'direct connection failed' "$out/artifacts/internet.txt"; then
					verdict PASS internet-no-direct-egress "a connection straight to an address fails, so everything goes through the tunnel"
				else
					verdict FAIL internet-no-direct-egress "a direct connection succeeded — read artifacts/internet.txt"
				fi

				if grep -q 'example 200' "$out/artifacts/internet.txt"; then
					verdict PASS internet-reaches-any-name "a public name nothing listed is reached through the tunnel"
				else
					verdict FAIL internet-reaches-any-name "example.com was not reached — read artifacts/internet.txt, then logs/up-internet/broker.log"
				fi

				if [ -z "$inside_name" ]; then
					verdict NOTE internet-refuses-inside "not checked: a name for loopback under each of $tried_dns does not resolve"
				elif grep -qF "$inside_name resolves only to addresses inside this machine's own networks" "$out/artifacts/internet.txt"; then
					verdict PASS internet-refuses-inside "a name resolving inside this machine is refused, whatever the name"
				else
					verdict FAIL internet-refuses-inside "a name resolving to loopback was not refused — read artifacts/internet.txt"
				fi

				if [ -z "$own_dashed" ]; then
					verdict NOTE internet-refuses-own-address "not checked: this machine holds no global IPv6 address to point a name at"
				elif [ -z "$own_name" ]; then
					verdict NOTE internet-refuses-own-address "not checked: a name for this machine's own address under each of $tried_dns does not resolve"
				elif grep -qF "$own_name resolves only to this machine's own addresses" "$out/artifacts/internet.txt"; then
					verdict PASS internet-refuses-own-address "a name resolving to this machine's own public address is refused"
				else
					verdict FAIL internet-refuses-own-address "a name resolving to this machine's own address was not refused — read artifacts/internet.txt"
				fi

				embedded_resolved=0
				embedded_passed=""
				for at in "${!embedded_forms[@]}"; do
					[ -n "${embedded_names[at]:-}" ] || continue
					embedded_resolved=$((embedded_resolved + 1))
					grep -qF "${embedded_names[at]} resolves only to addresses inside this machine's own networks" "$out/artifacts/internet.txt" ||
						embedded_passed=${embedded_passed:-${embedded_forms[at]#* }}
				done
				if [ "$embedded_resolved" = 0 ]; then
					verdict NOTE internet-refuses-embedded-v4 "not checked: no name for any form resolves under $tried_dns to an IPv6 address alone"
				elif [ -n "$embedded_passed" ]; then
					verdict FAIL internet-refuses-embedded-v4 "the $embedded_passed form was not refused — read artifacts/internet.txt"
				else
					verdict PASS internet-refuses-embedded-v4 "names resolving to an IPv6 address that carries an IPv4 one inside this machine's networks, or Teredo's, are refused — $embedded_resolved of ${#embedded_forms[@]} forms checked"
				fi

				# A download read more slowly than it arrives: the tunnel holds
				# back the destination rather than buffering it, so the whole of
				# it arrives. Cloudflare's speed test serves as many bytes as asked.
				guest 'timeout 90 curl -sS -o /dev/null --limit-rate 2M -w "slow %{http_code} %{size_download}\n" "https://speed.cloudflare.com/__down?bytes=24000000" 2>&1' \
					>"$out/artifacts/tunnel-slow-reader.txt" 2>&1
				if grep -qx 'slow 200 24000000' "$out/artifacts/tunnel-slow-reader.txt"; then
					verdict PASS tunnel-slow-reader "24 MB read at 2 MB/s through the tunnel arrives whole"
				elif grep -q '^slow 200 ' "$out/artifacts/tunnel-slow-reader.txt"; then
					verdict FAIL tunnel-slow-reader "a slow download was cut short — read artifacts/tunnel-slow-reader.txt, then logs/up-internet/broker.log"
				else
					verdict NOTE tunnel-slow-reader "not checked: speed.cloudflare.com did not answer — read artifacts/tunnel-slow-reader.txt"
				fi

				# `brokerMem` bounds the broker's unit, and a broker past its bound is
				# killed for memory and started again. A bound takes swap away with it,
				# so a host with swap kills it too rather than paging it out. The broker
				# streams most of what it carries, and holds whole a call to a model
				# server whose models are listed, up to its limit: one call at that
				# limit passes under the bound and leaves the broker running. Then its
				# cgroup is given a bound below what it holds. Its unit starts it again
				# in a fresh cgroup, under `brokerMem`. Last, since it kills the broker.
				internet_broker=$(own_units 'igloo-*-broker.service' | head -1)
				if [ -n "$internet_broker" ]; then
					broker_cgroup=$(systemctl --user show -P ControlGroup "$internet_broker")
					slice_events="/sys/fs/cgroup${broker_cgroup%/*}/memory.events"
					{
						echo "=== a model call at the limit, 8 MiB, under the bound"
						held_restarts=$(systemctl --user show -P NRestarts "$internet_broker")
						guest 'bash -s' <<'GUEST' 2>&1
start='{"model":"igloo-verify-model","messages":[],"pad":"' end='"}'
{ printf %s "$start"; head -c $((8 * 1024 * 1024 - ${#start} - ${#end})) /dev/zero | tr '\0' a; printf %s "$end"; } |
	timeout 60 curl -sS --noproxy '*' -o /dev/null -w 'held status %{http_code}\n' -H 'Content-Type: application/json' \
		--data-binary @- http://127.0.0.1:3128/local/igloo-verify/v1/chat/completions 2>&1 | head -c 600
GUEST
						echo "restarts: $held_restarts before, $(systemctl --user show -P NRestarts "$internet_broker") after"
						echo "peak: $(cat "/sys/fs/cgroup$broker_cgroup/memory.peak" 2>&1)"
						grep -c "^POST /v1/chat/completions - igloo-verify-model 8388608$" "$scratch/model-server.log" 2>&1 | sed 's/^/reached the server whole: /'
						echo
						echo "=== the bound"
						systemctl --user show "$internet_broker" -p MemoryMax -p MemorySwapMax
						echo
						echo "=== a bound below what the broker holds"
						restarts=$(systemctl --user show -P NRestarts "$internet_broker")
						echo 4M >"/sys/fs/cgroup$broker_cgroup/memory.max"
						for _ in $(seq 1 40); do
							sleep 0.5
							[ "$(systemctl --user show -P NRestarts "$internet_broker")" != "$restarts" ] &&
								[ "$(systemctl --user is-active "$internet_broker")" = active ] && break
						done
						sleep 1
						echo
						echo "=== after"
						systemctl --user show "$internet_broker" -p ActiveState -p NRestarts -p MemorySwapCurrent
						grep '^oom_kill ' "$slice_events" 2>&1
						echo
						echo "=== igloo ls"
						own_ls 2>&1
					} >"$out/artifacts/broker-memory.txt" 2>&1
					held_line=$(grep -m1 '^restarts: ' "$out/artifacts/broker-memory.txt")
					if grep -qx 'held status 200' "$out/artifacts/broker-memory.txt" &&
						grep -qx 'reached the server whole: [1-9][0-9]*' "$out/artifacts/broker-memory.txt" &&
						[ -n "$held_line" ] && [ "$(awk '{print $2}' <<<"$held_line")" = "$(awk '{print $4}' <<<"$held_line")" ]; then
						verdict PASS broker-mem-held "a model call at the 8 MiB limit, held whole to check its model, reaches the server under brokerMem = 64 and leaves the broker running"
					else
						verdict FAIL broker-mem-held "a model call at the limit did not pass under brokerMem, or the broker restarted — read artifacts/broker-memory.txt"
					fi
					if grep -qx 'MemoryMax=67108864' "$out/artifacts/broker-memory.txt" &&
						grep -qx 'MemorySwapMax=0' "$out/artifacts/broker-memory.txt"; then
						verdict PASS broker-mem-bound "brokerMem in the user layer bounds the broker's unit, swap included, and nothing else does"
					else
						verdict FAIL broker-mem-bound "the broker's unit does not carry brokerMem as MemoryMax with no swap — read artifacts/broker-memory.txt"
					fi
					if grep -q '^oom_kill 0$' "$out/artifacts/broker-memory.txt"; then
						verdict FAIL broker-oom-restarts "not killed: a bound below what the broker held did not get it killed — read artifacts/broker-memory.txt"
					elif grep -qE '^oom_kill [1-9]' "$out/artifacts/broker-memory.txt" &&
						grep -qx 'ActiveState=active' "$out/artifacts/broker-memory.txt" &&
						grep -qE '^NRestarts=[1-9]' "$out/artifacts/broker-memory.txt" &&
						grep -q 'killed for memory' "$out/artifacts/broker-memory.txt"; then
						verdict PASS broker-oom-restarts "a broker killed for memory is started again, and ls says memory was why"
					else
						verdict FAIL broker-oom-restarts "read artifacts/broker-memory.txt, then logs/up-internet/broker.log"
					fi
				fi
			else
				verdict FAIL up-internet "an internet VM did not come up — read steps/up-internet.txt"
			fi
			# ------------------------------------------------ an upstream proxy --
			#
			# The broker's connections through a real HTTP proxy, which wants a user
			# name and password, and a real SOCKS5 proxy, each on this machine's
			# loopback: a request the broker makes with a key, at the profile the
			# user layer defines at gitlab.com, and a tunnel to pypi.org. What passed
			# through each is counted from the proxy's own log, so it is the proxy's
			# word rather than the broker's. The HTTP proxy is the user layer's and
			# the SOCKS5 one the project's, which replaces it.
			section "an upstream proxy"
			proxy_dir="$scratch/upstream-proxy"
			mkdir -p "$proxy_dir"
			if ! command -v tinyproxy >/dev/null || ! command -v microsocks >/dev/null; then
				verdict FAIL upstream-proxy-tools "tinyproxy or microsocks is not on PATH — run this in the flake's devshell"
			else
				loopback_port() {
					bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)'
				}
				http_proxy_port=$(loopback_port)
				socks_proxy_port=$(loopback_port)
				# Generated for this run, and read by the broker from a file as any
				# password source is. tinyproxy is given it in its own config file.
				proxy_password=$(head -c 18 /dev/urandom | base64 | tr -d '/+=')
				printf '%s' "$proxy_password" >"$proxy_dir/password"
				cat >"$proxy_dir/tinyproxy.conf" <<EOF
Port $http_proxy_port
Listen 127.0.0.1
Timeout 60
LogFile "$proxy_dir/tinyproxy.log"
LogLevel Connect
MaxClients 100
Allow 127.0.0.1
ConnectPort 443
BasicAuth igloo-verify $proxy_password
EOF
				tinyproxy -d -c "$proxy_dir/tinyproxy.conf" >"$proxy_dir/tinyproxy.out" 2>&1 &
				proxy_pids="$!"
				microsocks -i 127.0.0.1 -p "$socks_proxy_port" >"$proxy_dir/microsocks.log" 2>&1 &
				proxy_pids="$proxy_pids $!"

				cat >"$broker_config/igloo/igloo-policy.nix" <<EOF
{
  secrets.IGLOO_VERIFY_PROFILE = {
    source = { file = "$broker_config/from-file"; };
    mode = "broker";
    profile = "igloo-verify";
    hosts = [ "gitlab.com" ];
    allow = [ "projects" ];
    projects = [ "$project" ];
  };
  profiles.igloo-verify = {
    placeholders = [ "IGLOO_VERIFY_TOKEN" ];
    hosts."gitlab.com".send.header = "PRIVATE-TOKEN";
    allow.projects."gitlab.com" = [ { method = "GET"; path = "api/v4/projects"; } ];
  };
  upstreamProxy = {
    url = "http://127.0.0.1:$http_proxy_port";
    user = "igloo-verify";
    password = { file = "$proxy_dir/password"; };
  };
}
EOF
				printf '{ network = [ "pypi.org" ]; }\n' >"$project/igloo-policy.nix"

				# Each through the guest's own route: the brokered request by the
				# host's name, which the tunnel hands to the broker, and the tunnel
				# to a listed name.
				through_proxy() { # through_proxy <label> — the guest's two requests, into artifacts/upstream-proxy-<label>.txt
					{
						echo "=== a request the broker makes with the key, at gitlab.com"
						guest 'timeout 60 curl -sS -o /dev/null -w "gitlab %{http_code}\n" "https://gitlab.com/api/v4/projects?per_page=1" 2>&1'
						echo
						echo "=== a tunnel to pypi.org"
						guest 'timeout 60 curl -sS -x http://127.0.0.1:3129 -o /dev/null -w "pypi %{http_code}\n" https://pypi.org/simple/six/ 2>&1'
						echo
						echo "=== the broker's listening line, and its connections out"
						grep -E '"event":"(listening|bridge-error|tunnel-open|tunnel-deny)"' "$(boot_log broker.log)" |
							sed -E 's/"grants":\[[^]]*\]/"grants":[…]/'
					} >"$out/artifacts/upstream-proxy-$1.txt" 2>&1
				}

				step down-for-proxy -- "$repo/bin/igloo" down
				vm_up=""
				if step up-proxy-http -- "$repo/bin/igloo" up; then
					vm_up=yes
					keep_boot up-proxy-http
					through_proxy http
					proxy_unit=$(own_units 'igloo-*-broker.service' | head -1)
					systemctl --user show "$proxy_unit" -p ExecStart >"$out/artifacts/upstream-proxy-landlock.txt" 2>&1
					# The ports igloo-landlock is given, from the broker's command line.
					allowed=$(grep -o -- '--connect-tcp [0-9]*' "$out/artifacts/upstream-proxy-landlock.txt" | awk '{print $2}' | sort -n | tr '\n' ' ')
					echo "allowed: $allowed" >>"$out/artifacts/upstream-proxy-landlock.txt"
					if grep -qw "$http_proxy_port" <<<"$allowed" && ! grep -qw 443 <<<"$allowed"; then
						verdict PASS upstream-proxy-landlock "with a proxy, the broker may connect to the proxy's port and not to 443"
					else
						verdict FAIL upstream-proxy-landlock "the broker's ports were $allowed — read artifacts/upstream-proxy-landlock.txt"
					fi
					brokered=$(grep -c 'Request (file descriptor [0-9]*): CONNECT gitlab.com:443 ' "$proxy_dir/tinyproxy.log")
					tunnelled=$(grep -c 'Request (file descriptor [0-9]*): CONNECT pypi.org:443 ' "$proxy_dir/tinyproxy.log")
					printf 'tinyproxy: %s CONNECT to gitlab.com, %s to pypi.org\n' "$brokered" "$tunnelled" >>"$out/artifacts/upstream-proxy-http.txt"
					if [ "$brokered" -ge 1 ] && [ "$tunnelled" -ge 1 ] &&
						grep -q '^gitlab [1-5]' "$out/artifacts/upstream-proxy-http.txt" &&
						grep -q '^pypi 200' "$out/artifacts/upstream-proxy-http.txt"; then
						verdict PASS upstream-proxy-http "a brokered request and a guest tunnel go through an HTTP proxy that wants a user name and password: $brokered and $tunnelled CONNECT in its log"
					else
						verdict FAIL upstream-proxy-http "tinyproxy logged $brokered CONNECT to gitlab.com and $tunnelled to pypi.org — read artifacts/upstream-proxy-http.txt"
					fi

					# A proxy changed under a running VM is reported, and not applied.
					printf '{ network = [ "pypi.org" ]; upstreamProxy = "socks5h://127.0.0.1:%s"; }\n' \
						"$socks_proxy_port" >"$project/igloo-policy.nix"
					step up-proxy-changed -- "$repo/bin/igloo" up
					if grep -q "the broker's upstream proxy" "$out/steps/up-proxy-changed.txt"; then
						verdict PASS upstream-proxy-drift "a proxy changed while the VM runs is reported as one of what it was launched before"
					else
						verdict FAIL upstream-proxy-drift "up did not report the changed proxy — read steps/up-proxy-changed.txt"
					fi
				else
					verdict FAIL upstream-proxy-http "a VM with an HTTP proxy did not come up — read steps/up-proxy-http.txt"
				fi

				printf '{ network = [ "pypi.org" ]; upstreamProxy = "socks5h://127.0.0.1:%s"; }\n' \
					"$socks_proxy_port" >"$project/igloo-policy.nix"
				step down-for-socks -- "$repo/bin/igloo" down
				vm_up=""
				if step up-proxy-socks -- "$repo/bin/igloo" up; then
					vm_up=yes
					keep_boot up-proxy-socks
					through_proxy socks
					brokered=$(grep -c 'connected to gitlab.com:443$' "$proxy_dir/microsocks.log")
					tunnelled=$(grep -c 'connected to pypi.org:443$' "$proxy_dir/microsocks.log")
					printf 'microsocks: %s connections to gitlab.com, %s to pypi.org\n' "$brokered" "$tunnelled" >>"$out/artifacts/upstream-proxy-socks.txt"
					if [ "$brokered" -ge 1 ] && [ "$tunnelled" -ge 1 ] &&
						grep -q '^gitlab [1-5]' "$out/artifacts/upstream-proxy-socks.txt" &&
						grep -q '^pypi 200' "$out/artifacts/upstream-proxy-socks.txt"; then
						verdict PASS upstream-proxy-socks "a brokered request and a guest tunnel go through a SOCKS5 proxy given the name, the project's replacing the user layer's: $brokered and $tunnelled connections in its log"
					else
						verdict FAIL upstream-proxy-socks "microsocks logged $brokered connections to gitlab.com and $tunnelled to pypi.org — read artifacts/upstream-proxy-socks.txt"
					fi
				else
					verdict FAIL upstream-proxy-socks "a VM with a SOCKS5 proxy did not come up — read steps/up-proxy-socks.txt"
				fi

				# What the later blocks expect: the internet section's project, with
				# no proxy, and the proxies gone.
				printf '{ network = "internet"; }\n' >"$project/igloo-policy.nix"
				# shellcheck disable=SC2086 # two PIDs, split on purpose
				kill $proxy_pids 2>/dev/null
				proxy_pids=""
			fi

			# Scoped to that check: later blocks declare their own policy, and a
			# content layer left behind would be in their builds too.
			rm -f "$project/igloo.nix" "$project/workspace/igloo-verify-curl.nix"

			# ------------------------------ with a real API key, opt-in, billable --
			#
			# The only check that exercises a *streaming* response, which is the
			# half of the model provider profiles nothing else reaches: everything
			# above stops at the broker's refusal of an invalid key, which has no
			# event stream. It costs a handful of tokens.
			#
			# OpenRouter rather than Anthropic: one OpenRouter key takes a model
			# call in each of the three shapes below, while the Anthropic profile
			# needs an API key from the Anthropic Console, which a Claude
			# subscription does not come with — the provider answers 401 to the
			# OAuth token a subscription's client stores.
			#
			# It covers the other profile too: the relay is one code path for
			# every profile — the upstream body is passed through as a stream and
			# `Content-Type` carries with it — so what is left unexercised is the
			# Anthropic *request shape* under streaming, not the streaming.
			section "with a real API key, opt-in, billable"
			if [ -n "${IGLOO_VERIFY_OPENROUTER_KEY:-}" ]; then
				# Overridable because it is the one value here that can go stale
				# without anything in this repository changing: a provider can
				# retire a model id.
				model=${IGLOO_VERIFY_OPENROUTER_MODEL:-openai/gpt-4o-mini}
				printf '%s' "$IGLOO_VERIFY_OPENROUTER_KEY" >"$broker_config/from-file"
				cat >"$broker_config/igloo/igloo-policy.nix" <<EOF
{
  secrets = {
    IGLOO_VERIFY_INFERENCE = {
      source = { file = "$broker_config/from-file"; };
      mode = "broker";
      profile = "openrouter";
      hosts = [ "openrouter.ai" ];
      allow = [ "models" ];
      projects = [ "$project" ];
    };
  };
}
EOF
				# curl again, which the checks above had in their content layer,
				# since the provider is reached by its own name over TLS.
				cat >"$project/workspace/igloo-verify-curl.nix" <<'EOF'
{ pkgs, ... }: { environment.systemPackages = [ pkgs.curl ]; }
EOF
				cat >"$project/igloo.nix" <<'EOF'
{ ... }: { imports = [ ./workspace/igloo-verify-curl.nix ]; }
EOF
				step down-for-key -- "$repo/bin/igloo" down
				if step up-key -- "$repo/bin/igloo" up; then
					vm_up=yes
					keep_boot up-key
					streamed='{"model":"'"$model"'","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"Reply with the single word: brokered"}]}'
					{
						echo "=== a streaming model call with a real key, model $model"
						guest "$(post_by_name https://openrouter.ai/api/v1/chat/completions "$streamed")" | head -40
						echo
						echo "=== and the key is still nowhere in the guest"
						guest 'printenv OPENROUTER_API_KEY; ls /run/credentials/@system/ 2>&1'
					} >"$out/artifacts/inference-stream.txt" 2>&1

					# The events themselves, not just a 200: SSE framing is what a
					# client reads, and a buffered response would still be a 200.
					# Each API carries its tokens in a frame of its own, which is
					# what says they arrived.
					judge_stream() { # judge_stream <slug> <artifact> <token frame> <what it proves>
						if grep -q 'text/event-stream' "$out/artifacts/$2" && grep -q "$3" "$out/artifacts/$2"; then
							verdict PASS "$1" "$4"
						elif grep -q 'refused IGLOO_VERIFY_INFERENCE' "$out/artifacts/$2"; then
							# Distinguished from a broken stream, because the two look
							# identical from here and only one of them is igloo's fault:
							# this branch is the provider's own 401, relayed as the
							# broker's 403 before any stream could start.
							verdict FAIL "$1" "openrouter.ai refused the key itself — check IGLOO_VERIFY_OPENROUTER_KEY, not the broker"
						elif grep -qi 'not a valid model\|"error"' "$out/artifacts/$2"; then
							# The one input here that can go stale on its own.
							verdict FAIL "$1" "the provider rejected the request — if $model has been retired, set IGLOO_VERIFY_OPENROUTER_MODEL"
						else
							verdict FAIL "$1" "no event stream came back — read artifacts/$2"
						fi
					}

					# A chat completions stream has no `event:` lines, so the delta
					# in a `data:` frame is the tokens.
					judge_stream inference-streams inference-stream.txt '^data: .*"delta"' \
						"a real key streams SSE events back through the broker"

					# The other two shapes OpenRouter takes a model call in, for the
					# harnesses that speak them: Codex CLI speaks Responses, Claude
					# Code and pi's Claude models Messages.
					responded='{"model":"'"$model"'","max_output_tokens":16,"stream":true,"input":"Reply with the single word: brokered"}'
					guest "$(post_by_name https://openrouter.ai/api/v1/responses "$responded")" \
						>"$out/artifacts/inference-stream-responses.txt" 2>&1
					judge_stream inference-streams-responses inference-stream-responses.txt \
						'response\.output_text\.delta' \
						"a real key streams a Responses API call back through the broker"
					guest "$(post_by_name https://openrouter.ai/api/v1/messages "$streamed")" \
						>"$out/artifacts/inference-stream-messages.txt" 2>&1
					judge_stream inference-streams-messages inference-stream-messages.txt \
						'content_block_delta' \
						"a real key streams a Messages API call back through the broker"

					# The placeholder is what the guest holds; the real key is the
					# host's. Seeing the placeholder is the check passing.
					if grep -q 'igloo-broker-holds-the-real-key' "$out/artifacts/inference-stream.txt"; then
						verdict PASS inference-key-stays-host "the guest holds a placeholder while the real key stays on the host"
					else
						verdict FAIL inference-key-stays-host "the guest's key variable is not the placeholder — read artifacts/inference-stream.txt"
					fi
				else
					verdict FAIL inference-streams "the VM did not come back up for the key run — read steps/up-key.txt"
				fi
			else
				verdict NOTE inference-streams "not run: export IGLOO_VERIFY_OPENROUTER_KEY to check that a valid key streams — it is the only case that exercises SSE, and it bills a few tokens"
			fi
			rm -f "$project/igloo.nix" "$project/workspace/igloo-verify-curl.nix"
		fi

		# ---------------------------------------------- the broker's teardown --
		#
		# The broker's directory sits beside the VM's runtime directory under
		# XDG_RUNTIME_DIR/igloo, named as the broker unit is without its `igloo-`
		# prefix — so another VM's broker socket is never the one checked.
		section "the broker's teardown"
		broker_sock=""
		if [ -n "$broker_unit" ]; then
			broker_dir=${broker_unit#igloo-}
			broker_sock="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/igloo/${broker_dir%.service}/http.sock"
		fi
		step down-broker -- "$repo/bin/igloo" down
		vm_up=""

		left=$(own_units 'igloo-*' | grep -c .)
		if [ "$left" = "0" ] && { [ -z "$broker_sock" ] || [ ! -e "$broker_sock" ]; }; then
			verdict PASS broker-teardown "down takes the broker, the tether and the socket with it"
		else
			verdict FAIL broker-teardown "$left units survived, or the socket at ${broker_sock:-<not found>} outlived its VM"
		fi
	fi
	use_layer

	cd "$repo" || exit 1
else
	verdict FAIL init "igloo init produced no project — read steps/init.txt"
fi

# ------------------------------------------------------------------- summary --
section
run_ms=$(ms_between "$run_started" "$EPOCHREALTIME")
run_time=$(printf '%dm%02ds' $((run_ms / 60000)) $((run_ms / 1000 % 60)))

{
	echo "# host-verify $(date -Is)"
	echo
	echo "$pass passed, $fail failed, $warn recorded without a verdict."
	echo
	echo "| verdict | check | what it proves |"
	echo "| --- | --- | --- |"
	while IFS=$'\t' read -r v s w; do
		echo "| $v | \`$s\` | ${w//|/\\|} |"
	done <"$results"
	echo
	echo "## Where the time went"
	echo
	echo "$run_time in all. Each section in the order it ran, with how much of it its timed"
	echo "commands took; \`artifacts/timings.tsv\` has each of those."
	echo
	echo "| section | seconds | in timed commands |"
	echo "| --- | ---: | ---: |"
	awk -F'\t' '
		FNR == 1 { next }
		FILENAME == ARGV[1] { timed[$1] += $3; next }
		{ printf "| %s | %.1f | %.1f |\n", $1, $2 / 1000, timed[$1] / 1000 }
	' "$timings" "$sections"
	echo
	echo "## Where things are"
	echo
	echo "- \`environment.txt\` — host, nix, and the IGLOO_* variables in play."
	echo "- \`steps/\` — the full output of every command, named by check."
	echo "- \`artifacts/\` — built scripts, unit properties, the guest's answers."
	echo "- \`artifacts/logs/<launch>/\` — one boot record per launch, named by the"
	echo "  check that made it rather than by its boot id: the units' output, the"
	echo "  trail written as the launch happened, and the summary."
	echo "- \`artifacts/boot-phases.tsv\` — every step of every launch, timed."
	echo "- \`artifacts/sections.tsv\` — how long each section of the script took, and"
	echo "  \`artifacts/timings.tsv\` each timed command under its section, in milliseconds."
	echo "- \`REDACTED.txt\` — how many of each \`<label>\` stands in for something that"
	echo "  identified the machine or its user: its addresses, names, paths and the like."
	echo
	echo "## Not covered here"
	echo
	echo "- What a content module cannot set: \`nix flake check\` checks it, with"
	echo "  no host needed."
	echo "- \`igloo attach\` and terminal resize: interactive, so check by hand."
	echo "- The fallback sandbox with a terminal. The checks here drive it from a"
	echo "  pipe, which proves the layout, the cleared environment and the exit"
	echo "  status but not job control or a resize — those need a real tty."
	echo "- A credential source that prompts — gpg-agent, a hardware touch. The"
	echo "  sources here answer immediately, so the 120s budget and the terminal"
	echo "  handoff are unexercised."
	echo "- A launch driven by the packaged CLI. \`packaged-self-sufficient\` runs"
	echo "  its \`doctor\` with the environment stripped, so the prerequisites are"
	echo "  known to resolve from the package alone; every launch below still"
	echo "  goes through the checkout, so the unit environment a packaged launch"
	echo "  hands its daemons is unexercised."
	echo "- A broker under load, or more than one VM brokering at once. Both"
	echo "  launches here are sequential and single-request."
	echo "- An \`https://\` upstream proxy, and a SOCKS5 one that wants a user name and"
	echo "  password. The tests run both against proxies of their own; the proxies"
	echo "  here are tinyproxy over plain HTTP and microsocks without authentication."
} >"$out/summary.md"

say ""
say "$pass passed, $fail failed, $warn notes, in $run_time."
say "Evidence: $out — start at summary.md."
exit $((fail > 0 ? 1 : 0))
