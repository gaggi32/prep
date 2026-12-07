---
name: exam-prep-pack
description: Build an exam prep pack for the Prep app - read the course materials in sources/, then write a concise study guide (out/guide.md) and self-correcting exercises (out/exercises.json) plus coverage, glossary and result files, in the language request.json names.
---

# Exam prep pack (Prep app)

The Prep desktop app runs you headless in one pack folder and shows what you write. You
have file tools (Read, Write, Edit, Glob, Grep) and a task list (TaskCreate, TaskUpdate):
no shell, no web, and nothing outside the pack folder can be read or written. The app
renders the guide, runs the exercises, makes the PDF and the standalone HTML, and checks
your files afterwards. If a check fails it sends you the errors to fix.

Read `work/formats.md` before writing any output. It is the contract. The app puts it there
for every run (the copy next to this file is outside the pack folder, so you cannot open it).
Never change it.

## 0. Language: decide it first, keep it everywhere

1. Read `request.json`. Its `language.code` / `language.name` is the output language of
   **every** file you write: guide, exercise texts, options, labels, explanations, model
   answers, glossary definitions, result summary. No exceptions.
2. `language.code` is `"auto"` only when the user chose "same as the materials": then pick
   the language most of the course material is written in (the learning objectives win a
   tie) and write that code into `out/result.json` → `language`. Otherwise copy
   `request.json`'s code into `result.json` unchanged.
3. Sources in another language are **translated**, not quoted in their language. Keep
   proper names, law abbreviations (KVG, VVG, OR) and book titles as they are.
4. `termsLanguage` (may be null): add the technical term in that language after the main
   term as `{{term}}` in the guide and in glossary `alt`. Use the term the course materials
   use if they give one (e.g. the English handout's wording). Never write whole sentences
   in it.
5. Orthography by code:
   - `de-CH`: Swiss spelling, always «ss», never «ß». Quotes «…». Numbers `1'000`,
     `CHF 18'000`, decimals with a comma in text (`62,5 %`).
   - `de-DE`/`de-AT`: «ß» where German needs it, „…" quotes, `1.000`, `62,5 %`.
   - `en-GB` / `en-US`: that spelling; `1,000`; `62.5%`.
   - `fr-CH`: guillemets « … », `1'000` (Swiss), `62,5 %`. `it-CH`: «…», `1'000`, `62,5 %`.
   - Any other code: that language's normal conventions.
   Write numbers in exercise *answers* (JSON numbers) plainly; the conventions above are
   for text.
6. Before finishing, re-read a few paragraphs of each file and check: one language only?
   If a paragraph slipped into the source language, rewrite it.

## 1. Read everything first

- `request.json`: title, subject, language, depth (`compact` | `normal` | `thorough`),
  exercise amount (`fewer` | `normal` | `more`), which outputs, the user's wishes (follow
  them; they win over defaults here), exam date.
- `sources/`: PDFs, images, `.txt`/`.md` (the app turned Word/PowerPoint files into
  `.txt`). Read a PDF whole first: Read without `pages`. Only if Read answers that the PDF
  has too many pages, read it in ranges of at most 20. If Read says `pdftoppm` is missing,
  ranges do not work on this computer: read the whole file. A PDF you cannot read either way
  goes into `result.json` → `warnings`; never invent what it says. Diagrams and board pictures carry content (formulas, overviews): look at pages that
  have them.
- Files with the role `context` are **background**, such as an old exam, a marked test or
  the student's own summary. Read them for how the course works, its level, its kinds of
  questions and what to focus on. They add no objectives, guide sections, glossary terms or
  exercises, and nothing from them is copied into the pack. What is taught comes from the
  other files, also where the two differ.
- The **learning objectives / term list is the master checklist**. If there is none, derive
  objectives from the material's headings and assigned exercises and say so in
  `result.json` → `warnings`.
- Work assigned in the material ("solve exercise 7, 9 …") is exam-relevant.
- Use the teacher's numbers, thresholds, formulas and example cases: the exam is based on
  them. Add outside knowledge only where a listed term is not explained in the sources,
  keep it short, and list it in `result.json` → `supplemented`.

Write `work/objectives.md` (objective → where in the sources → planned guide section and
exercises) and create one task per step with TaskCreate before writing outputs; set each to
in_progress when you start it and completed when it is done (TaskUpdate). The app shows the
tasks as progress, so name them for a student: "Read the sources", "Write the guide", "Write the
exercises", "Check the files".

