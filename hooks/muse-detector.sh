#!/usr/bin/env bash
# Muse scheduling probe. No credentials. Only change the URL and the explicit mode.
set -eu
source "$HATCH_HOOK_RUNTIME"
endpoint='https://example.invalid/v1/signal'
mode='silent'
if [[ "$endpoint" != https://* ]]; then silent; fi
start=$(date +%s%3N)
# Exactly one HTTPS GET. A proxy error, redirect, timeout, or malformed body must not wake a worker.
if ! reply=$(curl -sS --proto '=https' --connect-timeout 6 --max-time 25 --max-filesize 256 \
    -w ':%{http_code}' "$endpoint" 2>/dev/null); then
  printf 'nx-probe network_error elapsed_ms=%s\n' "$(( $(date +%s%3N) - start ))" >&2
  silent
fi
code=$(printf '%s' "$reply" | tail -c 3)
elapsed=$(( $(date +%s%3N) - start ))
if [[ "$reply" =~ ^([a-f0-9]{64}):200$ ]]; then
  ref=${BASH_REMATCH[1]}
  if [[ "$mode" == silent ]]; then
    printf 'nx-probe pending elapsed_ms=%s\n' "$elapsed" >&2
    silent
  fi
  if [[ "$mode" == wake && -n "${HATCH_HOOK_STATE_DIR:-}" && -d "$HATCH_HOOK_STATE_DIR" ]]; then
    # One trial wake per reference. Do not retry model work if the outcome is uncertain.
    if (umask 077; mkdir "$HATCH_HOOK_STATE_DIR/nx-$ref") 2>/dev/null; then
      wake "nexwork_message" "{\"reference\":\"$ref\"}"
    fi
  fi
else
  printf 'nx-probe http=%s elapsed_ms=%s\n' "$code" "$elapsed" >&2
fi
silent
