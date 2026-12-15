# Writing App

A small desktop app for co-writing prose with a language model. One editable
document, lore pulled from an Obsidian vault, memory and author's note, and a
visible context budget. Local models run through KoboldCpp; OpenRouter, OpenAI
and Anthropic can be used with a key.

## Install

1. Get the files: on the GitHub page choose **Code > Download ZIP** and unzip
   it anywhere. No GitHub account is needed.
2. Double-click **`Writing App.bat`**. The first time on each computer it
   offers to download the app shell (Electron, about 160 MB, from Electron's
   official GitHub releases, checksum-verified) into a `runtime` folder. After
   that it just opens.

Nothing else is installed: no Node.js, no browser extension, no service.
On Linux use `./setup.sh` once, then `./writing-app.sh`.

Some Linux systems (Ubuntu 23.10 and later among them) refuse the window's
sandbox to an app that was simply unpacked into a folder. The launcher notices,
says so, and opens the app without the sandbox; the App tab says so too. To
have the sandbox on, run `./setup.sh sandbox` once. It asks for your password
and runs two commands: `sudo chown root:root runtime/chrome-sandbox` and
`sudo chmod 4755 runtime/chrome-sandbox`.

If something does not start, run `Troubleshoot.bat`, which shows the app's
messages. `Setup.bat` can also be run on its own.

## What it keeps, and where

The app is a window of its own, not a browser tab, and is built to leave
nothing behind:

- The window keeps no cookies, storage, cache or history. Its session exists
  in memory only, and the scratch folder the shell needs is created in the
  temp folder and deleted when the app closes.
- The window can only talk to the app itself. Every outside address is
  blocked there.
- Spell checking is done by Windows, on the computer.
- The app goes to the internet only when you ask it to: to a hosted model
  service you chose and gave a key for, and to GitHub when you press the
  update buttons.

What is kept is in plain folders you can see:

- Your writing: in your vault, in the note you opened.
- `data/`: settings, API keys (plain text), the project list, lore choices,
  memory and author's notes, backups, a log. This folder is per computer and
  is never uploaded (`.gitignore` excludes it).
- `runtime/`: the app shell. Also per computer, also never uploaded.

## First-time setup

1. **Project.** Give it a name and paste the path of an Obsidian vault (or a
   folder inside one).
2. **Document.** Pick the note you want to write in, or create one. The editor
   saves straight into that file, so it stays in step with Obsidian.
3. **Model tab, Setup.** Paste the path to `koboldcpp.exe` and your models
   folder. Pick a model, set the context length, press Load model. The app
   starts KoboldCpp for you; switching model or context length restarts it.
   **Unload** stops everything that load started, then checks: it tells you
   that nothing is answering at the address any more and, where `nvidia-smi`
   is installed, how much graphics memory is in use now. Closing or updating
   the app does the same stop. If a server the app did not start is answering
   at that address, the button reads **Stop it** and stops that one too, after
   asking.

Then type, or write a direction, and press Continue (Ctrl+Enter). Esc stops.

The direction box takes as much as you give it. **Enter** sends and
**Shift+Enter** makes a new line, so you can paste or type whole paragraphs,
for instance rough draft text to be rewritten. It grows as you type, goes to
the model whole, and shows in the context meter.

How long a reply is: **Reply limit** (Model tab) is a ceiling, never a target.
With a direction, the model is told to write what the direction asks for and
stop, whether that is a paragraph or several pages. With no direction, or one
that leaves the length open, it aims for **Usual passage** (words). So the
limit can sit high enough for your longest rewrite without every reply running
that long. The limit is also set aside in the context, so a very high one
leaves less room for the story; the meter shows it. The box warns when a
direction is longer than the limit allows.

While a passage is being written the page stays where the passage began, so
you read from its first line. A small marker in the margin shows that line.
**Undo** removes the passage and puts its direction back in the box, ready to
change and send again; clicking the marker does the same without removing
anything. The marker and the remembered direction last for the session and are
never written into your note.

To try everything without a model, choose **Open the sample project** and
follow `samples/CHECKLIST.md`.

## Lore

Every `.md` note in the project's vault is a lore entry with three settings:

- **Always**: sent with every request.
- **Keyword**: sent only when the note's file name, or one of its `aliases`,
  appears in the recent story, your direction or the author's note. Whole
  words only, so add an alias for each form you use (`elf`, `elves`, `elven`).
- **Off**: never sent.

Optional front matter in a note:

    ---
    aliases: [Mara, "Captain Venn"]
    keys: [salvage tug]        # extra trigger words that are not aliases
    lore: always               # this note's starting setting
    ---

The Project tab sets how much of the context lore may use and how far back
keywords are looked for. The bar under the editor shows what is being spent on
instructions, memory, lore, story and the reply. When the story is too long to
fit, the oldest text is left out; instructions, memory and lore are kept.

**Writing instructions** (Project tab) can be any note: a style guide, point
of view rules, things to avoid.

## Global instructions

App tab, at the top. Whatever is written there is sent first with every
request, in every project, ahead of the project's own writing instructions.
It is for how the model should write in general (style rules, habits to
avoid) and is never part of the story text. It is kept in `data/` on each
computer, so set it once per computer.

