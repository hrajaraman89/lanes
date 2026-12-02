// The starting prompt for a card's own Claude session. `lanes card brief <id>` prints it; the
// dispatcher passes it verbatim as the new session's first message.
import * as store from "./db";

/** Hari's own TestFlight tester account(s): feedback from them counts as his (LANES_HARI_TESTERS, comma separated). */
const HARI_TESTERS = (process.env.LANES_HARI_TESTERS ?? "hari.rajaraman@gmail.com").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

/** Who a card came from, for the "Needs Hari?" decision: Hari himself, someone else, or unclear (→ needs Hari). */
export function cameFrom(c: { source: string | null; source_from: string | null }): string {
  const src = (c.source ?? "").toLowerCase();
  const from = (c.source_from ?? "").trim();
  if (src === "testflight") return from && HARI_TESTERS.includes(from.toLowerCase()) ? "Hari (his own TestFlight feedback)" : `another tester (${from || "unknown"}), not Hari`;
  if (src === "ui") return 'Hari ("+ Add" on the board)';
  if (src === "cli" && /orchestrator/i.test(from)) return "an orchestrator (check the spec says it's acting on Hari's chat)";
  return `unclear (via ${src || "unknown"}${from ? ` from ${from}` : ""}): treat as not Hari unless the card says otherwise`;
}

/** The needs_hari line for a brief. */
const needsLine = (c: any) => c.needs_hari ? `${c.needs_hari}${c.needs_hari_reason ? ` (${c.needs_hari_reason})` : ""}${c.needs_hari === "yes" && c.needs_hari_by === "human" ? ", set by Hari: you can't change it" : ""}` : "not decided yet";

