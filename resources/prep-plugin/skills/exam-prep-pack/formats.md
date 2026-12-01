# Prep pack formats (v1)

The app validates every file against these rules (zod schemas in `src/lib/pack/schema.ts`).
Anything that does not match is sent back to you as an error. All files are UTF-8.

## The pack folder

```
request.json          the job (written by the app, read-only for you)
sources/              course materials (read-only for you)
work/                 your scratch space (objectives.md, notes)
work/formats.md       this file (put there by the app, read-only for you)
out/guide.md          the study guide
out/exercises.json    the exercises
out/coverage.json     objectives → guide sections + exercises
out/glossary.json     key terms
out/result.json       language and notes for the student
```
Write only inside `work/` and `out/`.

## request.json (read it, never change it)

```json
{
  "format": "prep-request", "version": 1,
  "title": "Velo", "subject": "Technik",
  "language": { "code": "de-CH", "name": "Deutsch (Schweiz)" },
  "termsLanguage": { "code": "en", "name": "English" },
  "depth": "normal", "exerciseAmount": "normal",
  "outputs": { "guide": true, "exercises": true },
  "wishes": "nicht überdetailliert",
  "examDate": "2026-12-04",
  "sources": [ { "file": "sources/Lernziele.pdf", "role": "objectives" } ]
}
```
`termsLanguage` and `examDate` may be null. `role` is a hint the user gave:
`objectives` | `solutions` | `handout` | `notes` | `other` | `context` (background only,
see SKILL.md, section 1; `version` is then 2). When `outputs.guide` or
`outputs.exercises` is false, skip that output (and its coverage references).
`language.code` may be `"auto"` (see SKILL.md, section 0).

## out/guide.md

Markdown (CommonMark + GFM tables). A single line break is kept as a line break. Raw HTML is ignored by the app, so do not write any.

- Exactly one `# Title` at the top, then a one-line subtitle paragraph.
- Sections `## 1 Name`, `## 2 Name`, … and `###` sub-sections. Section anchors are the
  heading text in lower case, spaces → `-`, without punctuation:
  `## 1 Aufbau des Velos` → `#1-aufbau-des-velos`. Use these anchors in
  coverage.json.
- GFM tables for definitions and classifications. Keep cells short.
- Blocks (fenced with three colons, nothing else on the fence lines):

```
::: formula Entfaltung
**Entfaltung** = Zähne am Kettenblatt / Zähne am Ritzel × Radumfang
Beispiel: 44 / 22 × 2 m = **4 m**
:::

::: tip
Zuerst die **Übersetzung** berechnen, dann die Entfaltung.
:::

::: box Trittfrequenz {{cadence}}
So oft dreht sich die Kurbel in einer Minute …
:::

::: columns
**Schmale Reifen**: …
+++
**Breite Reifen**: …
:::

::: checklist
- für eine Person ein passendes Velo vorschlagen
- die Entfaltung und das Tempo berechnen
:::
```
  - `formula` and `box` take an optional title after the name. `tip` has no title (the app
    writes "Exam tip" in the pack language).
  - `columns`: two or three columns separated by a line `+++`.
  - `checklist`: a plain list; the app draws tick boxes.
  - Blocks do not nest.
- `{{term}}`: the same term in `termsLanguage`, shown small and grey. Only right after the
  main term. Never when `termsLanguage` is null.
- Bold for key words; no colours, no emoji, no images.

## out/exercises.json

```json
{
  "format": "prep-exercises",
  "version": 1,
  "language": "de-CH",
  "title": "Übungen Velo",
  "sections": [
    {
      "id": "A",
      "title": "Aufbau",
      "exercises": [ ...exercise objects... ]
    }
  ]
}
```

Every exercise object has these common fields, then the fields of its `kind`:

| field | type | |
|---|---|---|
| `id` | string | unique in the file, section letter + number: `"A1"`, `"D4"` |
| `kind` | `"mc"` \| `"tf"` \| `"table"` \| `"form"` \| `"cloze"` \| `"open"` | |
| `title` | string | short, without the id |
| `objectives` | string[] | objective ids from coverage.json (`"LZ3"`); may be empty |
| `lead` | string? | the case / situation, inline Markdown, `\n` for line breaks |
| `hint` | string? | a formula or reminder shown above the fields |
| `explain` | string? | why the solution is right, inline Markdown; shown with the solution |

Inline Markdown = `**bold**`, `*italic*`, `\n` line breaks, `- ` list lines. Nothing else.

### kind "mc" – multiple choice (1 point per question)
```json
{ "id": "A1", "kind": "mc", "title": "Die Teile eines Velos", "objectives": ["LZ1"],
  "questions": [
    { "q": "Was verbindet Lenker, Sattel und Räder?",
      "options": ["Die Kurbel", "Der Rahmen", "Die Nabe"],
      "answer": 1,
      "explain": "Der Rahmen hält alles zusammen." }
  ] }
```
`options`: 2–6 distinct strings. `answer`: 0-based index. `explain` optional per question.

### kind "tf" – true / false (1 point per statement)
```json
{ "id": "A3", "kind": "tf", "title": "Richtig oder falsch?",
  "items": [
    { "statement": "Das Ritzel sitzt am Lenker.", "answer": false,
      "fix": "Falsch – es sitzt am Hinterrad." },
    { "statement": "Die Kurbel wird mit den Pedalen gedreht.", "answer": true }
  ] }
```
`fix` is required when `answer` is false.

