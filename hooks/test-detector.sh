#!/usr/bin/env bash
# No network and no real Muse runtime. Assert the detector's decision and persistent deduplication.
set -euo pipefail
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
export HATCH_HOOK_STATE_DIR="$dir" HATCH_HOOK_RUNTIME="$dir/runtime.sh"
cat > "$HATCH_HOOK_RUNTIME" <<'EOF'
silent() { echo silent; exit 0; }
wake() { echo "wake $1 $2"; exit 0; }
curl() {
  if [[ "$fixture" == fail ]]; then return 28; fi
  printf '%s' "$fixture"
}
EOF
file="$(dirname "$0")/muse-detector.sh"
sed -e "s/^mode='silent'/mode='wake'/" "$file" > "$dir/live.sh"
ref=$(printf 'a%.0s' {1..64})
for fixture in fail ':204' ':403' ':429' 'bogus:200' "$ref:302"; do
  [[ "$(fixture="$fixture" bash "$dir/live.sh")" == silent ]]
done
export fixture="$ref:200"
[[ "$(bash "$file")" == silent ]]
[[ "$(bash "$dir/live.sh")" == "wake nexwork_message {\"reference\":\"$ref\"}" ]]
[[ "$(bash "$dir/live.sh")" == silent ]]
echo 'ok: fail closed, silent observation, wake once, ignore duplicate'
