# Lanes

A small local board for tracking work that Claude Code sessions do. Each project gets a row of lanes; each card holds a spec, status note, links (usually claude.ai artifacts), open questions and an activity log. You move cards and answer questions from the web page (phone or desktop); Claude sessions read and write through the `lanes` command and block on `lanes wait` until you act.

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
  phone: http://192.168.1.86:4747
```

Data lives in `data/lanes.db` (git-ignored). Environment variables:

| Var | Default | |
|---|---|---|
| `LANES_PORT` | `4747` | |
| `LANES_HOST` | `0.0.0.0` | Set `127.0.0.1` to keep it off the LAN |
| `LANES_DB` | `./data/lanes.db` | |
| `LANES_TOKEN` | unset | Optional shared token, see Security |

`bun run dev` restarts on file changes.

## Phone access

1. Mac and phone on the same Wi-Fi.
2. Open the `phone:` URL the server printed in Safari. The first time, macOS may ask whether `bun` may accept incoming connections; allow it.
3. Share → Add to Home Screen gives it an app icon.

On a phone you see one lane at a time. Tap a lane pill or swipe left/right on the board to switch. Desktop widths show the lanes as columns, and you can drag cards between them. Tap a card to open it: open questions come first with choice buttons or an answer box, then the "Move to" buttons and the "Move to <next> →" shortcut, then links, the rendered spec, and activity with a comment box. The page follows the system light/dark setting and updates live over SSE (the dot in the top right turns green when connected).

**Open session.** If a card's `session_id` contains a desktop `local_…` id, the button opens `claude://code/continue?session=local_…`, which jumps the Claude desktop app straight to that Code session. A CLI session UUID can't be opened this way (the app rejects it). Those cards get "Open Claude" (`claude://code/needs-input`) plus "Copy id". `claude://` links only do something on the Mac running the Claude app, not on the phone.

## Security

No auth by default. **Never expose this server to the internet** (no port forwarding, no tunnels): anyone who can reach it can read and change everything.

To require a shared token on the LAN, start with `LANES_TOKEN=some-long-string bun run start`. The page asks for it once and keeps it in localStorage. The command sends it from `LANES_TOKEN` in its environment. Static files are always served; every `/api/*` call needs `Authorization: Bearer <token>` (or `?token=` for the SSE stream).

## The `lanes` command

Install once (puts `lanes` in `~/.bun/bin`):

```bash
cd ~/dev/lanes && bun link
```

It talks to `LANES_URL` (default `http://localhost:4747`). Every write it makes is recorded with `actor=claude`. Card ids are plain integers. `--project` takes a name or id; creating a card in an unknown project creates the project with the default lanes.

```
lanes project add <name> [--repo PATH] [--lanes A,B,C]    # create, or update repo/lanes
lanes project list [--json]

lanes card create --project P --title T [--lane L] [--spec-file f.md | --spec TEXT]
                  [--session local_x] [--status TEXT] [--json]
lanes card update <id> [--lane L] [--status TEXT] [--session ID] [--title T]
                  [--spec-file f.md | --spec TEXT] [--json]
lanes card get <id> [--json]          # --json includes links, questions, events, lanes
lanes list [--project P] [--lane L] [--json]

lanes link add <card> <label> <url>   # http(s):// or claude:// only
lanes ask <card> "question" [--choices a,b,c]
lanes log <card> "note"               # shows in the card's activity

lanes wait [--project P] [--since EVENT_ID] [--timeout 3000s]
```

`--spec-file -` reads the spec from stdin. Lane names are case-insensitive but must be one of the project's lanes. Default lanes: Inbox, Spec, Design, Decisions, Building, Evidence, Approved, Shipped. Change them per project with `lanes project add ffft --lanes "Inbox,Spec,Building,Done"`.

### `lanes wait`

Blocks until a **human** event (lane move, answer, comment, or a human edit) arrives with an id greater than `--since`, prints every pending one as a JSON line, and exits 0. It exits 2 on timeout. Claude-made changes never wake it.

```json
{"id":11,"card_id":1,"kind":"lane_moved","actor":"human",
 "payload":{"from":"Spec","to":"Design","title":"Rest timer survives backgrounding"},
 "created_at":"…","project":"ffft",
 "card":{"id":1,"title":"…","lane":"Design","project":"ffft","session_id":"local_…","status":"…","open_questions":2}}
```

Event kinds and payloads:
- `lane_moved` `{from, to}`
- `answered` `{question_id, question, answer}`
- `commented` `{text}`
- `updated` `{changed fields}`

The cursor is the event id. Pass the largest `id` you printed as `--since` on the next run and nothing is ever skipped. Without `--since`, it pins the cursor to the server's latest event id when it first connects. If the server is down or restarts, `wait` retries with backoff (logging to stderr) and resumes from the same cursor.

## How a Claude orchestrator uses this

1. **Create a card per piece of work**, with the spec and the session doing it:
   ```bash
   lanes card create --project ffft --title "Rest timer survives backgrounding" \
     --lane Spec --spec-file spec.md --session local_3b217c55-… --json
   ```
   Write the desktop `local_…` id (that's what makes "Open session" work). Add the CLI UUID too if you have it, space-separated: `--session "local_… 0cbc61b1-…"`.
2. **Keep it current** as work moves: `lanes card update 12 --status "Build green; screenshots next"`, `lanes link add 12 Evidence https://claude.ai/artifact/…`, `lanes card update 12 --lane Evidence`.
3. **Ask instead of blocking in chat:** `lanes ask 12 "Live Activity or notification?" --choices "Live Activity,Notification"`. Hari answers from the phone.
4. **Wait for Hari under the Monitor tool**, keeping a cursor:
   ```bash
   lanes wait --project ffft --since "$CURSOR" --timeout 3000s
   ```
   Each stdout line is one event and wakes the session. Save the last `id` as the new cursor (in a file or in context) and start the next `wait` with it.
5. **Act on the event.** A few examples:
   - `lane_moved` to **Approved**: tell the card's session (`card.session_id`) to land the work.
   - `lane_moved` back to **Building**: read the latest comment and send it back for changes.
   - `answered`: forward the answer to the session that asked.
   - `commented`: treat it as an instruction from Hari for that card.

   Log what you did with `lanes log <card> "…"`; that doesn't wake you, because it's actor=claude.

## API (for scripts)

Every route is under `/api` and speaks JSON. Requests count as `actor=claude` unless they send the header `X-Lanes-Actor: human`, which the web page does.

`GET /health` · `GET|POST /projects` · `GET /cards?project=&lane=` · `POST /cards` · `GET|PATCH|DELETE /cards/:id` (`?html` adds `spec_html`) · `POST /cards/:id/links` `{label,url}` · `POST /cards/:id/questions` `{text,choices}` · `POST /cards/:id/comments` `{text}` · `POST /questions/:id/answer` `{answer}` · `GET /events?since=&project=&actor=human&timeout=<s, max 120>` (long-poll) · `GET /stream` (SSE).
