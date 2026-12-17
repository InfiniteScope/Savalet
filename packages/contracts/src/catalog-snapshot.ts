import { createHash } from "node:crypto";

type SnapshotKey = { doc_id: string; content_hash: string };

/** Same format as savalet-catalog. Document IDs are unique ASCII identifiers. */
export function orderedCatalogSnapshot(records: Iterable<SnapshotKey>): string {
  const hash = createHash("sha256");
  let first = true;
  for (const row of records) {
    if (!first) hash.update("\n");
    hash.update(row.doc_id).update(":").update(row.content_hash);
    first = false;
  }
  return "sha256:" + hash.digest("hex");
}

export function catalogSnapshot(records: readonly SnapshotKey[]): string {
  return orderedCatalogSnapshot([...records].sort((a, b) => a.doc_id < b.doc_id ? -1 : a.doc_id > b.doc_id ? 1 : 0));
}