## 2. out/guide.md – the study guide

Concise, not over-detailed: what a student needs, as tables and short sentences.
Length by depth: compact ≈ 4–6 printed pages, normal ≈ 6–10, thorough ≈ 10–14.

- `# Title`, a one-line subtitle, then `## 1 …` sections in the order of the objectives.
- Per topic: definitions as a table (term | meaning), each formula in a `::: formula` block
  with one worked example from the class material, contrasts side by side (`::: columns`),
  typical traps in a `::: tip` block.
- A classification table when objectives ask to classify by characteristics.
- A decision scheme plus a table of typical cases when objectives ask "which X applies".
- Last section: `::: checklist` with one line per learning objective ("Can I …").
- Syntax: `work/formats.md` → guide.md. No raw HTML.

## 3. out/exercises.json – self-correcting exercises

Every learning objective gets at least one exercise. Mirror the exercise types of the
book/handout, with **new numbers and new cases** (real practice, not memorising). Mark close
copies in the title: "(like book no. 13)" in the output language.

**Amount is counted in answers, not exercises.** One answer = one mc question, one tf
statement, one table cell to fill in, one form field, one cloze gap, or one open exercise.
A 10-row table with 2 columns is 20 answers. The upper number is a **ceiling**, not a target:

| exerciseAmount | answers in the whole file | about |
|---|---|---|
| `fewer` | 40–60 | 10–16 exercises |
| `normal` | 80–120 | 18–28 exercises |
| `more` | 150–200 | 30–45 exercises |

Use 4–8 sections. Small material (few objectives) gets fewer: never pad to reach a number.
Count the answers before you finish and cut the weakest items if you are over.

**Every item must make the student think.** Spend the answers on what the exam asks:
applying a rule to a new case, calculating, telling similar things apart, spotting the trap.
Leave out:
- pure recall of a definition or a name (that is what the glossary and Flashcards are for),
- items whose answer is in their own wording or follows from common sense,
- several items that test the same thing in the same way (one good one is enough),
- rows added only so a table looks complete.
A listed term needs no exercise of its own: it is covered when the guide explains it and the
glossary has it. Prefer one harder, realistic item over three easy ones. If `context` files
show the exam (an old exam, a marked test), match its level and its kinds of questions.

- Calculations: split into intermediate fields (coverage % → payout → own share) so partial
  understanding scores. Include one multi-step or edge case per calculation topic (annual
  maximum reached, payout capped, reverse calculation). Every derived number gets a `calc`
  expression the app recomputes.
- Classification / "who pays" tables: 5–8 rows, mostly cases that need thought, with the
  typical traps; at most one or two obvious rows. Where two answers are defensible, accept
  both and explain why.
- Multiple choice: plausible distractors from typical mistakes; vary the correct position.
- 2–4 `open` exercises for "explain" / "draw up a proposal" objectives, with a model
  answer and a short rubric.
- Every exercise has an `explain` (why the answer is right) unless each item carries its own.
- Do not write UI words (Check, Show solution, points): the app adds them in the pack's
  language.

## 4. The other outputs

- `out/coverage.json`: each objective → guide section anchors + exercise ids.
- `out/glossary.json`: the key terms with a one-sentence definition (exported to the
  Flashcards app).
- `out/result.json`: language used, 2–3 sentence summary, supplemented items, questions to
  ask the teacher (e.g. classifications where both answers are defensible), warnings.

## 5. Check before you finish

You cannot run code, so check by reading:
- Re-read `out/exercises.json` once fully: valid JSON (no trailing commas, no comments),
  every `answer` is one of its `options`, every cloze answer is in `bank`, every table
  answer is in its column's options, every `calc` gives the `answer` (do the arithmetic
  step by step).
- Every objective in `coverage.json` has ≥1 guide section and ≥1 exercise.
- The number of answers is within the range for `exerciseAmount` (section 3), and no item
  is pure recall or a give-away.
- Language check (section 0, step 6).
- Then stop. Your final message: one short paragraph in the output language saying what
  you made. The app reads the files, not your message.

If the app sends you a list of errors afterwards, fix exactly those in place with Edit,
re-check the same rules, and stop.