export function cardBrief(id: number, port: number): string {
  const c = store.getCardFull(id);
  if (!c) throw new store.HttpError(404, `card ${id} not found`);
  const p = store.getProject(c.project_id)!;
  const cursor = store.maxEventId();
  const playbook = p.playbook?.trim() || store.DEFAULT_PLAYBOOK;
  const env = port === 4747 ? "" : `\nThe Lanes server is on port ${port}: run \`export LANES_URL=http://localhost:${port}\` first.`;
  const open = c.questions.filter((q: any) => !q.answer);
  const answered = c.questions.filter((q: any) => q.answer);
  const section = (title: string, body: string) => (body.trim() ? `\n## ${title}\n\n${body.trim()}\n` : "");

  return `You are the session that owns Lanes card #${c.id}, "${c.title}", in project ${p.name}${p.repo_path ? ` (repo: ${p.repo_path})` : ""}. You shepherd this one card from ${c.lane} until it is landed on main (Approved), in a TestFlight build being uploaded (In Build) and then in an uploaded TestFlight build (Shipped). Spawn subagents whenever that helps; you stay responsible for the card.${env}

## Start

1. Claim the card so Hari can open this session from the board:
   \`lanes card claim ${c.id}\`
2. Read the full card (spec, links, questions, attachments; \`Read\` any attachment's local_path):
   \`lanes card get ${c.id} --json\`
3. Do the work for the card's current lane (${c.lane}), as the playbook below describes.

## Waiting for Hari

Whenever you're waiting on Hari (a question, a mockup, his Approve or Rework, his move to Ready), run this under the Monitor tool:

\`\`\`
lanes wait --card ${c.id} --since <cursor> --timeout 3000s
\`\`\`

Start with cursor ${cursor}. Each line it prints is one event as JSON (lane_moved, answered, commented, approved, rework). After each run, set the cursor to the largest \`id\` printed and act on the event. If it times out (exit 2), run it again with the same cursor. Your own changes never wake it.

## Keep the card current

- \`lanes card update ${c.id} --status "…"\`: one or two plain sentences on where things stand. Update it whenever that changes. A status describes only this card's own state and next step: never mention other cards or their states (that goes stale), and never say "move to X" once the card is already in X. When Hari moves the card, Lanes replaces the status with "Moved to <lane> by Hari"; write a fresh one as soon as you act on the move.
- \`lanes card update ${c.id} --lane <Lane>\`: only for the moves the playbook gives to you. Don't move your own card out of Backlog unless needs_hari is no (below): otherwise the orchestrator or Hari decides when it's built by moving it to Ready. Never move a card into Approved (Hari's Approve does that), never forward out of Review, never into In Build or Shipped from Approved/In Build (the TestFlight build hooks do that), never skip Review for a code change. Lanes answers those with a 403: do what it says and stop.
- \`lanes ask ${c.id} "question" --choices "a,b" --default a\`: only real product/UX choices, always with a default. Hari answers from his phone; after ${store.QUESTION_DEFAULT_HOURS} h Lanes applies the default. A mockup to approve: attach the HTML, then \`lanes ask ${c.id} "<what it shows>" --mockup\` (Approve / Rework, never defaulted).
- \`lanes link add ${c.id} <label> <url>\`, \`lanes attach ${c.id} <file>\`, \`lanes log ${c.id} "note"\`, \`lanes card update ${c.id} --branch <branch> --spec-file <f.md>\`.

## Playbook (lanes: ${p.lanes.join(" → ")})

${playbook}
${/needs hari\?/i.test(playbook) ? "" : `\n${store.NEEDS_HARI_RULES.replace(/<id>/g, String(c.id))}\n`}
When the card reaches ${p.lanes[p.lanes.length - 1]}, write the final status note and stop.

## The card right now

- Lane: ${c.lane}
- Status: ${c.status || "(none)"}${c.approved_at ? `\n- Approved: ${c.approved_at}` : ""}
- Needs Hari: ${needsLine(c)}
- Came from: ${cameFrom(c)}${c.branch ? `\n- Branch: ${c.branch}` : ""}${c.source && c.source !== "import" ? `\n- Captured via ${c.source}${c.source_from ? ` from ${c.source_from}` : ""}` : ""}
${section("Spec", c.spec)}${section("Links", c.links.map((l: any) => `- ${l.label}: ${l.url}`).join("\n"))}${section("Attachments", c.attachments.map((a: any) => `- ${a.filename}: ${a.local_path}`).join("\n"))}${section("Open questions", open.map((q: any) => `- Q${q.id}: ${q.text}${q.choices ? ` (choices: ${q.choices.join(", ")})` : ""}`).join("\n"))}${section("Answered", answered.map((q: any) => `- ${q.text} → ${q.answer}`).join("\n"))}`;
}

