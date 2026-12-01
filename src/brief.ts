// The starting prompt for a card's own Claude session. `lanes card brief <id>` prints it; the
// dispatcher passes it verbatim as the new session's first message.
import * as store from "./db";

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

  return `You are the session that owns Lanes card #${c.id}, "${c.title}", in project ${p.name}${p.repo_path ? ` (repo: ${p.repo_path})` : ""}. You shepherd this one card from ${c.lane} all the way to Shipped. Spawn subagents whenever that helps; you stay responsible for the card.${env}

## Start

1. Claim the card so Hari can open this session from the board:
   \`lanes card claim ${c.id}\`
2. Read the full card (spec, links, questions, attachments; \`Read\` any attachment's local_path):
   \`lanes card get ${c.id} --json\`
3. Do the work for the card's current lane (${c.lane}), as the playbook below describes.

## Waiting for Hari

Whenever you're waiting on Hari (a question, a review, a lane move he makes), run this under the Monitor tool:

\`\`\`
lanes wait --card ${c.id} --since <cursor> --timeout 3000s
\`\`\`

Start with cursor ${cursor}. Each line it prints is one event as JSON (lane_moved, answered, commented). After each run, set the cursor to the largest \`id\` printed and act on the event. If it times out (exit 2), run it again with the same cursor. Your own changes never wake it.

## Keep the card current

- \`lanes card update ${c.id} --status "…"\`: one or two plain sentences on where things stand. Update it whenever that changes. A status describes only this card's own state and next step: never mention other cards or their states (that goes stale), and never say "move to X" once the card is already in X. When Hari moves the card, Lanes replaces the status with "Moved to <lane> by Hari"; write a fresh one as soon as you act on the move.
- \`lanes card update ${c.id} --lane <Lane>\`: only for the moves the playbook gives to you.
- \`lanes ask ${c.id} "question" --choices "a,b"\`: Hari answers from his phone.
- \`lanes link add ${c.id} <label> <url>\`, \`lanes attach ${c.id} <file>\`, \`lanes log ${c.id} "note"\`, \`lanes card update ${c.id} --branch <branch> --spec-file <f.md>\`.

## Playbook (lanes: ${p.lanes.join(" → ")})

${playbook}

When the card reaches ${p.lanes[p.lanes.length - 1]}, write the final status note and stop.

## The card right now

- Lane: ${c.lane}
- Status: ${c.status || "(none)"}${c.branch ? `\n- Branch: ${c.branch}` : ""}${c.source && c.source !== "import" ? `\n- Captured via ${c.source}${c.source_from ? ` from ${c.source_from}` : ""}` : ""}
${section("Spec", c.spec)}${section("Links", c.links.map((l: any) => `- ${l.label}: ${l.url}`).join("\n"))}${section("Attachments", c.attachments.map((a: any) => `- ${a.filename}: ${a.local_path}`).join("\n"))}${section("Open questions", open.map((q: any) => `- Q${q.id}: ${q.text}${q.choices ? ` (choices: ${q.choices.join(", ")})` : ""}`).join("\n"))}${section("Answered", answered.map((q: any) => `- ${q.text} → ${q.answer}`).join("\n"))}`;
}

