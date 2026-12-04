# Lanes

A small local board for tracking work that Claude Code sessions do. Each project gets a row of lanes; each card holds a spec, status note, links (usually claude.ai artifacts), images, open questions and an activity log. You capture ideas, move cards and answer questions from the web page (phone or desktop); Claude sessions read and write through the `lanes` command and block on `lanes wait` until you act.

It's built on Bun, `bun:sqlite` and a plain HTML/JS page. There are no dependencies and no build step.

## Start

```bash
cd ~/dev/lanes
bun run start
```

It listens on `0.0.0.0:4747` and prints the URLs:

```
Lanes running on port 4747 (no token: LAN only, never expose to the internet)
  local: http://localhost:4747
  phone: http://lanes.local:4747
  phone: http://192.168.1.86:4747
```

Data lives in `data/` (git-ignored): `data/lanes.db` and uploaded files under `data/attachments/<card>/`. Environment variables:

| Var | Default | |
|---|---|---|
| `LANES_PORT` | `4747` | |
| `LANES_HOST` | `0.0.0.0` | Set `127.0.0.1` to keep it off the LAN |
| `LANES_DB` | `./data/lanes.db` | Attachments go next to it |
| `LANES_TOKEN` | unset | Optional shared token, see Security |
| `LANES_DEFAULT_PROJECT` | oldest project | Where backlog items without a project go |
| `LANES_ASC_ISSUER_ID`, `LANES_ASC_KEY_PATH`, `LANES_ASC_KEY_ID` | fastlane's `FASTLANE_API_*`, then `~/.appstoreconnect/private_keys` | App Store Connect API key for TestFlight import |
| `LANES_TESTFLIGHT_INTERVAL_MIN` | `10` | How often to pull TestFlight feedback; `0` disables |
| `LANES_TF_PROCESSING_POLL_SEC`, `LANES_TF_PROCESSING_MAX_MIN` | `30`, `60` | After a push's upload, how often / how long to poll App Store Connect for the build's processingState |
| `LANES_TESTFLIGHT_BACKFILL_DAYS` | `7` | On first poll, how far back to import |
| `LANES_MDNS_NAME` | `lanes` | Bonjour name to advertise (`lanes` → `lanes.local`); empty disables it |
| `LANES_QUESTION_DEFAULT_HOURS` | `12` | Open questions older than this get their stated default (actor=system); mockup approvals never do |
| `LANES_QUESTION_CHECK_SEC` | `60` | How often to look for questions past that age |
| `LANES_BUILD_LOCK_DIR` | `~/.ffft-build-lane` | Build lock shown in the board's "Build lanes" strip |

`bun run dev` restarts on file changes.


## Run it in the background (recommended)

```bash
scripts/service.sh install     # LaunchAgent: starts at login, restarts if it exits
scripts/service.sh status      # running? pid?
scripts/service.sh restart     # after pulling changes
scripts/service.sh logs        # tail data/server.log
scripts/service.sh uninstall
```

The service starts Lanes through an interactive login zsh, so the server and the agents it launches get the same PATH and exports as a terminal. Agent runs are detached and survive a restart.

## Phone access

1. Mac and phone on the same Wi-Fi.
2. Open **http://lanes.local:4747** in Safari. The server advertises that name over Bonjour using macOS's built-in `dns-sd`. It points at the Mac's current Wi-Fi IP and re-registers within 30 seconds if the IP changes, so the URL keeps working after a DHCP renewal or a network switch. The raw IP URL also works. So does the Mac's own `<hostname>.local`. The first time, macOS may ask whether `bun` may accept incoming connections; allow it.
3. Share → Add to Home Screen gives it an app icon.

On a phone you see one lane at a time. Tap a lane pill or swipe left/right on the board to switch. Desktop widths (900px and up) show the lanes as columns, and you can drag cards between them. "Project links" under the lane pills holds the project's own artifacts and sessions.

Each card tile shows its title, a two-line status, and one compact row: a single state chip ("Waiting on you", "Question · 1", "Building · lane-2", "Queued", "Approved · landing", "On main · next TestFlight", "In TestFlight"…) then "#46 · 2m ago". The lane name, file count and capture source are on the card page only. The **⋯** button on a tile opens **Archive…**.

**Archive.** Hari archives a card that no longer applies (⋯ on the tile, or **Archive…** on the card page, with an optional reason). It leaves the board, its queued agent runs are dropped and a running one is stopped, any build-lane claim it holds is released, and its status becomes "Archived: <reason>" (event `archived`). **Archived (N)** next to the lane pills lists them, each with **Unarchive → Backlog** (event `unarchived`). It's a flag on the card (`archived_at`), not a lane. Only the board (actor=human) may archive (`POST /api/cards/:id/archive {reason}`, `/unarchive`); there's deliberately no CLI command, since the CLI writes as actor=claude.

Tap a card to open it. The card page shows, in order:
- "Your move": why it's waiting on you, the mockup or evidence to look at, and your buttons (Approve / Rework on a card in Review or on a mockup, "Move to Ready" on a triaged Backlog card)
- open questions, with choice buttons or an answer box, and the default that applies after 12 h
- the "Move to" buttons
- links and images
- the rendered spec or note
- activity, with a comment box

The page follows the system light/dark setting and updates live over SSE (the dot in the top right turns green when connected). The newest or most recently moved cards are at the top of each lane.