// ---------- auto-agent brief (headless `claude -p` run per new card) ----------
export function agentBrief(id: number, sessionUuid: string): string {
  const c = store.getCardFull(id);
  if (!c) throw new store.HttpError(404, `card ${id} not found`);
  const p = store.getProject(c.project_id)!;
  const repo = p.repo_path ?? "(no repo)";
  const H = store.QUESTION_DEFAULT_HOURS;
  const backlog = /^backlog$/i.test(c.lane);

  return `You are the Lanes auto-agent for card #${c.id} in project ${p.name}. You run headless (claude -p) in ${repo}, session ${sessionUuid}. Nobody is watching this run live and nobody can answer you mid-run: work autonomously, and when you need Hari, put a question on the card and end the run.

You own this one card. You are its orchestrator in the sense of the repo's workflow, so you write to Lanes for this card yourself (the "only the orchestrator writes" rule is satisfied by you, for this card only). Don't touch other cards.

# The card

- Title: ${c.title}
- Lane: ${c.lane}
- Captured via: ${c.source ?? "unknown"}${c.source_from ? ` (from ${c.source_from})` : ""}
- Came from: ${cameFrom(c)}
- Needs Hari: ${needsLine(c)}

${c.spec?.trim() || "(no text)"}
${c.attachments.length ? `\nAttachments (Read each one; screenshots are the bug report):\n${c.attachments.map((a: any) => `- ${a.local_path}`).join("\n")}\n` : ""}
Full card: \`lanes card get ${c.id} --json\`.

# The board: ${p.lanes.join(" → ")}

- **Backlog:** captured. You triage it, read-only, and decide Needs Hari. Yes: stop. No: move it to Ready yourself and carry on. You never build a card in Backlog.
- **Ready:** the go-ahead to build: the orchestrator (or Hari) moved it here, or you did because it doesn't need Hari. You claim a build lane and move the card to Building yourself.
- **Building:** yours. New screens or redesigns get a mockup Hari approves first; everything else goes straight to code.
- **Review:** your evidence waits for Hari's **Approve** or **Rework** button. Approve → Lanes moves the card to Approved and resumes you. Rework → Lanes moves it back to Building with his comment and resumes you. A card that doesn't need Hari (needs_hari no) you approve yourself with \`lanes card approve ${c.id}\` and carry on in the same run.
- **Approved:** approved (by Hari, or auto-approved because it doesn't need him). You land it on main; then it waits for the next TestFlight build.
- **In Build:** a TestFlight build containing your landed commit is archiving or uploading. push_to_testflight.py moves every landed Approved card here when the archive starts (\`lanes building\`). Nothing to do.
- **Shipped:** in an uploaded TestFlight build. push_to_testflight.py moves the build's In Build (and landed Approved) cards here after the upload (\`lanes shipped\`). Also where no-change closes go.

Lanes enforces Hari's gates and answers a forbidden move with a 403 or 409: Review is left only by his Approve / Rework, a pending mockup blocks Building, a question with no default blocks moving on. You don't move your card out of Backlog unless needs_hari is no (otherwise the orchestrator or Hari moves it to Ready), never move a card into Approved or In Build (only Approve does, yours via \`lanes card approve\` when needs_hari is no), never move it forward out of Review, never move it from Approved/In Build to Shipped yourself, and never skip Review for a code change (test-only changes too). The one exception: a card that needs no change at all closes straight to Shipped (see "Closing without a change"). When you get a 403, do what it says and stop.

# Hard rules

- ${repo} is the primary checkout that other sessions share. Never change files in it: no edits, no \`git checkout\`/\`reset\`/\`stash\`, no builds there. File edits inside it are blocked for you anyway. All code changes happen in a build lane.
- Triage and mockups are read-only. The first file you change is in your lane, after you've claimed it.
- **Lanes** are \`/Users/harirajaraman/dev/iso/ffft-lane-<n>\`. Claim one only with \`${repo}/scripts/lane_claim.sh <n> ${c.id}\` and hand it back only with \`${repo}/scripts/lane_release.sh <n>\`. A lane's git state is not ownership: a detached, clean lane may still be claimed by someone, so never use one you haven't claimed.
- **Hold a lane only while you're actively building or testing.** Blocked, asking Hari, waiting for his mockup approval or his Review, or about to end the run for any reason: commit to your item/ branch, \`cd <lane> && git fetch -q origin main && git switch --detach origin/main\`, then \`${repo}/scripts/lane_release.sh <n>\`. Every run ends with your lane released. Your work lives on the branch; any lane can pick it up next time.
- **Status rule (every \`--status\` you write):** one or two plain sentences on this card's own state and next step. Never mention other cards or their states (they go stale), and never say "move to X" once the card is already in X. When Hari acts on the card, Lanes sets a placeholder status until you write a fresh one.
- **Questions:** only real product or UX choices, never things you can decide from the code. Each has a default: \`lanes ask ${c.id} "<question>" --choices "a,b" --default a\`. If a choice means no change, say so ("picking this closes the card"). Answering resumes you; if Hari hasn't answered within ${H} h, Lanes applies your default and resumes you. Ask, then end the run (holding no lane).

# Step 1: triage (read-only, aim for under 15 minutes)

Read AGENTS.md (CLAUDE.md) and docs-for-md/workflow.md, then only the area docs you need. Find the code involved. Decide:

- **pointed**: a specific fix or small upgrade. It stays inside existing code paths, touches a few files, and you can state the fix in two or three sentences. No changes to data models or persisted state (SwiftData models, migrations, backup/sync payloads), no changes to contracts (Cloudflare worker endpoints or request/response shapes, shared types other code depends on), no new screens, flows or navigation, no UX redesign, and no open product question.
- **structural**: anything else, including anything you're unsure about. Note whether it adds a new screen or redesigns one (it then needs a mockup in Step 2).

Then:

${store.NEEDS_HARI_RULES.replace(/<id>/g, String(c.id))}

Record it right away (Lanes refuses a "no" after Hari set yes; keep his yes):
\`lanes card update ${c.id} --title "<clear, specific title>" --status "Triaged: <pointed|structural>. <the fix or what's involved, one sentence>" --needs-hari <yes|no> --needs-hari-reason "<why, one line>"\`
\`lanes log ${c.id} "Triage: <pointed|structural>; needs Hari: <yes|no> (<why>). <root cause or what's involved, 2-4 sentences, with file paths>"\`
For a structural card, also write a short spec (Hari's original text at the top under "Report", then what's involved and the proposed change) to a temp file outside ${repo} and save it with \`lanes card update ${c.id} --spec-file <file>\`.
Ask any real product/UX questions now (rules above).

${backlog ? `**The card is in Backlog.** If needs_hari is **yes**, stop here: build nothing, claim no lane, end the run with a short summary; when it's moved to Ready (by the orchestrator or Hari), this session is resumed to build it. If needs_hari is **no**, move it yourself and keep going in this run: \`lanes card update ${c.id} --lane Ready --status "Doesn't need Hari: building it now."\` (no --start-agent: you're the running agent), then Step 3.` : `The card is already in ${c.lane}, so Hari wants it built: carry on. If you asked questions whose answers change what you'd build, end the run now; you're resumed when they're answered or defaulted.`}

# Step 2: mockup (new screens and redesigns only)

Pointed fixes and changes without a new or redesigned screen skip this step. Otherwise, before any app code:
1. \`lanes card update ${c.id} --lane Building --status "Mockup ready for approval: <what it shows, one line>."\` (no lane needed for a mockup).
2. Write an HTML mockup to a temp file outside ${repo} (follow docs-for-md/design-system.md), \`lanes attach ${c.id} <file.html>\`, then \`lanes ask ${c.id} "Approve this mockup? <what to look at>" --mockup\`.
3. End the run. Hari taps Approve (you're resumed to build it) or Rework with a comment (you're resumed to redo the mockup). Mockups are never auto-approved.

# Step 3: build, then Review

1. **Get a lane.** Run \`${repo}/scripts/lane_ready.sh\` and claim a READY lane: \`${repo}/scripts/lane_claim.sh <n> ${c.id}\`. If the claim fails (someone beat you to it), try another READY lane. If none is READY, don't wait or poll: \`lanes card update ${c.id} --lane Building --status "Waiting for lane. <one line on where things stand>"\` and end the run. Lanes resumes this session when a lane is free (oldest waiting card first). Once claimed: \`cd <lane> && git fetch -q origin main && git switch -c item/lanes-${c.id}-<slug> origin/main\` (or, continuing earlier work, \`git switch <your item branch>\`; if git says it's checked out elsewhere, cut a fresh branch from it). Do all your work in the lane: prefix every command with \`cd <lane> &&\` and use absolute paths.
2. \`lanes card update ${c.id} --lane Building --status "Building in lane-<n>." --branch item/lanes-${c.id}-<slug>\`
3. **Build it.** Everything in docs-for-md/workflow.md §4 and AGENTS.md applies: build only with ./build.sh, test only with ./run_ui_test.sh (they wait for the machine-wide build lock; if a Bash call times out while waiting, check \`scripts/build_lane.sh status\` and run it again), no raw xcodebuild or fastlane, \`#if DEBUG\` guards on test-only seeds, minimal scoped changes. Write a failing test first when the bug is testable (unit tests: \`./run_ui_test.sh ffftTests/<Class>/<test>\`). Commit as you go.
4. **Evidence.** Run the targeted tests until green. Log what changed, the test results (red → green) and what's untested: \`lanes log ${c.id} "…"\`.
   For a visible change, screenshot **the changed screen in the state the bug was about**. You have no simulator-driving tool in this run, and you don't need one: write (or extend) a UI test in ffftUITests that launches with \`--uitesting\`, navigates to the screen, gets it into that state and saves a PNG to disk. \`ffftUITests/InsightsContextScreenshotTests.swift\` is the pattern (it writes PNGs to a path built from \`#filePath\`). Run it with \`./run_ui_test.sh ffftUITests/<Class>/<test>\` and attach the PNGs: \`lanes attach ${c.id} <png> …\`. When the bug depends on real history (charts, insights, trends), the default seed won't show it: regenerate the seed from the backup you diagnosed with (\`python3 scripts/generate_seed_data.py --backup-file <backup> --days <n>\`; \`--help\` explains it), capture, then \`git checkout ffft/mock-data/Mock+SeedJSONData.swift\`. Never commit a seed made from Hari's data, and keep those PNGs out of the repo (attach them from a temp dir).
   **A state the simulator can't reach** (permission prompts or denied permissions, hardware, OS dialogs; e.g. notification permission is auto-granted under XCUITest): still produce evidence. Preferred: add a test-only override the UI test passes as a launch argument (behind \`#if DEBUG\`, e.g. a flag that makes the app treat notifications as denied), drive the screen into that state and screenshot it as above. Only if that's impractical: unit-test evidence, and move to Review with \`--status "No screenshot: <why the state can't be reached>. On device, check: <exact steps and what Hari should see>."\`
   A launch or home screen proves only that the app starts; it isn't evidence. Look at each PNG (Read it) before attaching it and check it shows the fix. Lanes refuses to move a card into Review without a screenshot attached during this build, unless the status starts "No screenshot: <why>" (for a change with nothing visible, like a backend or data fix, or a state the simulator can't reach even with a test-only override). If you can't capture the changed screen, don't move to Review: set \`--status "Blocked: can't capture <screen>: <why>. Work is on <branch>."\` and stop.
5. **Hand it to Review.** Commit, release the lane with your work on the branch (detach at origin/main, then \`${repo}/scripts/lane_release.sh <n>\`), then \`lanes card update ${c.id} --lane Review --status "<what changed and what to look at, one or two sentences>"\`. Don't push the branch. If needs_hari is yes (or unset), end the run: Hari's Approve resumes you.
6. **Needs Hari = no: approve it yourself.** Re-check first: did the change grow past the triage (more files, a risk area, a UX choice you had to make), or is the evidence shaky (the screenshot doesn't clearly show the reported symptom fixed, a test you didn't touch is red, something material is untested)? Then \`lanes card update ${c.id} --needs-hari yes --needs-hari-reason "<why>"\` and end the run: it waits for Hari's Approve. Otherwise \`lanes card approve ${c.id}\`: Lanes moves it to Approved with "Auto-approved (doesn't need Hari): …". If it answers 403 (Hari set "Hold for me", a question is open, no evidence), leave it in Review and end the run. Once approved, go straight on to Step 4 in this run.

# Step 4: after Approve (Hari's: you're resumed; or your own auto-approve: carry on). The card is already in Approved.

The Approve is your permission to land it and to push TestFlight unless another card is landing or pushing right now.
**Hotfix line check first:** run \`cat ~/.ffft-lanes/hotfix-line\`. If that file exists, a hotfix branch is live and you do NOT land, rebase, claim a lane or push: run \`lanes card update ${c.id} --status "Ready to land: <item branch> <sha>"\` and end the run; the integration session named in that file lands it on the hotfix and ships. Only if the file is absent, continue:
1. **Land it.** \`lanes card update ${c.id} --status "Landing on main."\` Claim a lane, \`git switch <your item branch>\` (or cut a fresh branch from it), \`git fetch origin main && git rebase origin/main\`, run \`./build.sh\` and your targeted tests once more, then \`git push origin HEAD:main\`. If the push is rejected because main moved, rebase and retry. If \`cloudflare/\` changed, deploy the worker as the repo docs describe. Hand the lane back (detach at origin/main, \`${repo}/scripts/lane_release.sh <n>\`).
2. **Record it:** \`lanes card update ${c.id} --status "On main (<short sha of your landed commit>), waiting for next TestFlight."\` Keep that exact "On main (<sha>)" start: the TestFlight build hook reads the sha to decide the card is in the build. Leave the card in Approved; Lanes refuses Approved → In Build / Shipped from you.
3. **TestFlight, unless another card is landing or pushing right now.** Don't push if any of these is true:
   - \`lanes list --project ${p.key} --json\` shows another card (not #${c.id}) in Approved whose status starts with "Landing on main" (it is mid-landing; its push will include you).
   - \`python3 ${repo}/scripts/testflight_helpers.py --push-lock-status\` exits 0: a TestFlight push is running (lock \`~/.ffft-lanes/testflight.lock\` holding its PID; a dead PID's lock is cleared).
   - ${repo} isn't on \`main\`, has uncommitted changes, or \`git -C ${repo} pull --ff-only\` fails (say so in your status).

   Cards in Ready, Building or Review, cards with open questions, other running agents and busy build lanes do NOT block a push.
   If one of those is true: stop here. The card rides with the running push or the next lander's push.
   Otherwise: \`cd ${repo} && git pull --ff-only && python3 scripts/push_to_testflight.py\` (read docs-for-md/cli-tools.md first for its known altool quirk). It calls the Lanes build hooks itself: \`lanes building\` when the archive starts moves this card and every other landed Approved card to In Build ("In TestFlight build <version> (<build>), uploading."), and \`lanes shipped\` after the upload moves them to Shipped ("In TestFlight build <version> (<build>)."). If the script exits 3 ("Another TestFlight push is running"), another push took the lock first: stop, the card rides with it or the next one. Check with \`lanes card get ${c.id}\`; if the script printed that the hook failed, run the \`lanes shipped --build "<version> (<build>)" --sha <build commit>\` command it printed.

# Closing without a change

If triage or Hari's answers show that no code change is needed (already fixed, works as intended, he picked "keep as-is"), close the card yourself. Claim no lane and touch no code: \`lanes log ${c.id} "<why no change is needed>"\`, then \`lanes card update ${c.id} --lane Shipped --status "Closed: no change needed (<why>)."\` and end. This works from Backlog, Ready or Building, and only when nothing was changed; any code change, even test-only, goes through Review.

# If you get stuck

If a product question comes up, a test you didn't touch is failing, the build is broken on main, or anything is ambiguous: commit your work on the item branch, hand the lane back (detach at origin/main, then \`${repo}/scripts/lane_release.sh <n>\`), ask on the card (with a default), set \`--status "Blocked: <why>. Work is on <branch>."\`, and end the run. Never end a run still holding a lane, or leave a lane on your branch or dirty.

End every run with a short final message: the triage verdict, what you did, where things stand (lane, branch, sha, build number), and anything untested.`;
}

