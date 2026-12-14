# Checking the app without a model

Start the app, choose **Open the sample project** (in the New project
window, or on the empty screen). It makes a private copy of this sample vault
inside the app's `data` folder and switches the model picker to **Sample (no model)**. Nothing in here needs KoboldCpp or an API key.

## What you should see straight away

- The editor shows `Drafts/Chapter 1.md`.
- Lore tab, marked "in context":
  - **Rules of the Deep** (Always, set by `lore: always` in the note)
  - **Mara Venn** (matched "Mara")
  - **Oskar Dreyl** (matched "Oskar")
  - **Heron** (matched "the tug")
  - **Kessa Deep** (matched its file name)
- Not in context: **Ilse Rahn**, **Tallow Observatory** (never mentioned),
  **History of the Ice Wars** (Off).
- The bar under the editor shows five parts: instructions, memory, lore, story, reply.
- Memory tab: both boxes already hold a line each.

## Things to try

1. **Continue.** The sample writer streams a bracketed report of what the
   request carried (which lore notes, how much story), then placeholder text.
   Check the note names in the report match the Lore tab.
2. **Stop** part-way through (or press Esc), then **Undo**, then **Retry**.
3. **Keyword trigger.** Type `Ilse` anywhere in the last few lines. Within a
   second her note should light up on the Lore tab and the lore count go up.
   Delete the word and it drops out again.
4. **Direction trigger.** Type `They talk about Tallow Observatory` in the
   direction box. The Tallow note should come into context without the story
   mentioning it.
5. **Lore budget.** Set *History of the Ice Wars* to Always. It is bigger than
   the budget, so it is flagged "doesn't fit" and a warning appears under the
   bar. Set it back to Off.
6. **Save to vault.** Type a sentence, wait for "Saved", then open
   `data/sample-vault/Drafts/Chapter 1.md` in Notepad or Obsidian: your
   sentence is there. Change the file there and save: the editor picks it up
   within a few seconds.
7. **Memory and author's note.** On the Memory tab, change either box. Press
   Continue: the report quotes the author's note and gives the memory size.
   Put `Ilse` in the author's note and her lore note comes into context.
   **Show what gets sent** (Project tab) shows the exact request: memory sits
   above the lore, the author's note sits after the story.
8. **Context trimming.** On the Model tab set Context length to 2000, then
   paste a very long text into the editor. The Story figure stops growing and
   "(earlier text left out)" appears, while memory, lore and instructions stay.
9. **Global instructions.** On the App tab, type a line into Global
   instructions. Press Continue: the report now gives their size. **Show what
   gets sent** shows them at the very top, before the Style Guide note, in
   this project and any other.
10. **Editor.** Switch to Editor (top left) and send any message. The sample
    editor proposes three changes: adding a line to one note, rewriting
    another, and creating a new one. For each, a window shows the before and
    after. Approve one, use "Edit before approving" on another, turn one down.
    Check the notes in `data/sample-vault` afterwards: only what you approved
    changed. Press Clear, or close and reopen the app: the conversation is gone.
    What stays is `Drafts/Editor brief.md`, the editor's notes to itself. Send
    a second message in a fresh conversation: the reply says it read its brief
    first, and the brief now lists both visits. The Brief button shows it.
11. **Color scheme.** The picker in the top bar has System, Light, Dark,
   Claude and Claude dark.

Removing the sample project (Project tab) and opening it again gives you a
fresh copy.
