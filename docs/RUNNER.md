# The Claude runner

How Prep makes a pack: it runs the **Claude Code CLI** that is installed and signed in on
this computer (`claude`, with the user's own sign-in) headless in the pack folder,
with Prep's own skill loaded as a plugin, then checks what came back.

Verified against Claude Code **2.1.332** by running it on the owner's Windows install (M0,
2026-11-28, and M3, 2026-11-29; results in §8). Re-check §8 when the minimum version
changes. The code: `claude.rs` (the process), `progress.rs` (the stream and how a run
ended), `runs.rs` (the queue), `runner.rs` (does the queue), `src/lib/runner/` (texts and
the check). Questions in a pack's chat are not runs: §10.

## 1. Finding `claude`

Rust (`src-tauri/src/claude.rs`), in this order, first hit wins:

1. `settings.claudePath` if set (chosen in Settings → Claude with a native file dialog;
   never typed by the UI and sent as a string).
2. Windows: `%USERPROFILE%\.local\bin\claude.exe` (native installer), then `claude.exe`
   on `PATH`, then `%APPDATA%\npm\claude.cmd` (npm global install).
   macOS: `~/.local/bin/claude`, `/opt/homebrew/bin/claude`, `/usr/local/bin/claude`,
   then `PATH`. (A GUI app on macOS does not get the shell's `PATH`; the fixed spots come
   first for that reason.)
3. Not found → Settings and the first-run screen say: install Claude Code
   (`https://claude.com/claude-code`, through `open_link`), then run `claude` once in a
   terminal and sign in with `/login`.

`claude --version` → parse `X.Y.Z (Claude Code)`. Minimum **2.1.332**,
the version every flag in §2 was run on (an older one that lacks a flag, e.g.
`--system-prompt-snapshot`, stops at once with "unknown option"). Older → "Update
Claude Code: run `claude update` in a terminal."

### Spawning on Windows
- `claude.exe`: spawn directly.
- `claude.cmd`: Rust's `Command` runs it through cmd.exe, quotes every argument for it
  and refuses what it can't pass safely (tested with spaces, `&` and `%PATH%`; the spike
  does the same by hand). cmd.exe mangles newlines and expands `%…%`, which is why **no
  argument ever contains user text or a newline**, the pack title included: the prompt
  goes in on **stdin**, the system text through a **file** (below).
- cmd.exe can't start in a network folder (`\\server\…`): it goes to the Windows folder
  instead. The `cwd` check in §3 ends such a run before Claude does anything.
- Always `CREATE_NO_WINDOW` so no console window flashes.
- Kill a run with its whole process tree: start the child suspended, put it in a Job
  Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, then resume it, so nothing it starts is
  outside (Windows; Prep crashing ends Claude too). On macOS it has its own process group
  and `killpg`; if Prep crashes there, Claude finishes by itself.

## 2. The command

```
<claude> -p
  --output-format stream-json --verbose
  --model <settings.model>                 # "opus" | "sonnet" | "fable" | a full model name
  --fallback-model sonnet                  # when the main model is busy; not when it is sonnet
  --effort <settings.effort>               # "medium" | "high" (default high)
  --session-id <uuid>                      # generate: a new UUID Prep chooses
  --resume <uuid>                          # repair / revise / continue: the pack's session (instead of --session-id)
  --name "Prep <pack id>"                  # never the title (user text, §1)
  --permission-mode acceptEdits
  --permission-prompts none                # nobody is there to answer: anything that would ask is denied
  --restricted                             # no Bash/PowerShell/WebFetch, file tools confined to cwd, user/project settings ignored
  --tools "Read,Write,Edit,Glob,Grep,Skill,TaskCreate,TaskUpdate"
  --strict-mcp-config                      # none of the user's MCP servers (Blender, Unity …) load
  --plugin-dir <resources>/prep-plugin     # Prep's skill: prep:exam-prep-pack
  --append-system-prompt-file <appdata>/runs/<runId>/system.txt
  --system-prompt-snapshot off             # or --resume replays the first run's system text (old language!)
stdin  = the prompt (UTF-8), then EOF
cwd    = the pack folder
```

