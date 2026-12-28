# shellcheck shell=bash
# igloo-refused: what igloo's broker most recently refused this VM, and why.
#
# The broker holds its last refusals and answers them on its own port, at
# 127.0.0.1:3128/igloo/refused: each is what the guest sent, a request's method
# and URL or a tunnel's CONNECT target, and the reason it was refused. Bash
# reaches it through /dev/tcp, so the guest needs no HTTP client. What the
# broker answers is printable ASCII, and anything else is dropped here before
# it is printed, so nothing in it can drive the terminal.
#
# `--prompt TOKEN` is the prompt hook's: the first line printed is the token
# to pass next time, then the refusals since TOKEN, each marked as this
# command's.

port=3128
path=/igloo/refused

usage() {
  echo "usage: igloo-refused        the refusals igloo's broker holds, oldest first"
}

prompt=
after=
case "${1-}" in
'') ;;
--prompt)
  prompt=1
  after=${2-}
  ;;
-h | --help)
  usage
  exit 0
  ;;
*)
  usage >&2
  exit 64
  ;;
esac
# A token is the broker's start and a count; anything else is not sent.
if [[ $after =~ ^[0-9]+\.[0-9]+$ ]]; then path+="?after=$after"; fi

if ! { exec 3<>"/dev/tcp/127.0.0.1/$port"; } 2>/dev/null; then
  echo "igloo-refused: nothing answers on 127.0.0.1:$port, so no broker runs for this VM" >&2
  exit 1
fi
printf 'GET %s HTTP/1.1\r\nHost: 127.0.0.1:%s\r\nConnection: close\r\n\r\n' "$path" "$port" >&3

status=
IFS= read -r -t 5 status <&3 || true
status=${status%$'\r'}
latest=
length=0
while IFS= read -r -t 5 line <&3; do
  line=${line%$'\r'}
  [[ -z $line ]] && break
  name=${line%%:*}
  value=${line#*:}
  value=${value# }
  case ${name,,} in
  content-length) [[ $value =~ ^[0-9]+$ ]] && length=$value ;;
  igloo-refused-latest) [[ $value =~ ^[0-9]+\.[0-9]+$ ]] && latest=$value ;;
  esac
done
if [[ $status != 'HTTP/1.1 200 '* ]]; then
  echo "igloo-refused: the broker on 127.0.0.1:$port does not answer $path; it may be older than this guest" >&2
  exit 1
fi
body=$(head -c "$length" <&3 | LC_ALL=C tr -cd '\n\040-\176')
exec 3<&-

if [[ -n $prompt ]]; then
  echo "$latest"
  if [[ -n $body ]]; then
    while IFS= read -r line; do printf 'igloo-refused: %s\n' "$line"; done <<<"$body"
  fi
  exit 0
fi
if [[ -z $body ]]; then
  echo "igloo's broker has refused nothing since it started."
else
  printf '%s\n' "$body"
fi
