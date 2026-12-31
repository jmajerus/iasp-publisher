#!/bin/bash
# Sets up a new container for one instance. tools/deploy.mjs --provision runs it as root.
# Running it again changes nothing that is already in place.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update -q
# better-sqlite3 has no ready-made build for every system, so npm may compile it.
apt-get install -y -q ca-certificates curl gnupg build-essential python3
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q
  apt-get install -y -q nodejs
fi

id publisher >/dev/null 2>&1 || useradd --system --home-dir /var/lib/iasp-publisher --shell /usr/sbin/nologin publisher
install -d -o publisher -g publisher -m 0750 /var/lib/iasp-publisher /var/lib/iasp-publisher/backups
install -d -m 0755 /opt/iasp-publisher /opt/iasp-publisher/releases
install -d -o root -g publisher -m 0750 /etc/iasp-publisher
echo "$(hostname) is set up, with Node $(node --version)."
