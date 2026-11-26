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
| `LANES_MDNS_NAME` | `lanes` | Bonjour name to advertise (`lanes` → `lanes.local`); empty disables it |

`bun run dev` restarts on file changes.

## Phone access

1. Mac and phone on the same Wi-Fi.
2. Open **http://lanes.local:4747** in Safari. The server advertises that name over Bonjour using macOS's built-in `dns-sd`. It points at the Mac's current Wi-Fi IP and re-registers within 30 seconds if the IP changes, so the URL keeps working after a DHCP renewal or a network switch. The raw IP URL also works. So does the Mac's own `<hostname>.local`. The first time, macOS may ask whether `bun` may accept incoming connections; allow it.
3. Share → Add to Home Screen gives it an app icon.

On a phone you see one lane at a time. Tap a lane pill or swipe left/right on the board to switch. Desktop widths (900px and up) show the lanes as columns, and you can drag cards between them. "Project links" under the lane pills holds the project's own artifacts and sessions.

Tap a card to open it. The card page shows, in order:
- open questions, with choice buttons or an answer box
- the "Move to" buttons and the "Move to <next> →" shortcut
- links and images
- the rendered spec or note
- activity, with a comment box

The page follows the system light/dark setting and updates live over SSE (the dot in the top right turns green when connected). The newest or most recently moved cards are at the top of each lane.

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

lanes card create --project P --title T [--lane L] [--spec-file f.md | --spec TEXT]
                  [--session local_x] [--status TEXT] [--json]
lanes card update <id> [--lane L] [--status TEXT] [--session ID] [--title T] [--branch B]
                  [--spec-file f.md | --spec TEXT] [--json]
lanes card get <id> [--json]          # --json includes links, questions, attachments, events, lanes
lanes list [--project P] [--lane L] [--json]

lanes backlog add "text" [--image f.png ...] [--project P] [--from WHO]
lanes attach <card> <file> [file ...] # e.g. a screenshot as evidence
lanes link add <card> <label> <url>   # http(s):// or claude:// only
lanes ask <card> "question" [--choices a,b,c]
lanes log <card> "note"               # shows in the card's activity

lanes import <file.json>              # also: lanes --import <file.json>

lanes wait [--project P] [--since EVENT_ID] [--timeout 3000s]
```

`--spec-file -` reads the spec from stdin. `--image` takes several files (`--image a.png b.png`) or can repeat. Lane names are case-insensitive but must be one of the project's lanes. Default lanes: **Backlog, Spec, Design, Decisions, Building, Evidence, Approved, Shipped**. Change them per project with `lanes project add ffft --lanes "Backlog,Spec,Building,Done"`.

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
 "payload":{"from":"Spec","to":"Design","title":"Rest timer survives backgrounding"},
 "created_at":"…","project":"Iso Lift","project_key":"ffft",
 "card":{"id":1,"key":"focus-mode","title":"…","lane":"Design","project_key":"ffft","session_id":"local_…","branch":"…","status":"…","open_questions":2}}
```

Event kinds and payloads:

| kind | payload |
|---|---|
| `lane_moved` | `{from, to}` |
| `answered` | `{question_id, question, answer}` |
| `commented` | `{text}` |
| `backlog_added` | `{title, text, source, from, attachments:[{id, filename, mime, url, local_path}]}` |
| `updated` | `{changed fields}` |
| `attached` | `{files}` |

The cursor is the event id. Pass the largest `id` you printed as `--since` on the next run and nothing is ever skipped. Without `--since`, it pins the cursor to the server's latest event id when it first connects. If the server is down or restarts, `wait` retries with backoff (logging to stderr) and resumes from the same cursor.

## Backlog API (for feeders like email-to-backlog)

`POST /api/backlog` with the token if one is set. Either `multipart/form-data`:

| field | |
|---|---|
| `text` | Note; the first line becomes the title |
| `project` | Key or name; optional, defaults to `LANES_DEFAULT_PROJECT` or the oldest project |
| `source` | `ui` \| `email` \| `cli` (anything else is kept as given; default `api`) |
| `from` | Who sent it; shown on the card |
| any file fields | Stored under `data/attachments/<card>/` |

…or JSON `{text, project, source, from}` for text only. Returns the created card (with `attachments`) as 201.

```bash
curl -F text='Add dips to the library' -F source=email -F from=someone@example.com \
     -F project=ffft -F files=@photo.jpg http://localhost:4747/api/backlog
```

## How a Claude orchestrator uses this

1. **Create a card per piece of work**, with the spec and the session doing it:
   ```bash
   lanes card create --project ffft --title "Rest timer survives backgrounding" \
     --lane Spec --spec-file spec.md --session local_3b217c55-… --json
   ```
   Write the desktop `local_…` id (that's what makes "Open session" work). Add the CLI UUID too if you have it, space-separated: `--session "local_… 0cbc61b1-…"`.
2. **Keep it current** as work moves:
   - `lanes card update 12 --status "Build green; screenshots next" --branch item/x`
   - `lanes link add 12 Evidence https://claude.ai/artifact/…`
   - `lanes attach 12 shot.png`
   - `lanes card update 12 --lane Evidence`
3. **Ask instead of blocking in chat:** `lanes ask 12 "Live Activity or notification?" --choices "Live Activity,Notification"`. Hari answers from the phone.
4. **Wait for Hari under the Monitor tool**, keeping a cursor:
   ```bash
   lanes wait --project ffft --since "$CURSOR" --timeout 3000s
   ```
   Each stdout line is one event and wakes the session. Save the last `id` as the new cursor (in a file or in context) and start the next `wait` with it.
5. **Act on the event.** A few examples:
   - `backlog_added`: triage it. Read `payload.text`, `Read` each `attachments[].local_path`, then move it to Spec (or ask a question), or leave it in Backlog with a status note.
   - `lane_moved` to **Approved**: tell the card's session (`card.session_id`) to land the work.
   - `lane_moved` back to **Building**: read the latest comment and send it back for changes.
   - `answered`: forward the answer to the session that asked.
   - `commented`: treat it as an instruction from Hari for that card.

   Log what you did with `lanes log <card> "…"`; that doesn't wake you, because it's actor=claude.

## API (for scripts)

Every route is under `/api` and speaks JSON. Requests count as `actor=claude` unless they send the header `X-Lanes-Actor: human`, which the web page does. `POST /backlog` is always human.

- `GET /health`
- `GET|POST /projects`
- `GET /cards?project=&lane=`
- `POST /cards`
- `GET|PATCH|DELETE /cards/:id` (`?html` adds `spec_html`)
- `POST /cards/:id/links` `{label,url}`
- `POST /cards/:id/questions` `{text,choices}`
- `POST /cards/:id/comments` `{text}`
- `POST /cards/:id/attachments` (multipart)
- `GET /attachments/:id`
- `POST /questions/:id/answer` `{answer}`
- `POST /backlog`
- `POST /import`
- `GET /events?since=&project=&actor=human&timeout=<s, max 120>` (long-poll)
- `GET /stream` (SSE)
