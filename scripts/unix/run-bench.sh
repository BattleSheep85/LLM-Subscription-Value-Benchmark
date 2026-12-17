#!/bin/sh
# What the cron job runs on Linux or macOS. Same steps as scripts/windows/Run-Bench.ps1:
# git pull --ff-only on main, run the benchmark, append output to logs/bench-<date>.log,
# keep the newest 20 logs, exit with the benchmark's exit code. No secrets in this file.
#
# usage: scripts/unix/run-bench.sh [repository folder]
# NODE_BIN may name the node program when cron's PATH does not include it.

REPO=${1:-$(cd "$(dirname "$0")/../.." && pwd)}
BRANCH=${BENCH_BRANCH:-main}
NODE_BIN=${NODE_BIN:-node}
KEEP=20

cd "$REPO" || exit 1
mkdir -p logs
LOG="logs/bench-$(date +%Y-%m-%d).log"

say() { printf '[%s] %s\n' "$(date +%Y-%m-%dT%H:%M:%S%z)" "$*" >> "$LOG"; }

say "start, user $(id -un), folder $REPO"
current=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
if [ "$current" = "$BRANCH" ]; then
  git pull --ff-only origin "$BRANCH" >> "$LOG" 2>&1 || say "git pull failed. Running with the code already in the folder."
else
  say "the checkout is on branch '$current', not '$BRANCH'. Not pulling. Results will be written but not pushed."
fi

"$NODE_BIN" bench/cli.mjs run --all --scheduled >> "$LOG" 2>&1
code=$?
say "end, exit code $code"

# Log names have no spaces, so plain word splitting is safe here.
ls -1t logs/bench-*.log 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do rm -f "$old"; done

exit $code
