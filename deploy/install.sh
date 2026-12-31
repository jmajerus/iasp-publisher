#!/bin/bash
# Installs one release from the archive tools/deploy.mjs sent, as root: install.sh <release id> <archive>.
#
# The app is stopped before the database is backed up, and the new release is first tried on a port that only this
# machine reaches, so nothing can be saved until it has answered. If any step fails, the previous release comes back,
# with the backup when the schema had changed. The failed release's database is kept beside it.
#
# Whatever changes the database, the settings or the release first locks the folder /etc/iasp-publisher: this script,
# a restore, new settings, and every backup. So no two of them ever run at the same time.
set -euo pipefail
umask 027
id=$1
archive=$2
base=/opt/iasp-publisher
state=/var/lib/iasp-publisher
settings=/etc/iasp-publisher/env
release=$base/releases/$id
trial_port=18000
trap 'rm -f "$archive"' EXIT
# A connection that drops ends the deploy like any failure, by way of the EXIT trap.
trap 'exit 1' HUP INT TERM PIPE

[ -f "$settings" ] || { echo "This instance has no settings yet: run the deploy with --settings first." >&2; exit 1; }
# Held until this script ends, roll-back included.
exec 9< /etc/iasp-publisher
flock -w 60 9 || { echo "Another deploy, restore or backup is running on this container." >&2; exit 1; }

# The CLI of the release in $1, as the app's own user. The settings are never read by this shell, which is root's.
cli() { local from=$1; shift; (cd "$from" && runuser -u publisher -- node --env-file="$settings" dist/main.js "$@"); }

# Waits for /health on port $1 to name release $2, for as long as process $3 runs when one is given.
healthy() {
  local answer=""
  for _ in $(seq 1 20); do
    answer=$(curl -s -m 5 "http://127.0.0.1:$1/health" || true)
    case $answer in *'"ok":true'*"\"id\":\"$2\""*) return 0 ;; esac
    [ -z "${3:-}" ] || kill -0 "$3" 2>/dev/null || break
    sleep 0.5
  done
  echo "Port $1 answered: ${answer:-nothing}" >&2
  return 1
}

install_units() {
  install -m 0644 "$1"/deploy/*.service "$1"/deploy/*.timer /etc/systemd/system/
  install -m 0755 "$1/deploy/iasp-publisher" /usr/local/bin/iasp-publisher
  systemctl daemon-reload
}

# Stops the app, and fails unless it really has: whatever follows touches the database.
stop_app() {
  local state pid
  systemctl stop iasp-publisher.service 2>/dev/null || true # fails too where the app isn't installed yet
  state=$(systemctl show --property=ActiveState --value iasp-publisher.service)
  pid=$(systemctl show --property=MainPID --value iasp-publisher.service)
  case $state:$pid in inactive:0 | failed:0) return 0 ;; esac
  echo "The app doesn't stop (it is ${state:-in an unknown state}, process ${pid:-unknown})." >&2
  return 1
}

# Starts the app. systemd refuses a sixth start within ten seconds, to end crash loops; these are meant, so they don't
# count, or a roll-back could be the one that is refused.
start_app() {
  systemctl reset-failed iasp-publisher.service 2>/dev/null || true
  systemctl start iasp-publisher.service
}

mkdir "$release" # fails if there is one of that name, which then isn't this script's to remove
trap 'rm -rf "$archive" "$release"' EXIT
tar xzf "$archive" -C "$release"
rm -f "$archive"
(cd "$release" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
chown -R root:publisher "$release"
values=$(cli "$release" settings)
{ read -r database; read -r port; read -r site; } <<< "$values"

previous=$(readlink "$base/current" || true)
backup=""
schema=""
trial=""

# Ends the trial, and returns only when it has let go of the database.
stop_trial() {
  [ -n "$trial" ] || return 0
  kill "$trial" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$trial" 2>/dev/null || break; sleep 0.2; done
  kill -KILL "$trial" 2>/dev/null || true
  wait "$trial" || true
  trial=""
}

roll_back() {
  local status=$?
  trap - EXIT
  trap '' HUP INT TERM PIPE # nothing may cut this short
  set +e
  echo "The deploy failed." >&2
  stop_trial
  if ! stop_app; then
    echo "So nothing was put back. The release is $release, and the backup is ${backup:-not made yet}. Deploy again once it has stopped." >&2
    exit "$status"
  fi
  journalctl -u iasp-publisher.service -n 20 --no-pager 2>/dev/null
  if [ -n "$backup" ] && [ "$(cli "$release" schema 2>/dev/null)" != "$schema" ]; then
    for end in "" -wal -shm; do [ ! -e "$database$end" ] || mv "$database$end" "$database.failed-$id$end"; done
    if ! install -o publisher -g publisher -m 0640 "$backup" "$database"; then
      echo "The backup $backup could not be put back, so the app is left stopped." >&2
      exit "$status"
    fi
    echo "The database is back as it was. The failed release's is $database.failed-$id." >&2
  fi
  if [ -n "$previous" ]; then
    ln -sfn "$previous" "$base/current"
    install_units "$previous"
    start_app
    if healthy "$port" "$(basename "$previous")"; then echo "Release $(basename "$previous") is running again." >&2
    else echo "Release $(basename "$previous") did not come back: see journalctl -u iasp-publisher." >&2; fi
  else
    systemctl disable --quiet --now iasp-publisher.service iasp-publisher-backup.timer 2>/dev/null
    rm -f "$base/current"
  fi
  rm -rf "$release"
  exit "$status"
}
trap roll_back EXIT

stop_app
if [ -e "$database" ]; then
  schema=$(cli "$release" schema)
  backup=$(cli "$release" backup "$state/backups" --name "before-$id")
  echo "Backed up to $backup."
fi
migrated=$(cli "$release" migrate) # on a line of its own: inside echo, a failure would be ignored
echo "The database has schema $migrated."

(cd "$release" && PUBLISHER_HOST=127.0.0.1 PUBLISHER_PORT=$trial_port exec setpriv --reuid=publisher --regid=publisher --init-groups node --env-file="$settings" dist/main.js serve) &
trial=$!
healthy "$trial_port" "$id" "$trial"
stop_trial

ln -sfn "$release" "$base/current"
install_units "$release"
systemctl enable --quiet iasp-publisher.service iasp-publisher-backup.timer
systemctl start iasp-publisher-backup.timer
start_app
healthy "$port" "$id"
trap - EXIT

echo "$site is running release $id."
# Keep this release, the one it replaced, and the newest other one. A name has the time of the computer that sent it,
# so the order of names alone could take the running one for the oldest.
others=$(ls -1d "$base"/releases/* | grep -vxF -e "$release" -e "${previous:-$release}" || true) # none is no failure
sort <<< "$others" | head -n -1 | xargs -r rm -rf
