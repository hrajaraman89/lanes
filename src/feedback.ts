// After `lanes shipped`: the optional App Store Connect side of resolving TestFlight feedback.
// App Store Connect's beta feedback resources (betaFeedbackScreenshotSubmissions / betaFeedbackCrashSubmissions)
// allow only GET and DELETE: there is no resolved state. So by default Lanes only marks the card
// ("Resolved in TestFlight <build>", see store.markFeedbackResolved) and never touches App Store Connect.
// Deleting happens only when Hari turns it on per project: `lanes project set <key> --resolve-feedback delete`.
import { ascConfig, ascRequest, type AscConfig } from "./asc";
import * as store from "./db";

type Item = { id: number; feedback_id: string; feedback_type: string };

/** Best-effort, never throws: deletes each shipped card's submission if the project opted in; logs the outcome on the card. */
export async function afterShipped(projectRef: string, items: Item[] | undefined, cfg: AscConfig | null = ascConfig()) {
  try {
    const p = store.getProject(projectRef);
    if (!p || !items?.length || store.resolveFeedbackMode(p) !== "delete") return;
    for (const it of items) {
      let text: string;
      if (!cfg) text = `Couldn't delete TestFlight feedback ${it.feedback_id} in App Store Connect: no API key configured.`;
      else {
        try {
          await ascRequest(cfg, "DELETE", `/v1/${it.feedback_type}/${encodeURIComponent(it.feedback_id)}`);
          text = `Deleted TestFlight feedback ${it.feedback_id} in App Store Connect (resolve_feedback=delete).`;
        } catch (e: any) {
          text = `Couldn't delete TestFlight feedback ${it.feedback_id} in App Store Connect: ${e?.message ?? e}`;
        }
      }
      try { store.comment(it.id, text, "system"); } catch {}
    }
  } catch (e) { console.error("feedback afterShipped failed:", e); }
}