**Before every run** (generate, repair, revise) Rust copies the skill's `formats.md` to
`<pack>/work/formats.md`. `--restricted` refuses to read it in the plugin folder; only
`SKILL.md` itself is loaded, by the Skill tool. Without the copy Claude stops and writes
nothing. Don't use `--add-dir` on the plugin folder instead: with `acceptEdits` it would let
a run (or a prompt hidden in a PDF) change the skill for every later pack.

Environment of the child: the user's environment. **Prep never chooses how Claude Code signs
in.** Anthropic's [conditions](https://code.claude.com/docs/en/legal-and-compliance) for
products that run Claude Code don't allow restricting any of its ways to sign in. But with
`-p` it uses `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL` without
asking, which can cost money. So if one is set, no run, chat or test starts until the user
has chosen (`useEnvSignIn`, on the first-run card and in Settings): use them, or leave all
three out. Any other sign-in, such as a Console account or a cloud provider, is left alone;
`init` is only refused for a key the user chose not to use. Never make a sign-in the default,
add one of Prep's own, or advertise subscription limits.
Also set `DISABLE_AUTOUPDATER=1` (no self-update in the middle of a run).

Do **not** use `--bare` (it reads only `ANTHROPIC_API_KEY`, never the subscription login)
or `--dangerously-skip-permissions`.

The texts come from `src/lib/runner/prompts.ts` (`generateTexts`, `repairTexts`,
`reviseTexts`, `continueTexts`). The UI sends Rust only `{ packId, kind, texts }` (a change to
a made pack also what was asked for and the languages: `change_pack`, history.rs), where
`texts` is `{ prompt, continuePrompt, appendSystemPrompt }`. Rust keeps them in
`<appdata>/runs/<runId>/` (`prompt.txt`, `continue.txt`, `system.txt`) until the run
starts, resolves the folder from the pack id, builds the arguments itself and refuses a
pack id or kind it does not know. The UI never sends a path or a flag.

**Sessions.** A run's session is kept (`runs.session_id`, the pack's `sessionId`) once
Claude has used a tool in it, so there is something to go on with. After the usage limit
the same run resumes its own session with `continuePrompt`; repair, revise and continue
resume the pack's. `--resume` finds a session by its id from any folder, so renaming or
moving a pack is fine (§8). When the session is gone (Claude Code deletes old ones), the
run starts a new one with the same text, so **no text may count on Claude remembering**.
A change that was stopped is kept in `work/.history/<time>/change.json`, and "Continue" says
it again until a run since then is `done`. Making again and undoing drop the pack's session.

While a run is going, its pack can't be deleted or changed, the packs folder can't move
and updates can't be installed (`refuse_while_running`).

## 3. Reading the stream