The box takes a long ruleset (up to about 60,000 characters); the Instructions
figure under the editor shows what it costs in tokens.

Two things are handled for you whatever the rules say:

- Every request ends by asking the model to stop on a complete sentence with
  the scene still in progress, not to wrap it up or skip ahead.
- If the reply length still runs out mid-sentence, the dangling fragment is
  dropped ("End each passage on a complete sentence", Model tab; on by
  default).

Order of what the model receives: global instructions, the project's writing
instructions (or the built-in ones), memory, lore, the story, then the
author's note and direction.

## Memory and author's note

Both are on the Memory tab and are saved per project.

- **Memory** is sent with every request, above the lore. Use it for facts
  that must not drift.
- **Author's note** is placed next to the newest text (after the story in
  instruction mode, just above the last paragraph in plain-continuation mode).
  It stays until you clear it. Names in it trigger keyword lore.
- The **direction** box under the editor is the same idea for one passage
  only; it clears after a successful Continue.

## Editor

The switch at the top left changes between **Write** and **Editor**.

Editor is a conversation with a model acting as your editor and continuity
keeper. It is sent the open document, your lore notes as they are written
(front matter and links included), the project's memory and author's note, and
your global instructions. Ask it about the story, or tell it what has changed
and have it bring the lore up to date.

- **It can only propose.** When it wants a lore note changed, added to or
  created, each proposal opens for you with a before-and-after comparison.
  Approve it, turn it down, edit the text first, or decide later. Nothing is
  written to the vault until you approve, and the note as it was is copied to
  `data/backups` first. It cannot change the open document or the writing
  instructions note.
- **The conversation is not saved.** It lives in memory only and is gone when
  you press Clear, switch project, or close the app.
- **Its brief is what carries over.** The editor keeps short notes for itself
  in `Editor brief.md`, in the same folder as the open document: where the
  story stands, arcs in motion, what will need a lore update next time. It is
  shown its brief before anything else on every run, and rewrites it when a
  reply leaves something worth carrying forward. This is the one file it
  writes without asking. It is an ordinary note, so you can read or edit it in
  Obsidian (the Brief button shows it too) and your version is what it reads
  next. It is never used as lore and never sent to the writing model. Whatever
  the editor chooses to note from a conversation ends up there.
- **Its own model.** With KoboldCpp, the Model tab shows the editor's settings
  while you are in Editor: its model (a reasoning model, say), context length
  and reply length. Writing and the editor each remember their own. Only one
  model is loaded at a time, so switching mode offers to unload one and load
  the other. Leave the editor's model unset to use whatever is loaded.
- Notes switched Off are only named to the editor, not shown, unless you
  mention one. If the vault is larger than the context, the notes that do not
  fit are listed by name and you can ask for them.

Reasoning models spend reply length on thinking before they answer. If an
answer comes back empty or cut off, raise the editor's reply length.

## Updating

App tab > **Check for updates**, then **Back up, update and restart**. The
app downloads the newest build from the GitHub repository named in "Update
from" (or in `package.json` under `repository`), checks that it is a complete
Writing App build that will start, replaces its own files, and reopens.

- `data/`, `runtime/` and your vaults are never touched by an update.
- A copy made with `git clone` updates through git: the button backs up your
  writing, checks the incoming build the same way, then does a fast-forward
  `git pull` and restarts, so git stays in step with what is on disk. Changes
  or commits of your own are never overwritten; if any are in the way it stops
  and says which. `git pull` by hand works just as well.
- If a build ever fails to open: download the ZIP of an earlier version from
  GitHub and unzip it over the app folder. Your `data` folder stays as it is.

## Backups of your writing

Before every update the app copies, into `data/backups/writing/<date>/`:

- every `.md` note from every project's vault (documents and lore),
- each project's memory and author's note,
- the lore settings (`projects.json`).

The app itself and API keys are not copied. The five most recent backups are
kept. **Back up now** on the App tab makes one at any time. To restore a
note, copy it from the backup back into the vault.

Separately, `data/backups/<project>/` holds a copy of a document as it was
before the app first saved over it in a session (last 20 per document).

## Hosted models

Choose OpenRouter, OpenAI or Anthropic in the picker at the top of the panel,
paste a key, pick a model. Keys are stored in `data/config.json` on that
computer in plain text and are sent only to that service.

## Publishing a new build (for the owner)

Raise `version` in `package.json` with every build; it is the number people
see on the App tab and the one "Check for updates" compares.

Everything in this folder is the repository: upload all of it to the default
branch (drag the contents onto GitHub's "Upload files" page, or commit and
push). Every installed copy sees it on its next "Check for updates". If a build needs a newer app shell, change
the version in `Setup.bat`, `setup.sh` and `package.json` (`appShell`); the App
tab then tells people to run Setup again.

## Tests

    set ELECTRON_RUN_AS_NODE=1
    runtime\electron.exe test\run.js

(or `node test/run.js` where Node.js is installed). The tests run the app
against stand-ins for KoboldCpp, the hosted services and GitHub. They cover
lore selection, context trimming, memory, saving, model loading and
switching, crashes, updating and backups. They use temporary folders and do
not touch `data/`.
