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

- \`lanes card update ${c.id} --status "…"\`: one or two plain sentences on where things stand. Update it whenever that changes.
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
