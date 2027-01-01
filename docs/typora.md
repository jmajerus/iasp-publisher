# Writing in Typora

On a piece's **Edit** page, or on **New piece**, press **Edit in Typora**. The text opens in [Typora](https://typora.io) on your computer. Each time you save there (Ctrl+S), it goes to the app, and the page shows its checks and preview. Keep the page next to Typora.

**A save in Typora isn't a version.** Press **Save version** on the page when you want one. You can then go on writing in the same file.

## Setting a computer up

Once on each computer where you write, in a copy of this repository:

```bash
npm run typora:install
```

It needs Linux with a desktop, and Node. It installs a small program, [`iasp-edit.mjs`](../tools/iasp-edit.mjs), and has the desktop open `iasp-edit:` links with it. Run it again after an update to this program, or if Node moves.

| Option | What it sets |
|---|---|
| `--editor code` | Another program to open the files with. Any editor that saves Markdown files works |
| `--folder ~/Essays` | Where the files are kept. Otherwise it is `Publishing`, in your documents |

Options go after `--`: `npm run typora:install -- --editor code`.

Chrome asks each time whether to open Typora.

## What to expect

- **The app has only what you saved in Typora.** Typora can save by itself: **Preferences**, **Auto Save**.
- **If you close the page or Typora, nothing is lost.** The first page of the app lists texts that aren't saved as a version yet. Open one, and press **Open in Typora again** to go on.
- **If the app can't be reached**, you get a notice, and the text is sent when it answers again. After a restart of your computer, press **Open in Typora again**.
- **If someone else saved a version meanwhile**, **Save version** stores nothing, and shows what yours would change in theirs, as the form always does.
- **Edit here instead** ends the link and puts the text in the form. What you write in the file after that isn't sent.
- **Write a text on one computer at a time.** If it is changed on another, the first one is unlinked, and a notice says so.
- **The program never writes over a file.** When the app's text is another than the one in the file, it goes in a new file, such as `why-tides-turn 2.md`. Files of texts that you have saved as versions can be deleted.
- **A picture that you paste into Typora** stays on your computer. Use its web address instead.

## How it works

1. The page sends the form's text to the app, which keeps it as the piece's **working text** and answers with a random id.
2. The page opens `iasp-edit:http://iasp-essay.localdomain:8000/api/working/<id>`. The program reads the text there, writes the file, opens the editor, and watches the file.
3. It sends each change with the revision it replaces. The app refuses one that would replace something the program hasn't seen.

Whoever has the id can read and replace that text, and do nothing else. Only a signed-in person gets one, or saves a version. The program opens texts from the two apps only, whatever page has the link.
