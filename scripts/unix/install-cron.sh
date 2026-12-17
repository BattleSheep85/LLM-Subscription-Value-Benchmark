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
#
# PATH: cron starts a job with a short PATH (often /usr/bin:/bin). The harness programs of
# the vendors are usually in other folders (~/.local/bin, the global folder of npm, a Node
# version manager), and many of them are scripts that look for "node" on PATH. So this
# script writes the PATH of the user who installs the job into the crontab line. Only
# absolute folders with plain characters are kept. The job's PATH is fixed at that moment:
# run this script again after you install a harness program in a new folder.
# Nobody has run this job under a real cron daemon for this project. The test uses a
# stand-in for the crontab command.

MARK='# llm-subscription-benchmark'

if [ "$1" = "--remove" ]; then
  crontab -l 2>/dev/null | grep -v -F "$MARK" | crontab - || { echo "crontab did not accept the new table. Nothing was removed." >&2; exit 1; }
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

# The PATH for the job: the absolute folders of the current PATH, in the same order. A
# folder with a space or another unusual character is left out and named, because the
# crontab line is not quoted. "%" is among them: cron reads it as a line break.
JOB_PATH=
set -f
OLD_IFS=$IFS
IFS=:
for entry in $PATH; do
  case "$entry" in
    /*) ;;
    *) continue ;;
  esac
  case "$entry" in
    *[!A-Za-z0-9_./+@-]*) echo "left out of the job's PATH (space or unusual character): $entry" >&2; continue ;;
  esac
  case ":$JOB_PATH:" in *":$entry:"*) continue ;; esac
  JOB_PATH="${JOB_PATH:+$JOB_PATH:}$entry"
done
IFS=$OLD_IFS
set +f
for entry in /usr/bin /bin; do
  case ":$JOB_PATH:" in *":$entry:"*) ;; *) JOB_PATH="${JOB_PATH:+$JOB_PATH:}$entry" ;; esac
done

LINE="$MIN $HOUR * * $DAY PATH=$JOB_PATH NODE_BIN=$NODE_PATH_FOUND /bin/sh $REPO/scripts/unix/run-bench.sh $REPO $MARK"
# Some cron programs cut a long line. Stop here and let the user choose a shorter PATH.
if [ "${#LINE}" -gt 900 ]; then
  echo "the crontab line would be ${#LINE} characters long, and some cron programs cut long lines." >&2
  echo "Run this script with a shorter PATH that holds node and the harness programs, for example:" >&2
  echo "  PATH=\$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin $0" >&2
  exit 1
fi
{ crontab -l 2>/dev/null | grep -v -F "$MARK"; echo "$LINE"; } | crontab - || { echo "crontab did not accept the new table. Nothing was installed." >&2; exit 1; }
echo "Installed for $(id -un): $LINE"
echo "Times are in this machine's local time zone. Logs go to $REPO/logs/."
echo "The job uses the PATH shown in that line. Run this script again after you install a harness program in a new folder."