**Build lanes.** A strip under "Waiting on you" shows the project's configured build lanes, 1 to N (`<repo>-lane-N`, claims in `~/.ffft-lanes/lane-N.claim`; N is the project setting `lanes project add ffft --build-lanes 3`, else `LANES_BUILD_LANES`, default 3), with an "N/3 busy" badge: the card holding each (linked), its branch, claim age, whether that card's agent is running or queued, and whether it holds the build lock right now. A free lane shows "free". Any other `<repo>-lane-K` folder or claim shows as a muted "1 stray lane folder: ffft-lane-5" note, not a row. It's read-only; `GET /api/build-lanes` returns the same data (`lanes`, `count`, `stray`, `lock`, `queue`).

**+ Add (Backlog capture).** The "+ Add" button opens a text box and an "Add photos" button. On iOS that offers Photo Library, Take Photo or Choose File. On desktop you can also paste or drop images. The first line becomes the title. The card lands in the project's Backlog lane with the images shown inline, and a running `lanes wait` wakes with a `backlog_added` event.

**Open session.** If a card's `session_id` contains a desktop `local_…` id, the button opens `claude://code/continue?session=local_…`, which jumps the Claude desktop app straight to that Code session. A CLI session UUID can't be opened this way (the app rejects it). Those cards get "Open Claude" (`claude://code/needs-input`) plus "Copy id". `claude://` links only do something on the Mac running the Claude app, not on the phone.

## Security

No auth by default. **Never expose this server to the internet** (no port forwarding, no tunnels): anyone who can reach it can read and change everything and upload files.

To require a shared token on the LAN, start with `LANES_TOKEN=some-long-string bun run start`. The page asks for it once and keeps it in localStorage. The command sends it from `LANES_TOKEN` in its environment. Static files are always served; every `/api/*` call needs `Authorization: Bearer <token>` (or `?token=` for the SSE stream and image URLs).

Attachments are served with `Content-Security-Policy: sandbox` and `nosniff`, so an uploaded HTML/SVG file can't run script.

## The `lanes` command

Install once (puts `lanes` in `~/.bun/bin`):

```bash
cd ~/dev/lanes && bun link
```

It talks to `LANES_URL` (default `http://localhost:4747`). Every write it makes is recorded with `actor=claude`, except `backlog add`, which is a capture and always wakes `wait`. Card ids are plain integers. `--project` takes a project key (e.g. `ffft`), name or id; creating a card in an unknown project creates it with the default lanes.

```
lanes project add <key> [--repo PATH] [--lanes A,B,C]     # create, or update repo/lanes
lanes project list [--json]
lanes project playbook <key> [--file f.md | --reset] [--session-lane Ready]

lanes card create --project P --title T [--lane L] [--spec-file f.md | --spec TEXT]
                  [--session local_x] [--status TEXT] [--json]
lanes card update <id> [--lane L] [--status TEXT] [--session ID] [--title T] [--branch B]
                  [--spec-file f.md | --spec TEXT] [--start-agent]
                  [--needs-hari yes|no] [--needs-hari-reason "<why>"] [--json]
lanes card approve <id>               # auto-approve a Review card that doesn't need Hari (see "Needs Hari?")
lanes card merge <dup> --into <keep>  # fold a duplicate into the card that's kept (see "Bursts")
lanes card get <id> [--json]          # --json includes links, questions, attachments, events, lanes
lanes card claim <id> [session-id]    # take ownership; defaults to this Claude session's ids
lanes card brief <id>                 # starting prompt for the card's own session
lanes card request-session <id>       # ask the dispatcher for a session now
lanes list [--project P] [--lane L] [--json]

lanes backlog add "text" [--image f.png ...] [--project P] [--from WHO] [--lane Ready]
lanes attach <card> <file> [file ...] # e.g. a screenshot as evidence
lanes link add <card> <label> <url>   # http(s):// or claude:// only
lanes ask <card> "question" [--choices a,b,c]
lanes log <card> "note"               # shows in the card's activity

lanes import <file.json>              # also: lanes --import <file.json>

lanes testflight setup <project> --bundle-id com.example.app
lanes testflight status | poll | off <project>
lanes testflight stage --project ffft --build "2.23.0 (4)" --stage STAGE [--detail …] [--by …]
lanes testflight push [--project ffft] [--json]

lanes group create <key> --project P --session local_x [--title T] [--cards 52,53,54]
lanes group add|remove <key> <card...>
lanes group set-session <key> <session>
lanes group list [--project P] | get <key> | delete <key>
lanes group start <key>               # one Lanes agent builds the whole group (see "Group agent")

lanes burst list [--project P] [--state open|consolidating|done] | get <id>
lanes burst done <id> [--summary "…"] # the consolidation run's last step
lanes burst settle <id>               # "Done sending": settle now instead of waiting out the window (also a button atop Backlog)

lanes wait [--project P] [--card ID] [--group KEY] [--kind K[,K]] [--since EVENT_ID] [--timeout 3000s]
```

`--spec-file -` reads the spec from stdin. `--image` takes several files (`--image a.png b.png`) or can repeat. Lane names are case-insensitive but must be one of the project's lanes (the old names Evidence, On main and Shipping still resolve to Review, Approved and Approved). Default lanes: **Backlog, Ready, Building, Review, Approved, In Build, Shipped**. Change them per project with `lanes project add ffft --lanes "Backlog,Ready,Building,Done"`.