stdout is one JSON object per line. `progress.rs` reads it and sends the windows a small
snapshot, the Tauri event `run-progress` (`Current` in runner.rs: run, pack, title, start,
tasks, step, Claude's latest text, log, a count of written files), or `null` when no run
is going; `current_run` gives a window that opens later the same. The raw lines stay in
Rust: they repeat the files Claude reads (one line of M0's run was 4.2 MB).
`<appdata>/runs/<runId>/stream.jsonl` gets every line with long texts cut, so it holds no
copies of the materials (M0's run: 196 KB instead of 9.1 MB). Logs are kept for the last 30
runs (Settings → Claude → "Keep run logs"), stderr beside them in `stderr.txt`.

| event | what Prep does with it |
|---|---|
| `{"type":"system","subtype":"init", cwd, session_id, model, tools, mcp_servers, permissionMode, apiKeySource, skills, slash_commands, plugins, agents, claude_code_version, …}` (field names read from the 2.1.332 bundle) | Store `session_id` on the run. **Check `apiKeySource`**: anything but `"none"` while the API-key setting is off → kill the run, tell the user an API key was used (should not happen with the env cleaned). **Check `skills`/`plugins`** contain `prep:exam-prep-pack` / `prep`; missing → kill, "Prep's skill did not load" (a broken install). Both lists also hold Claude Code's built-in ones: look for ours, don't compare the whole list. `mcp_servers` must be empty, and `cwd` must be the pack's folder. Any of these wrong ends the run with a message. Not always the first line (`session_title_changed` came before it). |
| `{"type":"assistant","message":{"content":[…]}}` | For each `tool_use`: a progress line (table below). `text` blocks: the latest one is shown greyed as "Claude: …". |
| `tool_use` `TaskCreate` (`input.subject`) and `TaskUpdate` (`input.taskId`, `input.status`) | The run's checklist, the main progress display. TaskCreate's id comes in its tool result ("Task #1 created successfully: …"; match it by `tool_use_id`); TaskUpdate sets `in_progress` / `completed` on that id. A resumed session keeps its tasks and only updates them by id, so the list is kept in `runs.tasks` at every change and a resumed run starts with its session's; a new session starts empty. A list that is all done (before a repair) stays hidden until Claude takes a task up again. No tasks → the current step still shows. (`TodoWrite` does not exist in 2.1.332, even when `--tools` names it.) |
| `{"type":"rate_limit_event","rate_limit_info":{status, resetsAt, rateLimitType, unifiedWindows}}` | Keep the latest. `resetsAt` is Unix seconds; `unifiedWindows.five_hour.utilization` is 0–1. Seen with `status:"allowed"`; the bundle also has `allowed_warning` and `rejected` (§5). |
| `{"type":"system","subtype":"api_retry", attempt, max_retries}` | "Claude can't be reached, trying again (3 of 10)". |
| `{"type":"system","subtype":"permission_denied", tool_name, decision_reason}` | Log it (a refused path outside the pack ends up here). |
| `{"type":"user", … tool_result …}` | `is_error: true` → count it; show the last error in the log. |
| `{"type":"result", subtype, is_error, result, duration_ms, num_turns, total_cost_usd, usage, session_id}` | End of the run. `success` only means Claude stopped without an API error, **not** that a pack exists (seen: `success` with an empty `out/`); `checkPack` decides. Store the numbers; `is_error` or `subtype !== "success"` → failed. The message is in `result`, or in the list `errors` when Claude never started. `subtype` can be `"success"` with `is_error: true` (§8). |
| anything else | Keep in the log, ignore. New event types must never break a run. |

Progress lines from tool calls (in English, the app UI language):

| tool | line |
|---|---|
| `Skill` | Loading the Prep skill |
| `Read` `sources/x.pdf` (pages p) | Reading x.pdf (pages p) |
| `Read` `request.json` / `formats.md` | Reading the job |
| `Write`/`Edit` `out/guide.md` | Writing the study guide |
| `Write`/`Edit` `out/exercises.json` | Writing the exercises |
| `Write`/`Edit` `out/*.json` other | Writing coverage / glossary / result |
| `Write` `work/*` | Taking notes |
| `Read` `work/formats.md` | Reading the job |
| `Glob`/`Grep` | Looking through the materials |

Files appear live: `writes` in the snapshot goes up when a `Write`/`Edit` has worked, and
the pack's screen reads its files again. M4: the guide tab re-renders the same way
(debounced 1 s), so the user watches the guide grow.

## 4. After the run: check, repair, done

1. Claude stopped without an error → the run is `checking`. Nothing else starts until it
   is checked, so a repair comes before the next pack. A check that Prep's end cut off is
   done at the next start.
2. The main window (`src/lib/runner/check.ts`, also while hidden) gets `request.json` and
   the five `out/` files (missing → null) from `read_pack_outputs(packId)` and runs
   `checkPack()` (`src/lib/pack/validate.ts`) → `errors`, `warnings`.
3. It sends them to `finish_check(runId, { errors, warnings, repair })` with the texts of a
   repair run. Rust decides, stores them in pack.json (`checks`), and queues the `repair`
   run when there are errors and repair rounds left (Settings → Claude → "Repair rounds",
   default 2; `runs.round` counts them).
4. No errors → the pack is **ready**. Errors after the last round → **review**, "needs a
   look" (the problems are listed; "Try to fix" starts one more repair run, without rounds
   after it). If the check itself fails → `fail_check`, the run failed.
5. Ready or review → notification "Velo is ready" (if the window is not focused), the
   overlay's Runs tab shows it, the PDF and HTML exports are made in the background into
   `export/` (settings: "Export automatically", on).

The language is checked three ways (see `validate.ts`): `result.json.language` must equal
the request (unless `auto`), `exercises.json.language` too, and the stop-word detector
must not read the guide or the exercise texts as another language (de-CH also: no «ß»).
A language error is repaired like any other.

## 5. Failures the user can understand

| what happens | detect | show |
|---|---|---|
| Claude Code not installed | not found (§1) | first-run card with install steps |
| not signed in | an assistant event has `error:"authentication_failed"`, or the text says `/login`. (`init` does arrive, and the result is `"success"` with `is_error`.) The card and Settings know without a run, from `claude auth status` (§7) | "Claude Code is not signed in. Open a terminal, run `claude`, type `/login`." + Retry |
| usage limit reached | the last `rate_limit_event` has `status:"rejected"`: wait until its `resetsAt` (Unix seconds). Fallback: the text says "You've hit your … limit", e.g. `You've hit your 5-hour limit · resets 8pm (Europe/Zurich)`; then the time is the last event's `resetsAt` for that window (`unifiedWindows.five_hour` or `seven_day`). A spending limit, or no time → failed, not waiting. A time already over → 5 minutes. Only the text has been seen for real; the `rejected` event is from the bundle, so both checks stay | status **waiting**: "Your Claude limit resets at 17:00. Prep will continue then." The whole queue waits, and goes on at that time (looked at every 15 s, so also after sleep or a restart). |
| model unavailable | assistant `error:"model_not_found"`, or "issue with the selected model" | start again with `sonnet` once, say so in the run log |
| no internet | `api_retry` events (10 tries, about 3 minutes), then "API Error: …" about the connection | failed, "Claude can't be reached. Check your internet connection, then try again." + Continue |
| session gone | `errors` says "No conversation found with session ID" (no `init`) | start again once with a new session, say so in the run log |
| too long | no output for `settings.stallMinutes` (10) or total > `settings.timeoutMinutes` (40), for each start of Claude. Time the computer slept doesn't count | kill tree → failed, "Took too long" + Continue |
| app quits mid-run | on start: runs left `running`. Quit in the tray asks first | mark **interrupted**, offer "Continue" (a `continue` run: "You were interrupted before this pack was finished …") |
| user cancels | button / tray / overlay | kill tree → **cancelled**; out/ files stay; "Continue" offered |

## 6. Queue

One run at a time (subscriptions have rate limits; two packs at once halves both). Runs
are rows in `runs` (`docs/SPEC.md` → Data). The queue survives restarts. Automatic repairs
go first, then the oldest; a pack has at most one run that is not over. The tray tooltip
and menu show the running pack and its checklist position ("Velo · 3/5").

Status: `queued` → `running` → `checking` → `done`, or `waiting`, `failed`, `cancelled`,
`interrupted`; `undone` once the change it was for was undone. All of this happens under `packs_lock`, which is not held while Claude works.

## 7. Status and test

**Status** (Settings, the first-run card) uses no tokens: `claude --version`, then
`claude auth status`, which answers in JSON (about 0.5 s). Rust keeps `loggedIn`,
`authMethod` (`"claude.ai"` = subscription) and `subscriptionType`. Its answer also has the
account's email and organisation, which never leave Rust.

**Test** in Settings costs a few tokens and runs, in an empty folder,
`claude -p --output-format stream-json --verbose --tools "" --restricted --strict-mcp-config --no-session-persistence --model <model>`
with stdin `Reply with the single word OK.` It shows the model, what pays and how long it took. `apiKeySource` (not in plain `json`
output) is `"none"` for the subscription, but also for a token in `ANTHROPIC_AUTH_TOKEN`.
So the test also asks `claude auth status`, whose `authMethod` is `"claude.ai"`,
`"api_key"`, `"oauth_token"` or `"third_party"` (Bedrock). With `ANTHROPIC_BASE_URL` set it
still says `"claude.ai"`, so Prep looks at that itself. `paidBy` (`claudePays.ts`) says
"your subscription" only when all of them agree (seen on 2.1.332, 2026-11-30).

## 8. What M0 confirmed on Windows (2026-11-28, Claude Code 2.1.332)

- [x] `--plugin-dir` + `--restricted`: `init.skills` has `prep:exam-prep-pack` and
      `init.plugins` has `prep` (source `prep@inline`), next to Claude Code's built-in ones.
      `mcp_servers` is empty. But files beside `SKILL.md` can't be read, so the runner copies
      `formats.md` into `work/` (§2).
- [x] The prompt on stdin with no prompt argument works with `claude.exe` and with a
      `claude.cmd` in a path with a space. Newlines, quotes, `&`, `%PATH%` and umlauts arrive
      intact. (The `.cmd` was a one-line stand-in calling `claude.exe %*`; a real npm
      install was not on this machine.)
- [x] `--append-system-prompt-file` works with `-p`. On `--resume` a new file is **ignored**
      unless `--system-prompt-snapshot off` is set: first run "marker GREEN", resumed run with
      "marker ORANGE" → GREEN by default, ORANGE with `off` on both runs.
- [x] `Read` in `--restricted` mode: a PNG works. Whole PDFs work (18 and 24 pages, 1.4 and
      1.5 MB). `pages` fails: "pdftoppm is not installed" (poppler). From the bundle: when the
      page count is known (poppler's `pdfinfo`), PDFs over 10 pages must be read in ranges of
      at most 20. `SKILL.md` covers both cases. Not tested: longer PDFs, and a machine with
      poppler.
- [x] `Write` to `../outside.txt` (Claude sent the absolute path) is refused, and so is
      reading a file next to the pack folder. Each gives a `permission_denied` event with
      "--restricted: path outside the working directory"; no file was written.
- [x] `apiKeySource` is `"none"` with the env cleaned, for opus, sonnet, fable and haiku.
      (The API variables were not set in the test shell, so their removal changed nothing.)
- [x] Usage limit, from local Claude Code transcripts: `You've hit your 5-hour limit · resets
      8pm (Europe/Zurich)`. The first draft's pattern `/hit your limit/i` did not match it
      (§5). Not seen: how a `-p` run ends at the limit, and a `rejected` event.
- [x] Job Object with `KILL_ON_JOB_CLOSE` (a PowerShell test, not Rust): closing it mid-run
      left none of `cmd.exe`, `conhost.exe`, `claude.exe`. Ctrl+C and macOS `killpg` not tested.

Also found: `TodoWrite` is gone. All four models get `TaskCreate`/`TaskUpdate` when
`--tools` names them (§3).

## 9. What M3 found (2026-11-29, Claude Code 2.1.332, haiku)

- [x] `--resume` after the pack's folder was renamed, and after it was copied from C: to D:
      and the original removed: the session is found and `Edit` changes the file in the new
      place. Claude knows the folder changed. (The session file stays under the first
      folder's name in `~/.claude/projects`.)
- [x] An unknown session: no `init`, one result with `subtype:"error_during_execution"` and
      `errors:["No conversation found with session ID: …"]`, no `result`. Exit code 1.
- [x] Not signed in (an empty `CLAUDE_CONFIG_DIR`), a wrong API key and an unknown model all
      send `init`, an assistant event with `error` (`authentication_failed`,
      `model_not_found`) and a result with `subtype:"success"`, `is_error:true`. With an API
      key in the environment `init.apiKeySource` is `"ANTHROPIC_API_KEY"`.
- [x] No connection (a proxy that refuses): 10 `api_retry` events in 3 minutes, then
      "API Error: Connection refused — … (ECONNREFUSED)".
- [ ] Still not seen: how a `-p` run ends at the usage limit. The tests use M0's text and the
      bundle's event.

## 10. The chat

Each question in a pack's chat is one start of `claude`, in the pack's folder
(`chat.rs`; the texts are in `src/lib/chat/`):

```
<claude> -p
  --output-format stream-json --verbose
  --include-partial-messages               # the answer as it is written
  --model <settings.chatModel>  --fallback-model sonnet  --effort <settings.chatEffort>
  --session-id <uuid> | --resume <uuid>
  --name "Prep chat <chat id>"
  --permission-mode manual  --permission-prompts none
  --restricted  --tools "Read,Glob,Grep"  --strict-mcp-config
  --system-prompt-file <appdata>/chats/<uuid>.txt    # instead of Claude Code's own; deleted afterwards
  --system-prompt-snapshot off
```

- **It can only read**, so it is not in the queue and may answer while a run works on the
  same pack. `Watch::for_chat` ends it when `init.tools` has anything else; the other
  checks of §3 (`apiKeySource`, MCP, `cwd`) are the same. It loads no plugin.
- **The messages in the database are the conversation**, the session only saves reading
  them again. A question takes `chats.session_id` out, and only a finished answer puts it
  back. After anything else (stopped, failed, asked again, changed, Prep killed, session
  gone) the next question starts a new session with `freshPrompt`: the conversation so far
  and then the question. A question without an answer after it was cut off.
- The UI sends the question, what it is about and three texts, never a path, a flag or a
  session. Rust writes `chats` and `chat_messages`; a session that isn't a UUID is not used.
- **What it is about** goes into the prompt whole (the section's text, the exercise with the
  student's answers, the text of the PDF page), so most answers need no tool. It goes into
  the question, not the system text, which stays the same for a pack. Context that only
  followed the screen says so from the second question on: without that, "where is that?"
  was answered about whatever section was open (seen with Opus, 2026-11-29).
- **Files**: the chat can't write, so a file is a block in the answer (`````file: Name.md``, with four
  backticks or more; `src/lib/chat/files.ts`). Only a click saves it, and Rust checks its type,
  name and size (`export.rs`). So text hidden in a PDF can't make files by itself. Not yet
  tried with the real Claude.
- **Exam mode** is only an instruction to Claude: it can still read `exercises.json`.
- The stream: `text_delta` events are the block being written, the `assistant` event has it
  whole. `message_start` throws away what was being written (Claude Code asked again).
  Messages with an `error`, or from `<synthetic>`, are Claude Code's own, not an answer.
  "chat-progress" sends the main window the answer so far, every 90 ms at most.
- One answer per chat, three at once. Ended after 3 minutes without output, or 15 in all.
- Claude's folder is the pack's, and Windows doesn't delete or move a folder in use: deleting
  or moving packs stops their answers and waits (`Chats::end`). That happens under
  `packs_lock`, so answering must never take it.

Run on 2.1.332 (2026-11-29). Haiku, outside the app: `init.tools` is Glob, Grep, Read;
`apiKeySource` is "none"; `--resume` remembers, and takes the new system text; a file
outside the folder is refused; the first words came after 1.6 to 3.6 s. Opus (medium), in
the app: after 12 to 13 s for an exercise, and 14 to 19 s when it read three PDFs.

## 11. Questions from the browser extension and "From a website"

Each question of the extension or of Prep's own search (`plan`, `choose` or `pick`) is one start of `claude` (`ask.rs`), in a new empty
folder in `<appdata>/asks/`, deleted afterwards:

```
<claude> -p
  --output-format stream-json --verbose
  --model <settings.chatModel>  --fallback-model sonnet  --effort <settings.chatEffort>
  --no-session-persistence                 # nothing to go on with, nothing kept
  --permission-mode manual  --permission-prompts none
  --restricted  --tools ""  --strict-mcp-config
  --system-prompt-file <appdata>/asks/<uuid>.txt     # ask/plan.md, choose.md or pick.md
  --system-prompt-snapshot off
```

- **No tools at all.** `Watch::for_ask` ends it when `init.tools` has any. The sign-in is as
  for every other start (§2).
- Rust makes the prompt from the question's fields, as JSON. What websites say and what the
  user says are apart, and nothing in a page can end its part.
- `plan` has only the user's words and the host. `deny_unknown_fields` refuses anything else, so
  nothing of a page can be in the question that starts a search.
- `choose` and `pick` are only read as known numbers. Claude names passages as ranges. Half an
  answer (no list, or a wrong range) is `claude_failed`, never an empty choice.
- One at a time. It ends after 90 s without output, 180 s in all, when the user stops it, 30 s
  after the extension last asked for the answer, or when Prep ends.

Run on 2.1.332 (2026-12-01), see EXTENSION.md §9. For `pick`, haiku lost 3 of 15 facts; sonnet
and opus lost none.