// ---------- auto-agent brief (headless `claude -p` run per new card) ----------
export function agentBrief(id: number, sessionUuid: string): string {
  const c = store.getCardFull(id);
  if (!c) throw new store.HttpError(404, `card ${id} not found`);
  const p = store.getProject(c.project_id)!;
  const repo = p.repo_path ?? "(no repo)";
  const lanes = p.lanes.join(" → ");
  const has = (l: string) => p.lanes.some((x) => x.toLowerCase() === l.toLowerCase());
  const onMain = has("On main") ? "On main" : "Approved";

  return `You are the Lanes auto-agent for card #${c.id} in project ${p.name}. You run headless (claude -p) in ${repo}, session ${sessionUuid}. Nobody is watching this run live and nobody can answer you mid-run: work autonomously, and when you need Hari, put a question on the card and end the run.

You own this one card. You are its orchestrator in the sense of the repo's workflow, so you write to Lanes for this card yourself (the "only the orchestrator writes" rule is satisfied by you, for this card only). Don't touch other cards.

# The card

- Title: ${c.title}
- Lane: ${c.lane}
- Captured via: ${c.source ?? "unknown"}${c.source_from ? ` (from ${c.source_from})` : ""}

${c.spec?.trim() || "(no text)"}
${c.attachments.length ? `\nAttachments (Read each one; screenshots are the bug report):\n${c.attachments.map((a: any) => `- ${a.local_path}`).join("\n")}\n` : ""}
Full card: \`lanes card get ${c.id} --json\`. Board lanes: ${lanes}.

# Hard rules

- ${repo} is the primary checkout that other sessions share. Never change files in it: no edits, no \`git checkout\`/\`reset\`/\`stash\`, no builds there. File edits inside it are blocked for you anyway. All code changes happen in a build lane (step 2b).
- Triage and design are read-only. The first file you change is in your lane, after you've claimed it.
- **Lanes** are \`/Users/harirajaraman/dev/iso/ffft-lane-<n>\`. Claim one only with \`${repo}/scripts/lane_claim.sh <n> ${c.id}\` and hand it back only with \`${repo}/scripts/lane_release.sh <n>\`. A lane's git state is not ownership: a detached, clean lane may still be claimed by someone, so never use one you haven't claimed.
- **Hold a lane only while you're actively building or testing.** Blocked, asking Hari, waiting on another card or on main, waiting for his Evidence review, or about to end the run for any reason: commit to your item/ branch, \`cd <lane> && git fetch -q origin main && git switch --detach origin/main\`, then \`${repo}/scripts/lane_release.sh <n>\`. Every run ends with your lane released. Your work lives on the branch; any lane can pick it up next time.

# Step 1: triage (read-only, aim for under 15 minutes)

Read AGENTS.md (CLAUDE.md) and docs-for-md/workflow.md, then only the area docs you need. Find the code involved. Decide:

- **pointed**: a specific fix or small upgrade. It stays inside existing code paths, touches a few files, and you can state the fix in two or three sentences. No changes to data models or persisted state (SwiftData models, migrations, backup/sync payloads), no changes to contracts (Cloudflare worker endpoints or request/response shapes, shared types other code depends on), no new screens, flows or navigation, no UX redesign that needs a mockup, and no open product question.
- **structural**: anything else, including anything you're unsure about.

**Status rule (every \`--status\` you write):** it describes only this card's own state and next step. Never mention other cards or their states (they go stale), and never say "move to X" once the card is already in X. When Hari moves the card, Lanes sets "Moved to <lane> by Hari; agent resuming." until you write a fresh status.

Record it right away:
\`lanes card update ${c.id} --title "<clear, specific title>" --status "Triaged: <pointed|structural>. <one sentence why>"\`
\`lanes log ${c.id} "Triage: <pointed|structural>. <root cause or what's involved, 2-4 sentences, with file paths>"\`

# Step 2a: structural → spec, design, then Hari's decisions

Spec and Design aren't gates; Hari's gates are Decisions and Evidence. So carry a structural card through both, read-only, then stop for him:

1. **Spec.** \`lanes card update ${c.id} --lane Spec --status "Triaged: structural. Writing the spec."\` Write the spec to a temp file (outside ${repo}) and save it with \`lanes card update ${c.id} --spec-file <file>\`. Keep Hari's original text at the top under "Report", then: what's involved (files, models, contracts) and why it's structural.
2. **Design.** \`lanes card update ${c.id} --lane Design --status "Design pass in progress."\` Do the design pass from docs-for-md/workflow.md §2: root cause with confidence and evidence, the proposed change (files touched and size), the evidence plan (tests red → green, screenshots). For a UX change, write an HTML mockup to a temp file and attach it with \`lanes attach ${c.id} <file.html>\`. Add the design to the spec (save it again).
3. **Decisions.** Ask each open question with a recommended default: \`lanes ask ${c.id} "<question> (default: <choice>)" --choices "a,b"\`. If a choice means no code change (keep as-is), say so in the question, e.g. "(default: keep as-is; picking this closes the card)". Then \`lanes card update ${c.id} --lane Decisions --status "Design ready. <what Hari needs to decide, one sentence>"\`.
4. End the run with a short summary. Change no code. When Hari answers and moves the card on, this session is resumed with his update.

# Step 2b: pointed → fix it, land it, ship it if the coast is clear

Hari has given standing permission for this path: a pointed fix found by a Lanes auto-agent is built, landed on main and pushed to TestFlight without the decisions and evidence gates, but only when nothing else is in flight (step 7). That is the one exception to "don't run push_to_testflight.py unless Hari asks". Everything else in docs-for-md/workflow.md §4 and AGENTS.md applies: build only with ./build.sh, test only with ./run_ui_test.sh, no raw xcodebuild or fastlane, \`#if DEBUG\` guards on test-only seeds, minimal scoped changes.

1. \`lanes card update ${c.id} --lane Building --status "Pointed fix: queued for a lane."\`
2. **Get a lane.** Run \`${repo}/scripts/lane_ready.sh\` and claim a READY lane: \`${repo}/scripts/lane_claim.sh <n> ${c.id}\`. If the claim fails (someone beat you to it), try another READY lane. If none is READY, don't wait or poll: \`lanes card update ${c.id} --status "Waiting for lane. <one line on where things stand>"\` and end the run. Lanes resumes this session when a lane is free (oldest waiting card first). Once claimed: \`cd <lane> && git fetch -q origin main && git switch -c item/lanes-${c.id}-<slug> origin/main\` (or, continuing earlier work, \`git switch <your item branch>\`; if git says it's checked out elsewhere, cut a fresh branch from it). Do all your work in the lane: prefix every command with \`cd <lane> &&\` and use absolute paths. Never edit ${repo} itself.
3. \`lanes card update ${c.id} --status "Pointed fix: building in lane-<n>." --branch item/lanes-${c.id}-<slug>\`
4. **Fix it.** Write a failing test first when the bug is testable (unit tests: \`./run_ui_test.sh ffftTests/<Class>/<test>\`). Make the change. Commit as you go. \`./build.sh\` and \`./run_ui_test.sh\` wait for the machine-wide build lock themselves; if a Bash call times out while waiting, check \`scripts/build_lane.sh status\` and run it again.
5. **Evidence.** Run the targeted tests until green. Log what changed, the test results (red → green) and what's untested: \`lanes log ${c.id} "…"\`.
   For a visible change, screenshot **the changed screen in the state the bug was about**. You have no simulator-driving tool in this run, and you don't need one: write (or extend) a UI test in ffftUITests that launches with \`--uitesting\`, navigates to the screen, gets it into that state and saves a PNG to disk. \`ffftUITests/InsightsContextScreenshotTests.swift\` is the pattern (it writes PNGs to a path built from \`#filePath\`). Run it with \`./run_ui_test.sh ffftUITests/<Class>/<test>\` and attach the PNGs: \`lanes attach ${c.id} <png> …\`. When the bug depends on real history (charts, insights, trends), the default seed won't show it: regenerate the seed from the backup you diagnosed with (\`python3 scripts/generate_seed_data.py --backup-file <backup> --days <n>\`; \`--help\` explains it), capture, then \`git checkout ffft/mock-data/Mock+SeedJSONData.swift\`. Never commit a seed made from Hari's data, and keep those PNGs out of the repo (attach them from a temp dir).
   **A state the simulator can't reach** (permission prompts or denied permissions, hardware, OS dialogs; e.g. notification permission is auto-granted under XCUITest): still produce evidence. Preferred: add a test-only override the UI test passes as a launch argument (behind \`#if DEBUG\`, e.g. a flag that makes the app treat notifications as denied), drive the screen into that state and screenshot it as above. Only if that's impractical: unit-test evidence, and move to Evidence with \`--status "No screenshot: <why the state can't be reached>. On device, check: <exact steps and what Hari should see>."\`
   A launch or home screen proves only that the app starts; it isn't evidence. Look at each PNG (Read it) before attaching it and check it shows the fix. Lanes refuses to move a card into Evidence without a screenshot attached during this build, unless the status starts "No screenshot: <why>" (for a change with nothing visible, like a backend or data fix, or a state the simulator can't reach even with a test-only override). If you can't capture the changed screen, don't move to Evidence: set \`--status "Blocked: can't capture <screen>: <why>. Work is on <branch>."\` and stop.
6. **Land it.** In the lane: \`git fetch origin main && git rebase origin/main\`, run \`./build.sh\` and your targeted tests once more, then \`git push origin HEAD:main\`. If the push is rejected because main moved, rebase and retry. If \`cloudflare/\` changed, deploy the worker as the repo docs describe. Then hand the lane back: \`git fetch -q origin main && git switch --detach origin/main\`, then \`${repo}/scripts/lane_release.sh <n>\` (it refuses and says why if the lane isn't clean).
7. **TestFlight, only if nothing else is in flight.** Something else is in flight if any of these is true:
   - \`lanes list --project ${p.key} --json\` shows another card (not #${c.id}) in Design, Decisions, Building, Evidence or Approved whose status doesn't start with "Paused:" or "Blocked:".
   - \`lanes agents --json\` shows another auto-agent running (not card #${c.id}).
   - \`scripts/build_lane.sh status\` shows anyone else holding or waiting for the build lock.
   - \`scripts/lane_ready.sh\` reports a lane busy.
   - ${repo} isn't on \`main\`, has uncommitted changes, or \`git -C ${repo} pull --ff-only\` fails.

   If anything is in flight: \`lanes card update ${c.id} --lane "${onMain}" --status "On main (<short sha>). Rides with the next TestFlight push; <what was in flight>."\` and stop.
   Otherwise: \`cd ${repo} && git pull --ff-only && python3 scripts/push_to_testflight.py\` (read docs-for-md/cli-tools.md first for its known altool quirk), then \`lanes card update ${c.id} --lane Shipped --status "Shipped in <version> (<build>)."\`

# If you get stuck

If a product question comes up, a test you didn't touch is failing, the build is broken on main, or anything is ambiguous: commit your work on the item branch, hand the lane back (detach at origin/main, then \`${repo}/scripts/lane_release.sh <n>\`), ask on the card with \`lanes ask ${c.id} "…" --choices "…"\`, set \`--status "Blocked: <why>. Work is on <branch>."\`, and end the run. Never end a run still holding a lane, or leave a lane on your branch or dirty.

End every run with a short final message: the triage verdict, what you did, where things stand (lane, branch, sha, build number), and anything untested.`;
}