`lanes ask` needs a default (`--default a`, or "(default: a)" in the text): ask only real product/UX choices. `lanes ask <card> "…" --mockup` asks Hari to Approve or Rework the attached HTML mockup (or Approve with comments); that one never defaults. Add `--variants A,B,C` when the mockup shows alternatives: he gets an "Approve A" / "Approve B" / … button per variant.

### Hari's gates

Agents move cards: the orchestrator takes a card Backlog → Ready → Building, and the card's worker moves it Building → Review with its evidence. Hari can still move a card to Ready himself. Lanes keeps a gate only where Hari is explicitly needed, and refuses these for actor=claude:
- forward out of Review (only Hari's **Approve** does that; back to Building is fine);
- into Approved (only Approve puts a card there);
- into In Build, or Approved/In Build → Shipped (only the TestFlight build hooks do that, below);
- Backlog/Ready/Building → Shipped (skipping Review), unless the status starts "Closed:" (a no-change close; any code change, test-only included, goes through Review);
- into Building or later while a mockup waits for his Approve (no app code before it), and any forward move while a question with no default is open (409);
- any forward move of a Backlog card whose burst hasn't been consolidated yet (409), except by that burst's consolidation run (see "Bursts");
- archiving or unarchiving (Hari only), and the Rework button. Approve is his too, except the auto-approve of a card that doesn't need him (below).

An agent's move leaves the card's status alone unless it passes `--status` (Hari's moves set "Moved to <lane> by Hari…"). An agent's move to Ready starts no auto-agent on its own; `lanes card update <id> --lane Ready --start-agent` is the orchestrator's deliberate "build it", which starts the build run like Hari's move does (never for a grouped card).

Moving into Review needs a screenshot attached during this build, or a status starting "No screenshot: <why>". In Review, Hari taps **Approve** (`POST /api/cards/:id/approve`, which moves the card to **Approved** at once, so an approved card never sits in Review) or **Rework** with a comment (`POST /api/cards/:id/rework {comment}`, which moves it back to Building); only the board (actor=human) may call them.

**Needs Hari?** Every card carries `needs_hari` (`yes`, `no`, or unset) and a one-line `needs_hari_reason`. The triage agent decides it (`lanes card update <id> --needs-hari no --needs-hari-reason "<why>"`, or `PATCH /api/cards/:id {needs_hari, needs_hari_reason}`). It's **no** only when all of these hold, and any doubt means yes:
- the card came from Hari: his TestFlight feedback, "+ Add", or an orchestrator acting on his chat (another tester's feedback is yes);
- it's pointed, not structural;
- the report states the wanted outcome and the fix does exactly that (no product/UX choice, no questions);
- no new screen, redesign or mockup;
- no risk area: persisted data, SwiftData models or migrations, backup or sync, purchases/subscriptions, AI prompts or the Cloudflare worker, watch connectivity, anything that deletes user data;
- the evidence settles it alone: a screenshot of the reported symptom fixed, tests green, nothing material untested.

With **no**, neither of Hari's two steps is needed: the agent moves the card Backlog → Ready itself (for a card that arrived in a burst, the consolidation run does that once the burst settles: see "Bursts") and builds it in the same run (no `--start-agent`: it's already running, and `--start-agent` on such a card with a live run queues nothing), then in Review re-checks (change grew or evidence shaky → it sets yes and waits) and approves it with `lanes card approve <id>` (`POST /api/cards/:id/approve` as actor=claude). Lanes allows that only when the card is in Review, `needs_hari` is `no`, it has a screenshot attached during this build or entered Review with a "No screenshot: …" status (the same check as the move into Review), and no question or mockup is open; anything else is a 403 ("needs Hari: wait for his Approve"). It does what Hari's Approve does (moves the card to Approved, sets `approved_at`, fires `approved`), with actor claude, status "Auto-approved (doesn't need Hari): <reason>; landing on main." and payload `{auto: true, reason}`, and the agent lands and ships it as after his Approve. With **yes** (or unset) nothing changes: it stops in Backlog and waits for his Approve.

Hari can set it too: **Hold for me** on the card page sets yes (actor=human). Once Hari has set yes, an agent can't set it back to no or clear it (403); an agent can always raise no → yes. Hari's **Rework** also sets it to yes (by Hari), so a reworked card waits for his Approve. The card tile and page show an **Auto-ship** chip while it's no (the page shows the reason and the Hold button).

**Bursts: settle, then consolidate.** Feedback comes in quick-fire bursts with duplicates, contradictions and several cards on one screen, so nothing from a burst builds until it has settled and been sorted. In a project with auto-agents on, every new Backlog card from `POST /api/backlog` (TestFlight, "+ Add", email, `lanes backlog add`) joins its sender's burst: the open burst from the same source and sender (`testflight:<tester>`, `ui:`, …) whose newest card was submitted at most `LANES_SETTLE_MIN` (10) minutes before it, else a new one. The submission time is TestFlight's "Sent" time from the card's text, else the time it was captured (`cards.submitted_at`). Each new card pushes the burst's `settles_at` to 10 min past its newest submission. A burst closes once all of these hold:
- `settles_at` has passed;
- for a TestFlight burst, a TestFlight poll has completed after `settles_at` (`last_ok_poll_at` in the project's TestFlight settings);
- every card still in Backlog is triaged: a status is set (not "Queued…") and no triage run is queued or running.

While a burst is open, every forward move of its Backlog cards by an agent gets **409 "burst open until <settles_at>; consolidation pending"**, whatever its needs_hari says. Hari's own moves are never blocked, and a card he moves on leaves the burst's reckoning. The board shows **Settling · until hh:mm** (then **Consolidating**) on those cards, and "Waiting on you" leaves them out until consolidation is done. TestFlight is polled every `LANES_TESTFLIGHT_BURST_INTERVAL_MIN` (2) minutes while any burst is open, else every `LANES_TESTFLIGHT_INTERVAL_MIN` (10). Bursts live in the `bursts` table (id, project, source, cards, first/last submission, `settles_at`, state `open` → `consolidating` → `done`, summary).

When a burst closes, Lanes starts one headless **consolidation run** (the same runner, limits and guardrails as triage: read-only on the repo, no build lane). Its brief (`consolidationBrief` in `src/brief.ts`) holds the burst's cards and every open card in the project from Backlog through Review, with specs, triage notes and attachment paths (it reads the screenshots). Its `lanes` commands carry `X-Lanes-Burst: <id>` (from `LANES_BURST`), the only thing that lets an agent move that burst's cards out of Backlog. It:
1. **merges duplicates**: `lanes card merge <dup> --into <keep>` (`POST /api/cards/:dup/merge {into}`). Lanes copies the duplicate's attachments and appends its spec ("Merged from #N: …") to the kept card, closes the duplicate in Shipped with "Closed: merged into #<keep>." (like a no-change close, recorded as system, after stopping its runs), and records `merged` on both cards. The kept card may be in flight (Building or Review): it gets a comment and its agent (card or group) is resumed with the news. A card can't be merged into one that's Approved or later;
2. **flags contradictions**: one `lanes ask` on the newer card with default "the later report wins", and needs_hari yes on both;
3. **groups** related cards by screen and files (about 5 pointed cards, or 1 structural plus up to 2 pointed, per group; bigger clusters split by file; a single card stays ungrouped) with `lanes group create … --cards …` and no session;
4. **fans out**: a group whose cards are all "no" moves to Ready and starts with `lanes group start <key>`; an ungrouped "no" card moves to Ready with `--start-agent`; "yes" cards stay in Backlog for Hari.

It logs its decision on each card and ends with `lanes burst done <id> --summary "…"`. If the run ends without that, Lanes marks the burst done itself; a "no" card left in Backlog then shows in "Waiting on you" for Hari.

**Approved → In Build → Shipped (the build hooks).** In Approved the agent lands the card on main: status "Landing on main.", then "On main (<sha>), waiting for next TestFlight." Two hooks move landed cards on; both take `--build "<version> (<build>)"` and the build's commit (`--sha`, or the tag `v2.22.0-31` without it) and check each card's "On main (<sha>)" commit is an ancestor of it (actor=system):
- `lanes building --build "2.22.0 (31)" --sha <build commit>` (`POST /api/projects/:key/building {build, sha}`), right before the archive/upload starts: Approved cards in the build → **In Build** with "In TestFlight build 2.22.0 (31), uploading." (events `lane_moved` via testflight and `in_build`, which records the landed sha). In Build cards from an earlier attempt that never uploaded are relabelled with the new build.
- `lanes shipped --build "2.22.0 (31)" --sha <build commit>` (`POST /api/projects/:key/shipped {build, sha}`), after the upload: In Build **and** Approved cards in the build → **Shipped** with "In TestFlight build 2.22.0 (31)." (events `lane_moved` and `shipped`). Approved counts too, so a push script without the `building` call still works.

**The TestFlight push strip (push *status*).** The hooks above move *cards*; this is the *push itself*. A strip at the top of the board shows the current (or last) TestFlight push: its build, the stage it's in with the time spent in each stage, who started it, and the two locks it holds. `scripts/push_to_testflight.py` reports each stage with `lanes testflight stage --project ffft --build "<v> (<b>)" --stage STAGE [--detail …] [--by …] [--error …]` (`POST /api/projects/:key/testflight/stage`), where STAGE is one of **bump · waiting-for-build-lane · archive · export · upload · processing · ready · failed**. It's best-effort: a Lanes failure never fails the push. After the upload the script reports `processing` and hands off — Lanes then polls App Store Connect for the build's `processingState` (reusing the TestFlight import credentials) every `LANES_TF_PROCESSING_POLL_SEC` (30) seconds, up to `LANES_TF_PROCESSING_MAX_MIN` (60) minutes, until it's **VALID** (→ `ready`, "testers can install") or **FAILED/INVALID** (→ `failed`). The current push and the last ten are kept in the project's `meta.push`; In-Build cards show the live stage chip ("Archiving · 3m", "Uploading · 1m10s / ~1m", "Processing at Apple"). altool/fastlane don't print live upload bytes, so the upload meter is **elapsed vs the median of recent uploads** (it uses real percent/bytes if a `--upload-json {percent|bytes,total}` is ever reported instead). `lanes testflight push [--project ffft] [--json]` and `GET /api/testflight/push?project=ffft` return the strip's data: `{ current, history, median_upload_sec, build_lock, push_lock }`. The build-lane lock is read from `~/.ffft-build-lane/lock` and the push lock from `~/.ffft-lanes/testflight.lock` (a dead holder's lock doesn't count).

Cards still landing, or landed after the build commit, stay. **TestFlight feedback** (cards the import keyed `tf-shot-<id>` / `tf-crash-<id>`): when `lanes shipped` moves one to Shipped (after the upload, never at Approve or In Build) Lanes marks it "Resolved in TestFlight <build>" (`cards.feedback_resolved`, a chip on the card, a system log line and a `feedback_resolved` event). App Store Connect's beta feedback has no resolved state (only GET and DELETE), so by default it's left untouched; `lanes project set <key> --resolve-feedback delete` opts a project into deleting the submission there after the upload (best-effort, logged on the card, never fails the hook). Off by default. ffft's `scripts/push_to_testflight.py` calls both, so nobody has to remember; a failed call never fails the push, and it prints the `lanes shipped` command to run by hand. **In Build** means "in the build uploading now"; **Shipped** means "in an uploaded TestFlight build" (or "Closed: no change needed").

Questions are a badge on the card, never a lane. Answering every open question resumes the agent at once; one left open for 12 h (`LANES_QUESTION_DEFAULT_HOURS`) gets its default, recorded as actor=system with "(default applied after 12 h)", and the agent resumes.

`lanes card get <id> --json` lists attachments with both an absolute `url` and a `local_path` on this Mac, so a Claude session can `Read` the image directly:

```json
"attachments": [{ "id": 1, "filename": "IMG_0042.png", "mime": "image/png",
  "url": "http://localhost:4747/api/attachments/1",
  "local_path": "/Users/…/lanes/data/attachments/21/1-IMG_0042.png" }]
```

### `lanes import`

Takes the shape below. It's idempotent on project `id` and card `key`: re-running it updates titles, lanes, statuses and branches in place, adds only links (by URL) and questions (by text) the card doesn't have yet, and never duplicates. Imports are actor=claude, so they don't wake `wait`. `~` in `repoPath` is expanded.

```json
{
  "projects": [{ "id": "ffft", "name": "Iso Lift", "repoPath": "~/dev/iso/ffft",
                 "links": [{ "label": "…", "url": "https://claude.ai/artifact/…" }],
                 "sessions": { "integration": "local_…" }, "lanes": ["optional", "custom", "lanes"] }],
  "cards": [{ "key": "focus-mode", "project": "ffft", "lane": "Building", "title": "…",
              "status": "…", "branch": "item/focus-mode", "spec": "optional markdown", "session": "local_…",
              "links": [{ "label": "Design", "url": "…" }],
              "question": { "text": "Go ahead?", "choices": ["Go", "Hold"] } }]
}
```

### `lanes wait`

Blocks until a **human** event arrives with an id greater than `--since`, prints every pending one as a JSON line, and exits 0. It exits 2 on timeout. Claude-made changes never wake it.

```json
{"id":11,"card_id":1,"kind":"lane_moved","actor":"human",
 "payload":{"from":"Backlog","to":"Ready","title":"Rest timer survives backgrounding"},
 "created_at":"…","project":"Iso Lift","project_key":"ffft",
 "card":{"id":1,"key":"focus-mode","title":"…","lane":"Ready","project_key":"ffft","session_id":"local_…","branch":"…","status":"…","open_questions":2}}
```

Event kinds and payloads:

| kind | payload |
|---|---|
| `lane_moved` | `{from, to}` |
| `approved` | `{title, to}`: Hari tapped Approve on a card in Review; Lanes moved it to Approved. An auto-approve (actor claude, so it doesn't wake `wait`) adds `auto: true, reason` |
| `in_build` | `{build, sha, build_sha}`: `lanes building` put the card in a TestFlight build that's uploading |
| `shipped` | `{build, sha, build_sha}` (actor system): the card is in that TestFlight build |
| `archived` / `unarchived` | `{title, lane, reason}` / `{title, from, to}`: Hari archived the card / put it back in Backlog |
| `merged` | `{into, title, keep_title}` on the duplicate, `{from, title, attachments}` on the kept card |
| `burst_closed` / `burst_done` | `{burst, cards}` / `{burst, summary}` (system or claude) |
| `rework` | `{text, from, to}`: Hari tapped Rework; the card is back in Building |
| `answered` | `{question_id, question, answer}` |
| `commented` | `{text}` |
| `backlog_added` | `{title, text, source, from, attachments:[{id, filename, mime, url, local_path}]}` |
| `updated` | `{changed fields}` |
| `attached` | `{files}` |
| `created` | a card added from "+ Add" straight into Ready (or another non-Backlog lane) |
| `needs_session` | `{title, lane, repo_path, requested_by, reason}`. Actor `system`, so only `--kind needs_session` sees it |

`--card ID` limits it to one card, which is what a card's own session runs. `--kind` limits it to those kinds from any actor, which is how the dispatcher hears `needs_session`.

The cursor is the event id. Pass the largest `id` you printed as `--since` on the next run and nothing is ever skipped. Without `--since`, it pins the cursor to the server's latest event id when it first connects. If the server is down or restarts, `wait` retries with backoff (logging to stderr) and resumes from the same cursor.

## TestFlight feedback → Backlog

Screenshot feedback you send from TestFlight (screenshot, markup, comment) and crash reports testers submit go to Apple, so this works off Wi-Fi. Every 10 minutes (every 2 while a burst is open, see "Bursts") the server pulls new ones from the App Store Connect API. Each becomes a Backlog card (`via testflight`) with these parts:
- the comment as the title and note;
- build, tester, device and OS details;
- the screenshots, or the crash log as a `.crash` file, attached. Crash cards are titled from the report itself, e.g. `Crash: EXC_BREAKPOINT in ExerciseMiniSet.id.getter (2.22.0 (20))`, and the note shows the crashed thread's top frames.

Each card wakes `lanes wait` with `backlog_added`, the same as "+ Add". Cards are keyed by Apple's submission id (`tf-shot-…`, `tf-crash-…`), so polling never duplicates. The first poll imports the last 7 days.

Setup:

1. You need an App Store Connect API key with the Developer role or higher (Users and Access → Integrations → App Store Connect API). Put the `.p8` somewhere private, then put this in `~/dev/lanes/.env` (git-ignored; Bun loads it on start):
   ```
   LANES_ASC_ISSUER_ID=<Issuer ID shown above the keys list>
   LANES_ASC_KEY_PATH=/Users/you/.appstoreconnect/private_keys/AuthKey_XXXXXXXXXX.p8
   ```
   Without these, it falls back to fastlane's `FASTLANE_API_ISSUER_ID` / `FASTLANE_API_KEY_PATH`. If neither is set, it uses the one key in `~/.appstoreconnect/private_keys`. The Issuer ID must be the one shown on that page: a 401 "credentials invalid" error usually means the issuer and key don't belong together.
2. `lanes testflight setup ffft --bundle-id com.hari.ffft`
3. `lanes testflight poll` checks immediately. `lanes testflight status` shows the last poll and any error.

## Backlog API (for feeders like email-to-backlog)

`POST /api/backlog` with the token if one is set. Either `multipart/form-data`:

| field | |
|---|---|
| `text` | Note; the first line becomes the title |
| `project` | Key or name; optional, defaults to `LANES_DEFAULT_PROJECT` or the oldest project |
| `lane` | Optional; default Backlog. A lane at or past the session lane also asks for a session |
| `source` | `ui` \| `email` \| `cli` (anything else is kept as given; default `api`) |
| `from` | Who sent it; shown on the card |
| any file fields | Stored under `data/attachments/<card>/` |

…or JSON `{text, project, source, from}` for text only. Returns the created card (with `attachments`) as 201.

```bash
curl -F text='Add dips to the library' -F source=email -F from=someone@example.com \
     -F project=ffft -F files=@photo.jpg http://localhost:4747/api/backlog
```

## Auto-agents: a headless Claude run for every new card

Turn on with `lanes project auto ffft --on` (needs the project's repo path). From then on, every new card you add (from "+ Add", the phone, email or TestFlight; not cards Claude creates) gets a **headless `claude -p` run** in the project repo. These are terminal Claude Code sessions, not desktop-app sessions, because only the CLI can be started without someone pressing Send.

What a run does (the brief is in `src/brief.ts`, `agentBrief`):

1. **Triage** (read-only). A card that arrived in a burst always stops in Backlog after triage; the burst's consolidation run moves it on (see "Bursts"). **pointed**: a specific fix or small upgrade inside existing code. **structural**: model or persisted-state changes, contract changes, new screens or flows, redesigns, open product questions, or anything unsure. It retitles the card, logs the verdict and root cause, may ask questions (each with a default), and decides **Needs Hari?** (see Hari's gates). With needs_hari yes it stops in Backlog and builds nothing. With no it moves the card to Ready itself and goes straight on to step 3 in the same run.
2. **It's moved to Ready**, by Hari or by an orchestrator with `--start-agent` (or by the agent itself when needs_hari is no). Lanes resumes the run (or starts one), which claims a build lane (`scripts/lane_claim.sh`) and moves the card to Building itself. If no lane is READY it sets "Waiting for lane" and ends; Lanes resumes it when one frees up.
3. **Building.** A new screen or a redesign first gets an HTML mockup and a `--mockup` question; the run ends until Hari taps Approve or Rework. Pointed fixes skip that. It builds and tests through `./build.sh` / `./run_ui_test.sh`, attaches screenshots of the changed screen, releases the lane, and moves the card to **Review**.
4. **Review.** Hari taps **Approve** or **Rework** (with a comment). A card with needs_hari no is re-checked by the agent and approved with `lanes card approve` instead, in the same run; it then lands and ships exactly as after Hari's Approve.
   - Approve: Lanes moves the card to **Approved** and resumes the run, which lands it on `main` ("Landing on main." → "On main (<sha>), waiting for next TestFlight.") and runs `push_to_testflight.py` unless another card is mid-landing (Approved, "Landing on main.") or a push is running (`~/.ffft-lanes/testflight.lock`, which the script takes itself and which `testflight_helpers.py --push-lock-status` reports). Cards in Ready, Building or Review, open questions and other running agents don't block it; the primary checkout must be clean on `main`. The push's build hooks move it (and every other landed Approved card in the build) to **In Build** when the archive starts and to **Shipped** after the upload.
   - Rework: Lanes moves it back to Building and resumes the run with his comment; it returns to Review.
5. **No change needed** (already fixed, keep as-is): it closes the card straight to Shipped with "Closed: no change needed (…)".

If it gets stuck, it commits to its branch, hands the lane back, asks on the card, sets "Blocked: …" and ends.

**Ready always starts a build.** Every tick, any card (or Lanes-owned group) in Ready with no run since it entered Ready gets one, however it got there: Hari's move, an agent's or orchestrator's move, created straight into Ready, or a missed event across a restart. One start per entry into Ready, so a run that ends with the card still in Ready isn't looped. `POST /api/reconcile` runs the check now. `--start-agent` is no longer needed for this.

Lanes resumes the card's own session (`claude -p --resume <session>`) when Hari (or an orchestrator with `--start-agent`) moves it to Ready, taps Approve or Rework (on the evidence or a mockup), answers its questions, or comments. Answers sent together with the card's single **Send answers** button make one resume right away (blanks stay open); an answer sent on its own resumes once nothing is left open, or 2 minutes after the last answer. A question left open for 12 h gets its default and resumes the run too. **Run again** also continues the same session rather than starting over.

A resume waits if the card's previous run is still going. "Waiting on you" on the board lists every card with an open question, a mockup to approve, a "Blocked:" status, a card in Review that Hari hasn't approved, or a Backlog card whose triage is done (ready for him to move to Ready). Cards with needs_hari no are left out of the last two: they move to Ready and get approved on their own. Backlog cards whose burst is still settling or consolidating are left out too; once it's done, a "no" card still in Backlog is listed again.

**Guardrails.** Every run gets a permission rule that denies file edits inside the project's repo path (the primary checkout other sessions share), and its brief says triage and mockups are read-only. All code changes happen in a claimed build lane. Runs launch fully detached (own session, parent re-homed to launchd), so nothing that stops Lanes can kill them.

Mechanics:
- **Limits:** at most 4 runs at once (`LANES_AGENT_MAX`; 3 build lanes plus room for a triage run), each capped at 8 h (`LANES_AGENT_MAX_HOURS`).
- **Restarts:** runs are detached processes, so they survive a Lanes restart. Lanes tracks them by pid and reads the outcome from the run's stream-json log (`data/agents/`).
- **Login:** runs use the terminal `claude` login, which is separate from the desktop app's. If it has lapsed, queued cards wait and the card page says so. Fix it with `claude auth login`.
- **Card page:** shows the run's state, final summary and live transcript, with Stop / Run again buttons. **Open in Claude** imports the run's terminal session into the desktop app (`claude://resume?session=<uuid>`).
- **Commands:** `lanes agents` lists runs, and `lanes agent start|stop|log <card>` controls one.
- **Orchestrator:** a queued card gets the status "Queued for the triage agent.", so an orchestrator following the ffft workflow skips triaging it.
- **Migration:** on startup Lanes renames a Shipping lane to **Approved**, adds **In Build** before Shipped, moves Shipping cards to Approved and rewrites a custom playbook's lane names (events keep their old names). Before that, `bun scripts/migrate-shipping-lane.ts ffft [--dry-run]` added Shipping: Shipped cards with "On main … rides with next TestFlight" and approved Review cards moved to Shipping. Earlier, `bun scripts/migrate-5-lanes.ts ffft [--dry-run]` moved the old eight/nine-lane board to five lanes (Spec/Design/Decisions → Ready, Evidence → Review, Approved → Review with Approve recorded, On main → Shipped). It writes the DB directly, so it starts no agents.

### Card groups: one worker for several cards

Cards on the same screen or the same files can share one worker. The orchestrator creates the group with the worker's session as owner **before** Hari moves the cards to Ready:

```bash
lanes group create focus-set-card --project ffft --title "Focus set card" --session local_abc --cards 52,53,54
```

- **No per-card agent.** Lanes never enqueues or resumes a grouped card's own agent (a group Lanes runs gets a group agent instead: see "Group agent" below): no build run on the Ready move, no resume on answers, comments, Approve or Rework, no idle-answer timer, no defaults-applied resume, no "lane free" wake-up. Joining a group stops the card's queued or running triage. `lanes agent start` on a grouped card is refused.
- **The owner gets the events** with `lanes wait --group <key> --since <cursor>` (each event carries `card.group` and `card.group_session`). Lanes has no way to message a session directly, so the owner must be waiting.
- **Each card stays its own card:** its own questions, evidence, Review and Approve / Rework. Hari's gates don't change. The owner decides needs_hari for each card and, for one that's no, does the auto-approve itself with `lanes card approve <id>` (same rule as above). A human move's status reads "Moved to Ready by Hari; group <key> owner notified."
- **Board:** grouped cards show a ⧉ group chip; **Open session** on a grouped card opens the owner session.
- **Group agent.** `lanes group start <key>` (`POST /api/groups/:key/start`) runs one headless Lanes agent that owns the whole group (`groupBrief` in `src/brief.ts`): one branch (`item/lanes-<first card>-<key>`), one claimed build lane (claimed under the group's first card), each card's own evidence, Review and Approve (or `lanes card approve` for a "no" card), the same gates, and one landing once every built card is approved. It counts against `LANES_AGENT_MAX` like any run. It works for a group with no owner session, or one whose owner is the group's own Lanes run (Lanes sets `owner_session` to the run's session when it starts). For such a group, answers, comments, Approve, Rework, defaults applied and a move to Ready on any of its cards resume the group's agent, or start it if it never ran, the way per-card events resume a card agent. A group owned by a `local_…` session or another orchestrator keeps the behaviour above (`group start` is refused with 409). Group runs and consolidation runs are rows in `agents` with `card_id` NULL and `group_key` / `burst_id` set (the table was migrated to allow that); a grouped card's page shows the group run.
- `lanes group remove <key> <card>` (or `lanes group delete <key>`) returns cards to normal auto-agent behaviour from the next event on (it doesn't restart triage; `lanes agent start <card>` does). `lanes group set-session` hands a group to another session.

## One Claude session per card

Each card past Backlog gets its own Claude Code session, which shepherds it all the way to Shipped (spawning subagents as it likes). Lanes can't start desktop Claude sessions itself: `claude://code/new?folder=…&q=…` only opens a pre-filled screen that waits for you to press Send. So one long-running **dispatcher** session starts them.

**When a card asks for a session.** Lanes emits one `needs_session` event when either of these happens to a card with no session:
- it's added to, or moved into, the project's session lane (default **Ready**; set it with `lanes project playbook ffft --session-lane Ready`), or any later lane before the last. Projects with auto-agents on never ask: Lanes runs their agent itself;
- someone taps **Start session** on the card page (or runs `lanes card request-session <id>`).

Imports never ask, so a backfill doesn't spawn a crowd of sessions. Each card asks once; if its `session_id` is cleared, it can ask again.

**"+ Add"** has a lane choice:
- **Backlog** captures it for later and wakes the orchestrator with `backlog_added`.
- **Ready** creates the card there and starts building right away.

**The playbook** says what each lane means and who moves the card on. It's the default table (see `lanes project playbook ffft`) unless a project sets its own markdown with `lanes project playbook ffft --file playbook.md`. It goes into every brief.

### The dispatcher

Instructions for the session that plays dispatcher (the orchestrator, or a small dedicated session in the project repo):

1. Run under the Monitor tool, keeping a cursor:
   ```bash
   lanes wait --kind needs_session --since "$CURSOR" --timeout 3000s
   ```
2. For each event: `BRIEF=$(lanes card brief <card_id>)`, then start a new Code session in `payload.repo_path` (start_session with `cwd` set to that path, its own worktree, the brief as the prompt). Then detach it, so it shows up as its own top-level session under the project rather than nested under the dispatcher.
3. Don't act on the card after that; its session owns it. Save the event `id` as the new cursor and go back to step 1.

### The card's session

Its brief tells it everything:
- First it runs `lanes card claim <id>`, which records its `local_…` id (from `CLAUDE_CODE_HOST_SESSION_ID`) so **Open session** works.
- It does the current lane's work.
- It waits on its own card with `lanes wait --card <id> --since <cursor>` under Monitor, acting on each lane move, answer and comment.
- It keeps the status note, links, branch and attachments current, and stops at Shipped.

### The orchestrator, if you keep one

It runs `lanes wait --project ffft` for project-wide human events. It mainly triages `backlog_added`: read `payload.text`, `Read` each `attachments[].local_path`, then retitle it, ask a question, or leave it with a status note. It moves cards Backlog → Ready → Building when they're due to be built (`--start-agent` if the card's own auto-agent should build it); Hari's gates are Approve / Rework in Review, mockup Approve and questions. Log what you did with `lanes log <card> "…"`; that doesn't wake anyone, because it's actor=claude.

## API (for scripts)

Every route is under `/api` and speaks JSON. Requests count as `actor=claude` unless they send the header `X-Lanes-Actor: human`, which the web page does. `POST /backlog` is always human.

- `GET /health`
- `GET|POST /projects`
- `GET /cards?project=&lane=`
- `POST /cards`
- `GET|PATCH|DELETE /cards/:id` (`?html` adds `spec_html`)
- `POST /cards/:id/links` `{label,url}`
- `POST /cards/:id/comments` `{text}`
- `POST /cards/:id/attachments` (multipart)
- `GET /attachments/:id`
- `GET /cards/:id/brief` (markdown)
- `POST /cards/:id/claim` `{session}`
- `POST /cards/:id/request-session`
- `GET /projects/:key/playbook`
- `POST /cards/:id/questions` `{text, choices, default, kind: question|mockup}`
- `POST /questions/:id/answer` `{answer}` (a mockup takes "Approve" or "Rework: <comment>", from Hari only)
- `PATCH /cards/:id` also takes `{needs_hari: "yes"|"no"|null, needs_hari_reason}`; header `X-Lanes-Burst: <id>` marks a consolidation run's moves
- `POST /cards/:id/merge` `{into}`
- `POST /groups/:key/start`
- `GET /bursts?project=&state=`, `GET /bursts/:id` (with `blocker`: why it hasn't closed), `POST /bursts/:id/done` `{summary}`
- `POST /cards/:id/approve` (moves it to Approved; Hari, or actor=claude for a card that doesn't need him), `POST /cards/:id/rework` `{comment}` (Hari only)
- `POST /cards/:id/archive` `{reason}`, `POST /cards/:id/unarchive` (Hari only)
- `POST /projects/:key/shipped` `{build, sha}` (the TestFlight build hook)
- `POST /projects/:key/testflight/stage` `{build, stage, detail?, by?, upload?, error?}` (push status; after `processing`, Lanes polls App Store Connect)
- `GET /testflight/push?project=ffft` → `{current, history, median_upload_sec, build_lock, push_lock}`
- `GET /cards?project=&lane=&archived` (archived cards only with `archived`)
- `GET /build-lanes?project=`
- `POST /backlog`
- `POST /import`
- `GET /events?since=&project=&card=&kind=&actor=human&timeout=<s, max 120>` (long-poll)
- `GET /stream` (SSE)
