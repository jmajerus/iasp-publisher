# iasp-publisher

Keeps essays or blog posts written in [IASP](https://github.com/jmajerus/iasp) Markdown, and takes them through review to where they are published. AI agents and people write; only a person approves and publishes.

**Status:** in progress. Pieces can be written, credited and approved. A person publishes them from here to Ghost, or by pasting the finished text elsewhere, and the app records where each one is public.

The design is in [iasp-mcp](https://github.com/jmajerus/iasp-mcp/blob/main/docs/editor-and-resolved-document.md#essays-and-blog-posts-the-publishing-app). Each site has its own instance of this app, in its own container, with its own settings and SQLite database. Checking, previewing and comparing are done by iasp-mcp, which stores no documents.

## Storage

Everything that saves a piece calls `savePiece` in [`src/pieces.ts`](src/pieces.ts).

- Every save makes a new version. The database itself refuses to change, replace or delete one.
- A save names the version it started from. If that isn't the current one, nothing is stored, and the answer carries the current version and its source.
- A save sends the whole source, or a list of `{old_text, new_text}`.
- The source is stored exactly as sent.

A version also has these details. They change what readers see as the source does, so changing one makes a new version, and approving a version will approve them with it. A detail that a save leaves out stays as it was; `null` takes it out.

| Detail | What it is |
|---|---|
| `for` | What the piece is written for: `{kind, id}`, such as the catalogue `tides`. Only one piece at a time can be for the same thing. `PUBLISHER_TARGETS` lists the kinds a site has; a blog has none |
| `stage`, `csl`, `bibtex_content` | How iasp-mcp renders it, under the names of its arguments. `csl` is a style's name, never a path |
| `credit` | Who wrote it, in [provenance-mcp's shape](https://github.com/jmajerus/provenance-mcp/blob/main/schema/provenance.schema.json). An agent is added to it when it saves, and only a person can change it otherwise |

The title, summary and tags are in the source's front matter, where iasp-mcp reads them, and nowhere else.

These are the [save rules](https://github.com/jmajerus/iasp-mcp/blob/main/docs/editor-and-resolved-document.md#save-rules) that every application storing IASP follows. [`tests/save-rules.test.ts`](tests/save-rules.test.ts) runs iasp-mcp's test cases for them.

A change to the database is a new entry at the end of `MIGRATIONS` in [`src/db.ts`](src/db.ts). An entry that has been released is never edited.

## Signing in

The app is for the local network, like Concept Clusters' admin. What it publishes is public; the app isn't, and it refuses whatever comes through Cloudflare. Only the [public page](#the-public-page) is for everyone, on a port of its own.

You sign in once in each browser, with the site's key (`PUBLISHER_ADMIN_KEY`). A cookie keeps you signed in for a year, or until you sign out or the key changes. What you save is recorded under `PUBLISHER_AUTHOR_NAME`. See [`src/sign-in.ts`](src/sign-in.ts).

- **Being on the network is no sign-in.** The other services there trust it. Here that would let any program on it approve and publish.
- **Agents have another key**, which opens only [their API](#agents). The two can't be the same.
- **What this can't tell apart:** a program that can read your key, or uses your browser, looks like you.
- **The key and the cookie cross the network unencrypted**, so use the app only on a network you trust.

## Pages

| Page | What it shows |
|---|---|
| `/` | The pieces, the latest saved first, and a search |
| `/pieces/<name>` | The source with line numbers, the details, and every version |
| `/pieces/<name>/preview` | What iasp-mcp's checks found, and the piece as a page |
| `/pieces/<name>/changes` | What differs from the version before it, or from any earlier one |
| `/new`, `/pieces/<name>/edit` | A form to start or change a piece, its target and its citation settings. It can check and preview the text without saving, and open it [in Typora](docs/typora.md) |
| `/pieces/<name>/credit` | Who is credited, for a person to change |
| `/pieces/<name>/review` | Where the piece stands, and a person's decision about it |
| `/pieces/<name>/publishing` | [Where the piece is public](#publishing), and which version is there |
| `/pieces/<name>/publishing/text` | The finished text of an approved version, to copy |

The three for reading a piece take `?version=` for an earlier version.

- **A failed save keeps the text.** If someone else saved first, nothing is stored: the form comes back with the person's text, and shows what saving it would change in the new version.
- **The text can be written in Typora** or another editor on your computer, with the page's checks and preview next to it. See [Writing in Typora](docs/typora.md).
- **Line endings stay as they were.** Browsers change them all, so the app puts them back. Only a source that mixes both kinds comes out with one.
- **Only this site's own form can save.** The browser says which site a request came from (`Origin`, or `Sec-Fetch-Site` where it sends that), and any other is refused.
- **iasp-mcp does the checking, rendering and comparing**, through its [endpoints for editors](https://github.com/jmajerus/iasp-mcp/blob/main/docs/editor-api.md). `IASP_MCP_URL` is its address. Without an answer from it, the pages still show the sources.
- **The preview is the whole piece**: quotes checked against the saved ones, notes from the library's records, the credit line and web images. iasp-mcp looks all of that up. What it can't get is listed under the checks, and the rest still shows. The site's own look isn't in it.
- **A source is never trusted.** The pages show it as text. The preview is in a sandboxed frame that runs no scripts and loads nothing.

## Changing the credit

The credit page shows [provenance-mcp's `<provenance-editor>`](https://github.com/jmajerus/provenance-mcp/blob/main/docs/DESIGN.md#editor-element), the web component that Concept Clusters uses too. With it a person says what their own part was, names an AI that couldn't be recognised, sets its model, adds or removes contributors, and records who reviewed the piece.

- **The rules are provenance-mcp's.** This app passes on the component's script and its questions, so the browser talks only to this app, and there is no copy to fall behind.
- **"You" is who is signed in**, by the name in `PUBLISHER_AUTHOR_NAME`. The browser never says who that is.
- **Saving makes a new version**, which has to be reviewed like any other. The changes are made to the credit stored here, not to the copy the browser had. If someone changed the credit meanwhile, nothing is saved.
- **The byline shown is the one iasp-mcp prints.**
- **While provenance-mcp is down**, the page shows the credit as it is, and it can't be changed.

## Review

1. **A person or an [agent](#sending-for-review) sends the current version for review.** With `GHOST_DRAFTS=on`, iasp-mcp renders it into a Ghost draft. That draft is what gets reviewed.
2. **A person approves it, or says what should change.** The list has a section for everything that waits.
3. **A person [publishes](#publishing) what was approved.** For Ghost, **Approve and publish** does both at once.

- **An approval is of what the person saw.** It is refused when a newer version was saved, when the piece was sent again, or when someone edited the draft in Ghost. If iasp-mcp can't say whether the draft was edited, it is refused too.
- **The first send never writes over a post that is there.** It makes a new draft, or names the post it found. If that post is this piece's own, give its id in the form: it is used only when iasp-mcp says that it is tagged for the piece's target, and no other piece was sent to it or ever had that target. Later sends go to the same post, and take off the tags of what the piece was for before.
- **A published post isn't touched by a review.** With `GHOST_PUBLISH_KEY`, the review shows what would replace it: the preview, what changed in the source, and the post's new title, excerpt and tags. It also says when:
  - someone edited the post in Ghost, and publishing would replace that
  - words will change where the source didn't, because the renderer or a cited record changed

  Without the key, iasp-mcp refuses, and says to unpublish the post in Ghost first.
- **Reviews and decisions are only added to**, like versions. Which version is approved follows from them.

## Publishing

A site's settings name its places: `GHOST_DRAFTS=on` is the Ghost site, and `PUBLISHER_BY_HAND` lists those where you publish by hand, such as Substack. For each, the publishing page shows which version is public and at what address:

| State | Meaning |
|---|---|
| Not published | It isn't there, or was taken down |
| Up to date | The approved version is there |
| Behind | An earlier approved version is there. The list of pieces shows these too |
| Published without approval | Someone published a draft in Ghost that nobody had approved here |

**In Ghost**, with `GHOST_PUBLISH_KEY` set, press **Publish version N** or **Update the post**. Readers see it at once, at the same address as before, and no email is sent. The app and iasp-mcp publish only what was approved:

- **A draft** is published as it is in Ghost, if its text is still the approved one. A title, excerpt, tag or image that you set there stays.
- **A public post** gets the approved version's text, title, excerpt and tags. If anything in the post was changed after the version was sent, or the version no longer comes out the same, nothing is published, and it has to be sent again.
- **If an answer is lost**, press it again. The app looks at what Ghost has first, and publishes nothing twice.

You can still publish, update or unpublish the post in Ghost itself. Then press **Record what Ghost has**. The app reads the post and records its address and which version it is. If its text, title, excerpt or tags were changed in Ghost after it was sent, or can't be compared, the page says so. Sending a new version to an unpublished post records that it was taken down.

**By hand**, copy the finished text, paste it into the other place's editor, publish it, and give the app its address. Only an approved version can be recorded. The app can't see what is there: if you take it down or change its address, record that.

- **What is copied** is shown on the page. Most places drop a page's style, so boxes become quotations under their name (`Warning`, `Sidebar`). The title is left out, since most places have a field for it, and links between notes and text become plain text. Check the images, as some places drop pasted ones.
- **A piece has one main address**, for search engines and citations. It is the first place where it was published, unless you choose another. Where another place has a setting for the original (canonical) address, give it that one.
- **These records are only added to**, like versions. Agents can read where a piece is published (`published`, with the Ghost post's `post_id`), and can't change it.

[`assets/finished.js`](assets/finished.js) makes the text that is copied. It runs in the browser, on iasp-mcp's preview.

## The public page

Port 8001 has one page for everyone, without a sign-in: the pieces that readers can see, by title, each with its summary and links to where it is published. The port answers nothing else, so a public address that leads to it can't reach the app. `PUBLISHER_TITLE` is the page's title.

- **Drafts aren't on it**, nor anything that was taken down. A title and summary come from the version that is public, so a later one gives nothing away.
- **Addresses on the local network aren't either.** A piece that is only on a wiki there isn't listed.
- **It gives no dates.** The app knows when a publication was recorded, which for copied pieces isn't when they came out.

## Agents

Agents don't connect here. They use iasp-mcp's tools, and iasp-mcp calls this API over the local network, with a key that only it and this instance have (`PUBLISHER_AGENT_KEY`). `PUBLISHER_APP_KEYS` gives other applications keys of their own: Concept Clusters passes its agents' essays on here. Without either setting, the API refuses everything.

| Request | What it does |
|---|---|
| `GET /api/agent/pieces?query=&for=&limit=&offset=` | Lists pieces, the latest saved first. `for=catalogue:tides` finds the one for that catalogue |
| `GET /api/agent/pieces/<name>?version=` | Reads a piece: its current version, or the one named |
| `GET /api/agent/pieces/<name>/versions` | Lists its versions, without their sources |
| `POST /api/agent/pieces/<name>` | Saves a version: `base_version`, `saved_by`, and `source` or `changes`, or only details |
| `POST /api/agent/pieces/<name>/review` | [Sends a version for review](#sending-for-review): `version`, `sent_by` |

- **Every save and send is recorded as an agent's**, under the name that the caller gives (`saved_by`, `sent_by`). For an application with its own key, its name is added: `claude-code, through Concept Clusters`. The API has no way to approve or publish, and must never get one. An agent can read where a piece stands (`review`). `changes_requested` holds what a person last asked for, and of which version, until a version is approved.
- **An agent can't say who is credited.** Agents can read the credit. The app adds them to it, as below.
- **The key crosses the network in every request.** Over `http://`, use it only on a network you trust, as with the other services here; anywhere else, put HTTPS in front.
- A save answers 201 (saved), 200 (unchanged), 409 (the piece has moved on; the answer has its current source and details) or 422 (the changes don't fit). A source can have 500,000 characters.

### Sending for review

An agent sends the current version as a person does, and then a person decides. The answer's `result` says what happened:

| `result` | Status | Meaning |
|---|---|---|
| `sent` | 201 | It waits for a person. `preview_url` is the Ghost draft's. It is `null` if the site makes none, and for a post that is public, which stays as it is; `issues` and `warnings` are what the checks still say |
| `in-review`, `approved` | 200 | This version waits already, or is approved. Nothing was done |
| `stale` | 409 | It isn't the current version (`current_version`) |
| `changes-requested` | 409 | A person asked for changes in this version, so a new one has to be saved first |
| `errors` | 422 | The checks found an error, such as words that differ from the saved quote. `issues` has all they found |
| `not-sent` | 409 | `reason` says why, such as a credit that waits, or iasp-mcp being down |

An agent can't do all that a person can on the review page:

- It can't send a version again, which would replace the draft while someone reads it.
- It can't send a version with an error in it, nor one that a person turned down.
- It can't replace a draft whose text, title, excerpt or tags someone changed in Ghost since it was last sent.
- It can't choose the post in Ghost, nor publish. iasp-mcp has no tool for that, and the key for it is only in this app and iasp-mcp.

### Crediting them

With `PROVENANCE_MCP_URL` set, an agent that starts a piece or changes it substantially is added to its credit, in the version it saves. [provenance-mcp](https://github.com/jmajerus/provenance-mcp) says which AI system it is, from what the caller saw of its client (`client`).

- **Substantial** means that 200 characters or more are in words that are new or gone. Moving text, correcting a word or changing a setting earns no credit.
- **An agent that can't be recognised** is credited as `generative assistance`, unless the credit names an AI already. Behind a Cloudflare MCP portal that is every agent, because the portal hides them. A person can then say which it was, on the credit page. It doesn't wait like one that provenance-mcp couldn't be asked about: asking again wouldn't help, and the piece could never be sent.
- **When provenance-mcp can't be reached**, the version is saved and the agent's credit waits. The next save that earns credit brings it along, or a person has it recorded on the review page. Until then the piece can't be sent for review.
- Only what describes the client is kept while it waits, and nothing about the user.

## Settings

[`.env.example`](.env.example) lists them. The server won't start until they are complete, and says everything that is missing.

`/health` gives the instance's name, its release, its database schema and how many pieces are published. It answers without a sign-in to anyone who can reach the port. [authoring-ops-mcp](https://github.com/jmajerus/authoring-ops-mcp) reads it for its page of publishing instances.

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
| `npm run typora:install` | Sets this computer up for [writing in Typora](docs/typora.md) |
| `npm run conformance:fetch` | Refreshes the save rule cases from iasp-mcp's `main` branch |

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md)
