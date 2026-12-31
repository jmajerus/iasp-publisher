# Running an instance

Each instance has its own Debian container, set up and deployed from a checkout of this repository.

| Instance | Container | For |
|---|---|---|
| `essay` | `iasp-essay.localdomain` | Essays |
| `blog` | `iasp-blog.localdomain` | Blog posts |

The commands below need SSH to `authoring` on the container with a key, and passwordless `sudo` there.

## Setting one up

1. `npm run deploy -- essay --provision` installs Node and makes the app's user and folders.
2. Copy `.env.example` to `.env.essay` and fill it in. On a container, use `PUBLISHER_DB=/var/lib/iasp-publisher/publisher.db` and `PUBLISHER_HOST=0.0.0.0`. Git ignores this file.
   For agents to reach it, make a key with `openssl rand -hex 32` and set it as `PUBLISHER_AGENT_KEY`. The same key goes in iasp-mcp's settings for this site.
3. `npm run deploy -- essay --settings` checks the settings and sends them.
4. `npm run deploy -- essay` installs the first release.
5. In Cloudflare, point a public hostname at port 8000 of the container, behind an Access application. Leave sign-in for MCP clients off there: the address is for people. Without it, only `/health` and the API for agents answer.

## Deploying

`npm run deploy -- essay` runs the tests, then sends the checkout. On the container it:

1. stops the app and backs up the database
2. checks the database and brings it up to the new schema
3. starts the new release on a port that only the container reaches, and waits for `/health` to name that release
4. switches over, and checks `/health` again

Deploys, restores, backups and new settings never overlap on a container. One that finds another running waits for up to a minute, and then gives up. The nightly backup waits for up to 15 minutes.

If any step fails, the previous release starts again. If the schema had changed, the backup is put back, and the failed release's database is kept as `publisher.db.failed-<release>`. If the app can't be stopped, the database isn't touched, and the script says where everything is. Three releases are kept, the running one and the one before it always among them.

## Backups

| Copy | When | Where |
|---|---|---|
| `nightly-<date>.db` | Every night at 03:50 UTC, the last 14 | `/var/lib/iasp-publisher/backups` |
| `before-<release>.db` | At each deploy, the last 14 | The same folder |
| The whole container | As scheduled in Proxmox Backup Server | Outside the container |

Each database backup is one file, checked before it replaces anything.

To restore one, on the container:

```bash
sudo ls /var/lib/iasp-publisher/backups
iasp-publisher restore /var/lib/iasp-publisher/backups/nightly-2026-12-31.db
```

The backup is checked and brought up to date before the app stops. The database it replaces is kept as `publisher.db.replaced-<time>`. If the app doesn't answer on the restored one, the old one is put back, and the restored one is kept as `publisher.db.failed-<time>`. These kept copies are never removed automatically.

## Files on a container

| Path | What it is |
|---|---|
| `/etc/iasp-publisher/env` | The settings |
| `/var/lib/iasp-publisher/publisher.db` | The database |
| `/opt/iasp-publisher/current` | The running release |

`journalctl -u iasp-publisher` shows the app's log.
