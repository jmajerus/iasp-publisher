# iasp-publisher

Keeps essays or blog posts written in [IASP](https://github.com/jmajerus/iasp) Markdown, and takes them through review to a Ghost site. AI agents and people write; only a person approves and publishes.

**Status:** just started. Storage, sign-in and the API for agents work. There are no pages for pieces yet.

The design is in [iasp-mcp](https://github.com/jmajerus/iasp-mcp/blob/main/docs/editor-and-resolved-document.md#essays-and-blog-posts-the-publishing-app). Each Ghost site has its own instance of this app, in its own container, with its own settings and SQLite database. Checking, previewing and comparing are done by iasp-mcp, which stores no documents.

## Storage

Everything that saves a piece calls `savePiece` in [`src/pieces.ts`](src/pieces.ts).

- Every save makes a new version. The database itself refuses to change, replace or delete one.
- A save names the version it started from. If that isn't the current one, nothing is stored, and the answer carries the current version and its source.
- A save sends the whole source, or a list of `{old_text, new_text}`.
- The source is stored exactly as sent.

These are the [save rules](https://github.com/jmajerus/iasp-mcp/blob/main/docs/editor-and-resolved-document.md#save-rules) that every application storing IASP follows. [`tests/save-rules.test.ts`](tests/save-rules.test.ts) runs iasp-mcp's test cases for them.

A change to the database is a new entry at the end of `MIGRATIONS` in [`src/db.ts`](src/db.ts). An entry that has been released is never edited.

## Signing in

The pages need a sign-in through Cloudflare Access. [`src/sign-in.ts`](src/sign-in.ts) checks the token that Access signs, and that the person is listed in `PUBLISHER_PEOPLE`.

- **An agent isn't its owner.** An agent signs in through a person's account, but Access marks a token that an MCP client got with an `oauth` claim. A token with that claim is an agent's, and can never do what only a person may.
- **The LAN is no sign-in.** The other services on this network trust it. Here that would let any program on it approve and publish.
- **What this can't tell apart:** a program that uses a person's own browser session, or a token that `cloudflared access login` got for them, looks like that person.

## Agents

Agents don't connect here. They use iasp-mcp's tools, and iasp-mcp calls this API over the local network, with a key that only it and this instance have (`PUBLISHER_AGENT_KEY`). Without that setting, the API refuses everything.

| Request | What it does |
|---|---|
| `GET /api/agent/pieces?query=&limit=&offset=` | Lists pieces, the latest saved first |
| `GET /api/agent/pieces/<name>?version=` | Reads a piece: its current version, or the one named |
| `GET /api/agent/pieces/<name>/versions` | Lists its versions, without their sources |
| `POST /api/agent/pieces/<name>` | Saves a version: `base_version`, `source` or `changes`, and `saved_by` |

- **Every save is recorded as an agent's.** The API has no way to approve or publish, and must never get one.
- **The key crosses the network in every request.** Over `http://`, use it only on a network you trust, as with the other services here; anywhere else, put HTTPS in front.
- **It refuses anything that came through Cloudflare**, even with the key.
- A save answers 201 (saved), 200 (unchanged), 409 (the piece has moved on; the answer has its current source) or 422 (the changes don't fit). A source can have 500,000 characters.

## Settings

[`.env.example`](.env.example) lists them. The server won't start until they are complete, and says everything that is missing.

`/health` gives the instance's name, its release and its database schema. It answers without a sign-in to anyone who can reach the port.

[Running an instance](docs/operations.md) covers setup, deploys, backups and restoring.

## Development

Needs Node 22.12 or later.

| Command | What it does |
|---|---|
| `npm run serve` | Starts the server with the settings in `.env` |
| `npm test` | Runs the tests |
| `npm run typecheck` | Checks the types |
| `npm run build` | Compiles to `dist/` |
| `npm run deploy -- essay` | Tests and deploys to an instance |
| `npm run conformance:fetch` | Refreshes the save rule cases from iasp-mcp's `main` branch |

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md)
