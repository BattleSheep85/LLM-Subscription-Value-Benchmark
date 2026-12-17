#!/bin/sh
# Add (or replace) a weekly crontab line for the current user that runs scripts/unix/run-bench.sh.
#
# usage: scripts/unix/install-cron.sh [day 0-6, 0 = Sunday] [HH:MM] [repository folder]
#        scripts/unix/install-cron.sh --remove
# Default: Sunday 03:17, the repository that holds this script.
#
# cron skips a run when the computer is asleep or off at that time (Apple's launchd man
# page says so of cron). On a laptop, a macOS launchd agent or a systemd timer with
# Persistent=true catches up on missed runs instead; see docs/WINDOWS_SETUP.md. The watchdog
# workflow on GitHub reports a missed week either way.

MARK='# llm-subscription-benchmark'

if [ "$1" = "--remove" ]; then
  crontab -l 2>/dev/null | grep -v -F "$MARK" | crontab -
  echo "Removed the benchmark line from the crontab of $(id -un)."
  exit 0
fi

DAY=${1:-0}
TIME=${2:-03:17}
REPO=${3:-$(cd "$(dirname "$0")/../.." && pwd)}

case "$DAY" in [0-6]) ;; *) echo "day must be 0 to 6 (0 = Sunday)" >&2; exit 2 ;; esac
case "$TIME" in [0-2][0-9]:[0-5][0-9]) ;; *) echo "time must be HH:MM" >&2; exit 2 ;; esac
case "$REPO" in *[!A-Za-z0-9_./-]*) echo "the repository path must not contain spaces or special characters: $REPO" >&2; exit 2 ;; esac
HOUR=$(echo "$TIME" | cut -d: -f1 | sed 's/^0\([0-9]\)/\1/')
MIN=$(echo "$TIME" | cut -d: -f2 | sed 's/^0\([0-9]\)/\1/')
[ "$HOUR" -le 23 ] || { echo "hour must be 0 to 23" >&2; exit 2; }

NODE_PATH_FOUND=$(command -v node)
[ -n "$NODE_PATH_FOUND" ] || { echo "node is not on PATH. Install Node.js 22 or later first." >&2; exit 1; }
case "$NODE_PATH_FOUND" in *[!A-Za-z0-9_./-]*) echo "the node path has unusual characters: $NODE_PATH_FOUND" >&2; exit 2 ;; esac
[ -f "$REPO/scripts/unix/run-bench.sh" ] || { echo "run-bench.sh not found under $REPO" >&2; exit 1; }

LINE="$MIN $HOUR * * $DAY NODE_BIN=$NODE_PATH_FOUND /bin/sh $REPO/scripts/unix/run-bench.sh $REPO $MARK"
{ crontab -l 2>/dev/null | grep -v -F "$MARK"; echo "$LINE"; } | crontab -
echo "Installed for $(id -un): $LINE"
echo "Times are in this machine's local time zone. Logs go to $REPO/logs/."
