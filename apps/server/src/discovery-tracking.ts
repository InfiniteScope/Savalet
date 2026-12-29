import type { DiscoveryEntry, DiscoveryPaper, DiscoveryState, SavaletdClient } from "@savalet/contracts";
import { discoveryTerms, topicKey } from "@savalet/contracts/discovery";
import { isPreviewSensitiveFile } from "./local-directory.ts";
import { workspaceActivity } from "./workspace-activity.ts";

type Note = NonNullable<DiscoveryEntry["follow_up"]>;
export type Tracking = { scope: string; notes: Note[]; summary: NonNullable<DiscoveryState["tracking"]> };

export function unavailableTracking(scope: string, frozen = false): Tracking {
  return { scope, notes: [], summary: { status: frozen ? "frozen" : "unavailable", checked: 0 } };
}

const limit = 200;
function validDay(day: string) {
  return /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day;
}

// Never cache a workspace-derived title in the subscription store. Resolve a
// default note name (arxiv/<id>.md etc.) only against already cached articles.
export async function readTracking(ipc: SavaletdClient, scope: string, visible: string[],
  audit: () => void, current: () => boolean): Promise<Tracking> {
  const scopes = visible.filter(s => !s.startsWith("blog-public"));
  if (!scope || !scopes.length) return unavailableTracking(scope);
  try {
    const activity = await workspaceActivity(ipc, scope);
    const row = activity instanceof Map && activity.get(scope);
    if (!row || !current()) return unavailableTracking(scope);
    if (row.frozen) return unavailableTracking(scope, true);
    audit();
    const listing = await ipc.listCatalog({ workspace_id: scope, visible_scopes: scopes,
      filters: { index_state: "indexed" }, limit, offset: 0 });
    if (!current()) return unavailableTracking(scope);
    // A different local client can freeze the workspace while the catalog
    // request is in flight, without changing this HTTP server's folder epoch.
    const latest = await workspaceActivity(ipc, scope);
    const verified = latest instanceof Map && latest.get(scope);
    if (!verified || !current()) return unavailableTracking(scope);
    if (verified.frozen) return unavailableTracking(scope, true);
    const notes: Note[] = [];
    for (const file of listing.files.slice(0, limit)) {
      if (file.workspace_id !== scope || !scopes.includes(file.visibility) || file.index_state !== "indexed") continue;
      const parts = file.rel_path.split(/[\\/]/);
      if (parts.some(part => !part || part.startsWith(".") || isPreviewSensitiveFile(part))) continue;
      const title = parts.at(-1)!.replace(/\.[a-z0-9]{1,10}$/i, "").trim().slice(0, 320);
      const date = (file.source_updated_at ?? file.indexed_at ?? "").slice(0, 10);
      if (title && validDay(date)) notes.push({ title, date });
    }
    return { scope, notes, summary: { status: "ready", checked: notes.length, truncated: listing.total > limit } };
  } catch { return unavailableTracking(scope); }
}

// Inverted title index, bounded by 200 × 48 postings. Require overlap with
// a real earlier note and never turn a missing date into a follow-up.
export function followUps(notes: Note[], items: DiscoveryPaper[], today = new Date().toISOString().slice(0, 10)) {
  const cached = new Map(items.map(p => [p.id, p.title]));
  const postings = new Map<string, Note[]>();
  const known = new Set<string>();
  for (const raw of notes) {
    const note = { ...raw, title: cached.get(raw.title) ?? raw.title };
    known.add(topicKey(note.title));
    for (const word of discoveryTerms(note.title)) {
      const list = postings.get(word) ?? [];
      list.push(note);
      postings.set(word, list);
    }
  }
  return (item: DiscoveryPaper) => {
    if (!postings.size || !validDay(item.published) || item.published > today || known.has(topicKey(item.title))) return;
    const hits = new Map<Note, number>();
    for (const term of discoveryTerms(item.title)) {
      const list = postings.get(term);
      if (!list || list.length > Math.max(4, notes.length * 0.3)) continue;
      for (const note of list) {
        if (note.date < item.published) hits.set(note, (hits.get(note) ?? 0) + 1);
      }
    }
    let best: Note | undefined;
    let most = 1;
    for (const [note, count] of hits) {
      if (count > most || (best && count === most && note.date > best.date)) {
        most = count;
        best = note;
      }
    }
    return best;
  };
}
