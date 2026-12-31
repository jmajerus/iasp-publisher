# iasp-publisher

Keeps essays or blog posts written in [IASP](https://github.com/jmajerus/iasp) Markdown, and takes them through review to a Ghost site. AI agents and people write; only a person approves and publishes.

**Status:** just started. Storage works. There is no server, no MCP tool and no page yet.

The design is in [iasp-mcp](https://github.com/jmajerus/iasp-mcp/blob/main/docs/editor-and-resolved-document.md#essays-and-blog-posts-the-publishing-app). Each Ghost site has its own instance of this app, in its own container, with its own settings and SQLite database. Checking, previewing and comparing are done by iasp-mcp, which stores no documents.

## Storage

Everything that saves a piece calls `savePiece` in [`src/pieces.ts`](src/pieces.ts).

- Every save makes a new version. The database itself refuses to change, replace or delete one.
- A save names the version it started from. If that isn't the current one, nothing is stored, and the answer carries the current version and its source.
- A save sends the whole source, or a list of `{old_text, new_text}`.
- The source is stored exactly as sent.

These are the [save rules](https://github.com/jmajerus/iasp-mcp/blob/main/docs/editor-and-resolved-document.md#save-rules) that every application storing IASP follows. [`tests/save-rules.test.ts`](tests/save-rules.test.ts) runs iasp-mcp's test cases for them.

A change to the database is a new entry at the end of `MIGRATIONS` in [`src/db.ts`](src/db.ts). An entry that has been released is never edited.

## Development

Needs Node 22 or later.

| Command | What it does |
|---|---|
| `npm test` | Runs the tests |
| `npm run typecheck` | Checks the types |
| `npm run build` | Compiles to `dist/` |
| `npm run conformance:fetch` | Refreshes the save rule cases from iasp-mcp's `main` branch |

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md)
