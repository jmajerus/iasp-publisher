#!/bin/bash
# Installs one release, as root: install.sh <release id> <archive>. If it doesn't answer, the previous release comes back.
# tools/deploy.mjs runs this as a systemd unit, so that only one runs at a time, and a dropped connection doesn't end it.
set -euo pipefail
umask 027
release=/opt/iasp-publisher/releases/$1
archive=$2
current=/opt/iasp-publisher/current
database=/var/lib/iasp-publisher/publisher.db
copy=$database.before-deploy
trap 'rm -f "$archive"' EXIT

[ -f /etc/iasp-publisher/env ] || { echo "This instance has no settings yet: run the deploy with --settings first." >&2; exit 1; }
previous=$(readlink "$current" || true)

mkdir "$release"
tar xzf "$archive" -C "$release" --no-same-owner --no-same-permissions
# Packages may run scripts of their own as they are installed. So that is done as the app's user, in a folder with
# nothing else in it that root would use later.
packages=$(mktemp -d)
trap 'rm -rf "$archive" "$packages"' EXIT
cp "$release/package.json" "$release/package-lock.json" "$packages"
chown -R publisher:publisher "$packages"
(cd "$packages" && runuser -u publisher -- env HOME="$packages" npm ci --omit=dev --no-audit --no-fund --loglevel=error)
# Copied, not moved: a file made there could have a second name outside the release, by which the app's user could reach it.
cp -R "$packages/node_modules" "$release"
chown -R root:publisher "$release"
chmod -R g-w,o-w "$release"

copy_database() {
  rm -f "$copy"
  [ ! -e "$database" ] || runuser -u publisher -- sqlite3 "$database" ".backup '$copy'"
}

# Runs the release in $1, and succeeds once it answers.
run() {
  ln -sfn "$1" "$current"
  install -m 0644 "$1/deploy/iasp-publisher.service" /etc/systemd/system/
  systemctl daemon-reload
  systemctl reset-failed iasp-publisher.service 2>/dev/null # systemd counts quick starts, and would refuse the sixth
  systemctl enable --quiet iasp-publisher.service
  systemctl start iasp-publisher.service
  for _ in $(seq 1 20); do
    if curl -s -m 5 http://127.0.0.1:8000/health | grep -q "\"ok\":true.*\"id\":\"$(basename "$1")\""; then return 0; fi
    sleep 0.5
  done
  return 1
}

[ -z "$previous" ] || systemctl stop iasp-publisher.service
if copy_database && run "$release"; then
  echo "Release $1 is running."
  find /opt/iasp-publisher/releases -mindepth 1 -maxdepth 1 ! -path "$release" ! -path "${previous:-$release}" -exec rm -rf {} +
  exit
fi

set +e # what follows goes on whatever fails, even writing to a connection that is gone
echo "The deploy failed." >&2
journalctl -u iasp-publisher.service -n 20 --no-pager >&2
systemctl stop iasp-publisher.service
if [ -z "$previous" ]; then
  systemctl disable --quiet iasp-publisher.service
  rm "$current"
  exit 1
fi
if ! run "$previous" && [ -e "$copy" ]; then
  # An older release doesn't open a database that a newer one has upgraded.
  systemctl stop iasp-publisher.service
  for end in "" -wal -shm; do [ ! -e "$database$end" ] || mv "$database$end" "$database.failed$end"; done
  install -o publisher -g publisher -m 0640 "$copy" "$database"
  echo "The database is back as it was before the deploy. The failed release's is $database.failed." >&2
  run "$previous" || { echo "The previous release doesn't answer: see journalctl -u iasp-publisher." >&2; exit 1; }
fi
echo "The previous release is running again." >&2
exit 1