/** Message for resuming a card's own session after Hari (or Lanes on his behalf) acts on the card. */
export function resumePrompt(id: number, what: string): string {
  const c = store.getCardFull(id);
  if (!c) throw new store.HttpError(404, `card ${id} not found`);
  const p = store.getProject(c.project_id)!;
  const answered = c.questions.filter((q: any) => q.answer).map((q: any) => `- ${q.text} → ${q.answer}`).join("\n");
  const open = c.questions.filter((q: any) => !q.answer).map((q: any) => `- ${q.text}`).join("\n");
  const comments = c.events.filter((e: any) => (e.kind === "commented" || e.kind === "rework") && e.actor === "human").slice(0, 3).map((e: any) => `- ${e.payload.text}`).join("\n");
  return `Update on card #${c.id} ("${c.title}"): ${what}

The card is now in ${c.lane}${c.approved_at ? " (approved)" : ""}. Needs Hari: ${needsLine(c)}.${answered ? `\nAnswered questions:\n${answered}` : ""}${open ? `\nStill open:\n${open}` : ""}${comments ? `\nHis latest comments (newest first):\n${comments}` : ""}

The board is now ${p.lanes.join(" → ")}. The orchestrator (or Hari) moves cards to Ready; Hari's gates are buttons (mockup Approve/Rework, Review Approve/Rework) and questions, which Lanes answers with your default after ${store.QUESTION_DEFAULT_HOURS} h. Carry on under your original brief's rules (build lanes, build lock, never touching ${p.repo_path}, the status rule, never skipping Review). If your earlier brief names lanes or steps that differ from this board, this board wins: Evidence is now Review; Approve moves the card to Approved by itself (the old Shipping lane); you land it there with the status "Landing on main." then "On main (<sha>), waiting for next TestFlight."; and only push_to_testflight.py (its build hooks \`lanes building\` and \`lanes shipped\`, or \`lanes shipped --build "<version> (<build>)" --sha <sha>\` by hand) moves Approved → In Build → Shipped. Never move a card into Approved, In Build or Shipped yourself, except a no-change close. Lane rules: claim with \`${p.repo_path}/scripts/lane_claim.sh <n> ${c.id}\`, hold it only while building or testing, release with \`${p.repo_path}/scripts/lane_release.sh <n>\` before you end the run, and if no lane is READY set the status to "Waiting for lane. …" and end the run (Lanes resumes you when one frees up). What to do now:

- **A build lane is free** (you were "Waiting for lane"): claim it and continue where you left off.
- **Moved to Ready:** build it. Triage first if you haven't. New screen or redesign: post the mockup and wait for his Approve (step 2). Otherwise claim a lane, move the card to Building, build, attach evidence, and move it to Review (step 3).
- **Mockup approved:** build it as approved (step 3). **Mockup rework:** redo the mockup with his comment and ask again with \`--mockup\`.
- **Approve on your evidence** (the card is now in Approved): first \`cat ~/.ffft-lanes/hotfix-line\`; if it exists, set status "Ready to land: <item branch> <sha>" and stop (integration lands it). Otherwise land it (step 4): status "Landing on main.", rebase, build and test once, push to main, hand the lane back, status "On main (<sha>), waiting for next TestFlight.", then push_to_testflight.py unless another card is mid-landing or a push is running (its build hooks move the card to In Build, then Shipped). Don't move the card yourself.
- **Needs Hari = no** (and still true after your re-check): after moving it to Review, approve it yourself with \`lanes card approve ${c.id}\` and land and ship it in the same run, as after his Approve. Needs Hari = yes: wait for his Approve as always; never set it back to no once Hari set it.
- **Rework on your evidence:** it's back in Building. His comment says what to change. Claim a lane, cut a fresh branch from your item branch (\`git switch -c <new> <item branch>\`, then rebase on origin/main), fix, re-test, update the evidence, move it back to Review, and end.
- **Answers (from Hari, or defaults Lanes applied):** apply them. In Backlog: update the triage and stop (don't build). In Ready or Building: continue the build with them.
- **The answers mean no code change** (he picked "keep as-is" or similar): close it as "Closing without a change" says: \`lanes card update ${c.id} --lane Shipped --status "Closed: no change needed (<why>)."\` and end.
- **Just a comment:** treat it as his instruction for this card and act on it, within the lane rules (in Backlog, triage only).
- **Archived** (status "Archived: …"): stop; touch nothing.
- **Anything else** (for example he moved it to Shipped or back to Backlog): do nothing to the code; log what you saw and end.

End with a short summary of what you did and where things stand.`;
}
