# shellcheck shell=bash
# Sourced by every interactive bash: after igloo's broker refuses something,
# the next prompt says what and why, once. Nothing is printed at a shell's
# first prompt, since what the broker held before the shell started is not
# news to it, nor when no broker answers. The exit status a prompt shows is
# the command's, not this hook's.
__igloo_refused_prompt() {
  local status=$? out
  if out=$(igloo-refused --prompt "${__igloo_refused_seen-}" 2>/dev/null); then
    if [[ -n ${__igloo_refused_seen+set} && $out == *$'\n'* ]]; then
      printf '%s\n' "${out#*$'\n'}"
    fi
    __igloo_refused_seen=${out%%$'\n'*}
  fi
  return "$status"
}
PROMPT_COMMAND+=(__igloo_refused_prompt)