### kind "table" – a dropdown per cell (1 point per cell)
```json
{ "id": "B1", "kind": "table", "title": "Zu welcher Baugruppe gehört es?",
  "rowHead": "Teil",
  "columns": [ { "head": "Baugruppe", "options": ["Antrieb", "Bremsanlage", "Laufrad"] } ],
  "rows": [
    { "label": "Kette", "answers": ["Antrieb"] },
    { "label": "Bremsbelag", "answers": [["Bremsanlage"]] }
  ] }
```
`answers` has one entry per column. An entry is a string or an array of accepted strings;
each must be one of that column's `options` exactly (same spelling, same case).
1–4 columns, 2–8 options per column, 2–15 rows.

### kind "form" – fields of mixed types (1 point per field)
```json
{ "id": "D1", "kind": "form", "title": "Ein leichter Gang",
  "lead": "Kettenblatt **25 Zähne**, Ritzel **40 Zähne**, Radumfang **2 m**.",
  "hint": "Übersetzung = Kettenblatt / Ritzel",
  "fields": [
    { "type": "number", "label": "Übersetzung in Prozent", "answer": 62.5, "unit": "%", "tolerance": 0.1, "calc": "25*100/40" },
    { "type": "number", "label": "Entfaltung", "answer": 1.25, "unit": "m", "tolerance": 0.01, "calc": "25/40*2" },
    { "type": "choice", "label": "Dieser Gang ist", "options": ["leicht", "schwer"], "answer": "leicht" },
    { "type": "text", "label": "Umdrehungen der Kurbel pro Minute", "accept": ["Trittfrequenz"], "show": "Trittfrequenz" },
    { "type": "keywords", "label": "Zwei Situationen für diesen Gang", "keywords": ["bergauf", "steigung", "gegenwind", "anfahren"], "min": 2, "show": "Steigung, Gegenwind" }
  ] }
```
- `number`: `answer` is a JSON number (no quotes, no apostrophes). `tolerance` default 0.5
  (use 0.1 or less for percentages and decimals). `unit` is shown after the box, and may be typed after the number.
  `calc`: required whenever the answer is computed from numbers given in the exercise. An
  arithmetic expression with numbers, `+ - * / ( )`, `min(a,b)`, `max(a,b)`, `round(x)`,
  `round(x,d)`. The app evaluates it and must get `answer` within `tolerance`.
- `choice`: `answer` (string or array of accepted strings) must be among `options`.
- `text`: `accept` lists every spelling you accept (the app ignores case, spaces, hyphens
  and umlaut spelling: "Ketten-Schaltung" = "ketten schaltung" = "Kettenschaltung").
  Keep answers short (1–4 words). `show` is the answer displayed with the solution; it is
  accepted too.
- `keywords`: correct when at least `min` keywords appear in the answer (same
  normalisation). Write keywords in lower case and include stems and synonyms.
- 1–10 fields.

### kind "cloze" – fill the gaps from a word bank (1 point per gap)
```json
{ "id": "A4", "kind": "cloze", "title": "Lückentext",
  "bank": ["Pedale", "Kettenblatt", "Ritzel", "Lenker", "Sattel"],
  "text": "Die Füsse drücken auf die [[Pedale]]. Mit der Kurbel dreht sich das [[Kettenblatt]]. Die Kette dreht das [[Ritzel]]." }
```
Each `[[answer]]` is a gap and must be in `bank`. Add 2–4 distractors to the bank.
3–12 gaps.

### kind "open" – free answer, self-assessed (2 points)
```json
{ "id": "H2", "kind": "open", "title": "Ein Vorschlag für Mia",
  "question": "Mia fährt jeden Tag durch die Stadt … Schlage ihr ein Velo vor.",
  "model": "**Vorschlag:** … \n**Grund:** … \n**Nicht nötig:** …",
  "rubric": ["Passendes Velo genannt", "Mit dem Weg begründet", "Gepäck beachtet"] }
```
The student compares with `model` and grades themselves 0, 1 or 2. `rubric` (optional,
2–5 lines) says what a full answer contains.

## out/coverage.json
```json
{
  "format": "prep-coverage", "version": 1,
  "objectives": [
    { "id": "LZ1", "text": "für eine Person ein passendes Velo vorschlagen",
      "guide": ["#5-das-passende-velo"], "exercises": ["E2", "E3"] }
  ],
  "terms": [ { "term": "Kettenblatt", "guide": "#1-aufbau-des-velos", "exercises": ["A1", "A4"] } ]
}
```
Objective ids `LZ1`, `LZ2`, … in the order of the objectives list (`LZ` whatever the
language). `text` in the output language. Every exercise id and anchor must exist.

## out/glossary.json
```json
{ "format": "prep-glossary", "version": 1,
  "terms": [ { "term": "Trittfrequenz", "alt": "cadence", "definition": "Wie oft sich die Kurbel in einer Minute dreht." } ] }
```
10–60 terms. `alt` only when `termsLanguage` is set. Definition: one sentence, ≤ 200 chars.

## out/result.json
```json
{ "format": "prep-result", "version": 1,
  "language": "de-CH",
  "summary": "Lerndoku mit 6 Kapiteln und 15 Übungen zu allen 6 Lernzielen.",
  "supplemented": ["Nabenschaltung: in den Unterlagen kaum erklärt, mit allgemeinem Wissen ergänzt."],
  "teacherQuestions": ["Gehört die Nabe zum Antrieb oder zum Laufrad? Beides ist begründbar."],
  "warnings": [] }
```
`language` = the code you wrote in (request's code, or the detected one for `auto`).
All texts in that language.