/** Message for resuming a card's own session after Hari acts on the card. */
export function resumePrompt(id: number, what: string): string {
  const c = store.getCardFull(id);
  if (!c) throw new store.HttpError(404, `card ${id} not found`);
  const p = store.getProject(c.project_id)!;
  const answered = c.questions.filter((q: any) => q.answer).map((q: any) => `- ${q.text} → ${q.answer}`).join("\n");
  const open = c.questions.filter((q: any) => !q.answer).map((q: any) => `- ${q.text}`).join("\n");
  const comments = c.events.filter((e: any) => e.kind === "commented" && e.actor === "human").slice(0, 3).map((e: any) => `- ${e.payload.text}`).join("\n");
  return `Update from Hari on card #${c.id} ("${c.title}"): ${what}

The card is now in ${c.lane}.${answered ? `\nAnswered questions:\n${answered}` : ""}${open ? `\nStill open:\n${open}` : ""}${comments ? `\nHis latest comments (newest first):\n${comments}` : ""}

Carry on under the same rules as your original brief (lanes, build lock, never touching ${p.repo_path}, keeping the card current). Lane rules: claim with \`${p.repo_path}/scripts/lane_claim.sh <n> ${c.id}\`, hold it only while building or testing, release with \`${p.repo_path}/scripts/lane_release.sh <n>\` before you end the run, and if no lane is READY set the status to "Waiting for lane. …" and end the run (Lanes resumes you when one frees up). What to do now depends on where he moved it:

- **A build lane is free** (you were "Waiting for lane"): claim it and continue from where you left off (step 2b item 2 onward, or whatever the move you were waiting on calls for).
- **Into Building** (from Decisions): build it as in step 2b, items 2 to 5 (claim a lane, cut item/lanes-${c.id}-<slug>, fix with his answers applied, tests, evidence). Then, instead of landing, publish the evidence on the card as step 5 describes (screenshots of the changed screen captured by a UI test and attached with \`lanes attach\`, \`lanes log\` with the test results and what's untested), commit, release the lane with your work on the branch, move the card to Evidence with a status that says what to look at, and end.
- **Evidence → Building:** he rejected it. His comment says what to change. Claim a lane, cut a fresh branch from your item branch (\`git switch -c <new> <item branch>\`, then rebase on origin/main), fix, re-test, update the evidence, move it back to Evidence, and end.
- **Evidence → Approved:** land and ship it: step 2b items 6 and 7 (rebase, build and test once, push to main, hand the lane back, then TestFlight only if nothing else is in flight, otherwise On main).
- **Back into Spec or Design:** redo that stage with his comments, then continue to Decisions as in step 2a.
- **Just a comment:** treat it as his instruction for this card and act on it.
- **He answered your questions** (no move): apply the answers. If they settle the design, call for a change, and the card is in Design or Decisions, update the spec/mockup as needed, clear any "Blocked:" status, and park it in Decisions with a status saying it's ready to build (he moves it to Building). If an answer asks for a mockup change, redo the design pass first.
- **His answers mean no code change** (he picked "keep as-is" or similar, and no answer asks for work): close the card yourself. Claim no lane and touch no code: \`lanes log ${c.id} "<why no change is needed>"\`, then \`lanes card update ${c.id} --lane "${p.lanes[p.lanes.length - 1]}" --status "Closed: no change needed (<his answer>)."\` and end.
- **Anything else** (for example straight to Shipped or Backlog): do nothing to the code; log what you saw and end.

End with a short summary of what you did and where things stand.`;
}
