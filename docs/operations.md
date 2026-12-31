# Running an instance

Each instance has its own Debian container, set up and deployed from a checkout of this repository.

| Instance | Container | For |
|---|---|---|
| `essay` | `iasp-essay.localdomain` | Essays |
| `blog` | `iasp-blog.localdomain` | Blog posts |

The commands below need SSH to `authoring` on the container with a key, and passwordless `sudo` there.

## Setting one up

1. `npm run deploy -- essay --provision` installs Node and SQLite, and makes the app's user and folders.
2. Copy `.env.example` to `.env.essay` and fill it in. The database, host and port are the same on every container and don't need setting. Git ignores this file.
   For agents to reach it, make a key with `openssl rand -hex 32` and set it as `PUBLISHER_AGENT_KEY`. The same key goes in iasp-mcp's settings for this site.
3. `npm run deploy -- essay --settings` checks the settings and sends them.
4. `npm run deploy -- essay` installs the first release.
5. In Cloudflare, point a public hostname at port 8000 of the container, behind an Access application. Leave sign-in for MCP clients off there: the address is for people. Without it, only `/health` and the API for agents answer.

## Deploying

`npm run deploy -- essay` runs the tests, then sends the checkout. On the container it stops the app, copies the database to `publisher.db.before-deploy`, starts the new release, and waits for `/health` to name it.

If it doesn't answer, the previous release starts again. If that one can't open the database, because the new release had upgraded it, the copy is put back.

Only one deploy or settings update runs at a time on a container; a second is refused. Once started, a deploy finishes even if the connection drops.

## Backups

Proxmox Backup Server backs up each container on its schedule, and can restore the whole container or single files from it. The app makes no backups of its own. Whatever was saved since the last backup is lost with the container, so that schedule sets how much that can be.

To copy the database by hand, while the app runs:

```bash
sudo -u publisher sqlite3 /var/lib/iasp-publisher/publisher.db ".backup '/var/lib/iasp-publisher/copy.db'"
```

## Files on a container

| Path | What it is |
|---|---|
| `/etc/iasp-publisher/env` | The settings |
| `/var/lib/iasp-publisher/publisher.db` | The database |
| `/opt/iasp-publisher/current` | The running release |

`journalctl -u iasp-publisher` shows the app's log.
