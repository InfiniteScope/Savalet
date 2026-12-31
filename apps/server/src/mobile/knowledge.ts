import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { IpcClientError, type Evidence, type FileRecord, type SavaletdClient } from "@savalet/contracts";
import { focusExcerpt } from "@savalet/policy-core";
import type { DocumentParserConfig, WorkspaceConfig } from "../config.ts";
import type { PdfPage } from "../pdf-reader.ts";
import { isPreviewSensitiveFile } from "../local-directory.ts";
import { workspaceActivity } from "../workspace-activity.ts";
import { PeerError } from "./library.ts";

type Workspace = { id: string; name: string; writable?: boolean };
type Target = Workspace & { workspace: WorkspaceConfig };
type Item = {
  workspaceId: string; docId: string; title: string; path: string;
  version: string; readable: boolean; excerpt?: string;
  pdf?: "ready" | "disabled" | "too_large";
};
type OriginalPage = Pick<Item, "workspaceId" | "docId" | "version"> & {
  page: number; pageCount: number; image: NonNullable<PdfPage["image"]>;
  captions: { figure: string; text: string }[]; mentions: { page: number; text: string }[];
};
export type KnowledgeResult =
  | { workspaces: Workspace[] }
  | { items: Item[]; next?: string }
  | { pdf: OriginalPage }
  | { item: Item; text: string; next?: string; unchanged?: boolean };
export type MobileKnowledge = {
  workspaces(): Workspace[];
  restoreHandles?(saved: ReadonlyMap<string, string>): void;
  currentHandles?(): Map<string, string>;
  resolveWorkspace?(id: string): WorkspaceConfig | undefined;
  query(ids: string[], body: unknown, signal?: AbortSignal): Promise<KnowledgeResult>;
};

const FILES = 20;
const SEARCH = 10;
const EXCERPT = 420;
// Match in a smaller window, then leave room for an answer following a
// heading, definition or list introduction. Keep the same wire budget.
function searchExcerpt(text: string, query: string) {
  if (text.length <= EXCERPT) return text;
  const anchor = focusExcerpt(text, query, Math.floor(EXCERPT * 2 / 3));
  let start = Math.min(anchor.start, text.length - EXCERPT + 1);
  if (start && /[\udc00-\udfff]/.test(text.charAt(start))) start++;
  const prefix = start ? "…" : "";
  const limit = start + EXCERPT - prefix.length;
  if (limit >= text.length) return prefix + text.slice(start);
  return prefix + text.slice(start, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…";
}

const LINES = 120;
const CHARS = 8192;
const safeKey = (value: unknown): value is string =>
  typeof value === "string" && /^[\w-][\w.:-]{0,127}$/.test(value);
const changed = () => new PeerError(403, "knowledge_changed");
const retry = () => new PeerError(503, "unavailable");
const offline = (error: unknown) => error instanceof IpcClientError &&
  ["IPC_NETWORK_ERROR", "IPC_TIMEOUT", "IPC_PROTOCOL_ERROR"].includes(error.code);
const unavailable = () => new PeerError(404, "document_unavailable");
const conflict = () => new PeerError(409, "document_changed");
function check(condition: unknown): asserts condition {
  if (!condition) throw new PeerError(400, "invalid_request");
}

function validate(body: unknown) {
  check(body && typeof body === "object" && !Array.isArray(body));
  const row = body as Record<string, unknown>;
  const { op, workspaceId, docId, version, ifVersion, q, cursor, download } = row;
  if (op === "pdf") {
    check(safeKey(workspaceId) && safeKey(docId) && safeKey(version));
    const { page, figure } = row;
    check(Object.keys(row).every(key => ["op", "workspaceId", "docId", "version", "page", "figure"].includes(key)));
    if (typeof figure === "string") {
      check(page === undefined && figure.length <= 32 && /^[a-z]?\d+(?:[.-]\d+)*[a-z]?$/i.test(figure));
      return { op, workspaceId, docId, version, selector: { figure } } as const;
    }
    check(figure === undefined && typeof page === "number" && Number.isSafeInteger(page) && page > 0);
    return { op, workspaceId, docId, version, selector: { page } } as const;
  }
  check(op === "list" || op === "files" || op === "search" || op === "read");
  const keys = op === "list" ? ["op"] : ["op", "workspaceId", "cursor"];
  if (op === "read") keys.push("docId", "version", "ifVersion", "download");
  if (op === "search") keys.push("q", "docId", "version");
  check(Object.keys(row).every(key => keys.includes(key)));
  check(cursor === undefined || typeof cursor === "string" && cursor.length > 0 && cursor.length <= 320);
  if (op === "list") return { op } as const;
  check(safeKey(workspaceId) || (op === "search" && workspaceId === undefined));
  if (op === "search") {
    check(typeof q === "string" && q.length <= 256 && q.trim() && q.isWellFormed());
    const query = q.trim().replace(/[\r\n\t]+/g, " ");
    check(!/\p{Cc}/u.test(query));
    let document: { id: string; version: string } | undefined;
    if (docId !== undefined || version !== undefined) {
      check(workspaceId && safeKey(docId) && safeKey(version));
      document = { id: docId, version };
    }
    return { op, workspaceId, q: query, cursor, document } as const;
  }
  check(safeKey(workspaceId));
  if (op === "files") return { op, workspaceId, cursor } as const;
  check(safeKey(docId) && (version === undefined || safeKey(version)));
  check(ifVersion === undefined || (safeKey(ifVersion) && version === undefined && cursor === undefined));
  check(download === undefined || typeof download === "boolean");
  return { op, workspaceId, docId, version, ifVersion, cursor, download } as const;
}

function safePath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 2048 && path.isWellFormed() &&
    !/[:\\\p{Cc}\p{Cf}]/u.test(path) && path.split("/").every(part =>
      !!part && !part.startsWith(".") && !isPreviewSensitiveFile(part) &&
      !/^(?:id_(?:rsa|ed25519|ecdsa)|credentials|node_modules)$/i.test(part));
}
function metadata(target: Target, file: FileRecord, config?: DocumentParserConfig): Item | undefined {
  if (file.workspace_id !== target.workspace.id || file.visibility !== target.workspace.visibility ||
      !safePath(file.rel_path) || !safeKey(file.doc_id) || file.index_state === "deleted") return;
  const readable = file.index_state === "indexed" && safeKey(file.content_hash);
  const pdf = file.mime === "application/pdf" && /\.pdf$/i.test(file.rel_path) && safeKey(file.content_hash)
    ? !config || config.provider === "disabled" ? "disabled"
      : file.size_bytes > Math.min(16, Math.max(4, config.max_file_mb)) * 1024 * 1024 ? "too_large" : "ready"
    : undefined;
  return { workspaceId: target.id, docId: file.doc_id, path: file.rel_path,
    title: file.rel_path.split("/").at(-1)!, readable, version: readable || pdf ? file.content_hash : "catalog-only",
    ...(pdf ? { pdf } : {}) };
}
function validEvidence(target: Target, e: Evidence) {
  return !!e && ["article", "code", "note"].includes(e.source_type) &&
    e.locator?.workspace_id === target.workspace.id && e.visibility === target.workspace.visibility &&
    safeKey(e.doc_id) && safePath(e.locator.path) && safeKey(e.content_version) && typeof e.text === "string";
}
function scope(target: Target) {
  return { workspace_id: target.workspace.id, visible_scopes: [target.workspace.visibility] };
}

async function batches<T, R>(rows: T[], task: (row: T) => Promise<R>) {
  const result: R[] = [];
  for (let i = 0; i < rows.length; i += 4) {
    result.push(...await Promise.all(rows.slice(i, i + 4).map(task)));
  }
  return result;
}

// The mobile interface has no path input, direct filesystem access or model calls.
// All authority comes from current owner registrations and the pairing grant.
export function createMobileKnowledge(
  ipc: SavaletdClient, registered: () => readonly WorkspaceConfig[], epoch: () => number,
  parser?: () => DocumentParserConfig,
): MobileKnowledge {
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const handles = new WeakMap<WorkspaceConfig, { fingerprint: string; id: string }>();
  const secret = randomBytes(32);
  const pdfConfig = () => ipc.readOriginal ? parser?.() : undefined;
  let rendering = false;

  function targets(): Target[] {
    const rows: Target[] = [];
    for (const ws of registered()) {
      if (!ws.visibility || !ws.id || !ws.path || /^(?:blog-public|user[_-]profile)/i.test(ws.visibility)) continue;
      const fingerprint = JSON.stringify([ws.id, ws.path, ws.visibility]);
      let entry = handles.get(ws);
      if (!entry || entry.fingerprint !== fingerprint) {
        entry = { fingerprint, id: randomUUID() };
        handles.set(ws, entry);
      }
      const label = ws.name.trim();
      const name = label && !/[\\/:]|[\p{Cc}\p{Cf}]/u.test(label) ? label.slice(0, 160) : "Folder " + (rows.length + 1);
      rows.push({ id: entry.id, name, workspace: ws });
    }
    return rows;
  }

  const display = ({ id, name, workspace }: Target): Workspace =>
    ({ id, name, ...(workspace.allow_owner_write === true ? { writable: true } : {}) });

  // Signed offsets avoid retaining page bodies, paths or queries in a cursor cache.
  function pagination(binding: unknown, cursor?: string) {
    const sign = (data: string) => createHmac("sha256", secret).update(JSON.stringify([binding, data])).digest("base64url");
    const next = (offset: number, char = 0, version = "") => {
      const data = Buffer.from(JSON.stringify([offset, char, version])).toString("base64url");
      return data + "." + sign(data);
    };
    if (cursor === undefined) return { offset: 0, char: 0, version: "", next };
    const [data, tag, extra] = cursor.split(".");
    check(data && tag && !extra && /^[\w-]+\.[\w-]{43}$/.test(cursor) &&
      timingSafeEqual(Buffer.from(tag), Buffer.from(sign(data))));
    const [offset, char, version] = JSON.parse(Buffer.from(data, "base64url").toString()) as [number, number, string];
    return { offset, char, version, next };
  }

  async function query(ids: string[], body: unknown, signal?: AbortSignal): Promise<KnowledgeResult> {
    if (!ids.length) throw new PeerError(403, "knowledge_disabled");
    const request = validate(body);
    const revision = epoch();
    const selected = new Set(ids);
    if (ids.length > 512 || selected.size !== ids.length || ids.some(id => !safeKey(id))) throw changed();
    const wanted = request.op !== "list" && request.workspaceId;
    if (wanted && !selected.has(wanted)) throw changed();
    const grants = targets().filter(t => selected.has(t.id));
    if (grants.length !== ids.length) throw changed();
    const relevant = wanted ? grants.filter(t => t.id === wanted) : grants;
    function guard() {
      // A 403 tells the phone to remove offline copies. Never infer a revocation
      // from an unrelated folder change, a slow daemon or unavailable status.
      if (signal?.aborted && signal.reason?.name !== "TimeoutError") throw changed();
      if (revision !== epoch() || signal?.aborted) throw retry();
    }
    async function authorized() {
      guard();
      const status = await workspaceActivity(ipc, relevant.length === 1 ? relevant[0]!.workspace.id : undefined);
      guard();
      if (!(status instanceof Map)) throw retry();
      const current = new Set(targets().map(t => t.id));
      if (relevant.some(t => !current.has(t.id))) throw changed();
      if (relevant.some(t => !status.has(t.workspace.id))) throw retry();
      // Disabling automatic refresh keeps the indexed snapshot readable, as on desktop.
      return relevant.filter(t => !status.get(t.workspace.id)!.frozen);
    }
    const allowed = await authorized();
    if (!allowed.length) throw changed();
    if (request.op === "list") return { workspaces: allowed.map(display) };

    // index.slice validates file bytes and path against the current daemon registry.
    // Recheck membership after the slice: exclusion can race a successful read.
    async function verified(target: Target, docId: string, start: number, end: number) {
      guard();
      const result = await ipc.sliceDocument({ ...scope(target), doc_id: docId, start_line: start, end_line: end }, signal);
      guard();
      const e = result.evidence;
      if (!validEvidence(target, e) || e.doc_id !== docId || (e.locator.start_line != null && e.locator.start_line !== start)) {
        throw unavailable();
      }
      const { files } = await ipc.listCatalog({
        ...scope(target), filters: { path_prefix: e.locator.path! }, offset: 0, limit: 8,
      }, signal);
      guard();
      const file = files.find(f => f.doc_id === docId && f.rel_path === e.locator.path);
      const item = file && metadata(target, file, pdfConfig());
      if (!item?.readable) throw unavailable();
      if (item.version !== e.content_version) throw conflict();
      return { result, item };
    }

    const first = allowed[0]!;
    let response: KnowledgeResult;
    try {
      if (request.op === "pdf") {
        const config = pdfConfig();
        if (!ipc.readOriginal || !config || config.provider === "disabled") throw new PeerError(403, "pdf_disabled");
        if (rendering) throw new PeerError(429, "busy");
        rendering = true;
        try {
          // Only the desktop daemon ever sees paths or opens the PDF. Verify
          // the same bytes and registration again after the worker returns.
          const params = { ...scope(first), doc_id: request.docId };
          const original = await ipc.readOriginal(params, signal);
          guard();
          const item = metadata(first, original.file, config);
          if (!item?.pdf || item.docId !== request.docId || !original.bytes_base64) throw unavailable();
          if (item.version !== request.version) throw conflict();
          if (item.pdf !== "ready") throw new PeerError(413, "pdf_too_large");
          const bytes = Buffer.from(original.bytes_base64, "base64");
          if (bytes.length !== original.file.size_bytes) throw unavailable();
          const { inspectPdfPage } = await import("../pdf-reader.ts");
          guard();
          const view = await inspectPdfPage(bytes, { ...config, timeout_ms: Math.min(config.timeout_ms, 10500) },
            request.selector, { mobile: true, signal }).catch(error => {
            guard();
            throw new PeerError(422, error instanceof RangeError ? "pdf_location" : "pdf_unavailable");
          });
          guard();
          if (!view.image || view.image.data.length > 850000) throw new PeerError(422, "pdf_unavailable");
          const verifiedOriginal = await ipc.readOriginal({ ...params, verify_hash: item.version }, signal);
          const fresh = metadata(first, verifiedOriginal.file, pdfConfig());
          if (fresh?.pdf !== "ready" || fresh.docId !== item.docId || fresh.path !== item.path ||
              fresh.version !== item.version || verifiedOriginal.bytes_base64 !== null) throw conflict();
          const clip = (s: string) => s.slice(0, 500).replace(/[\ud800-\udbff]$/, "");
          response = { pdf: {
            workspaceId: item.workspaceId, docId: item.docId, version: item.version,
            page: view.page, pageCount: view.page_count, image: view.image,
            captions: view.paragraphs.flatMap(p => p.figure ? [{ figure: p.figure, text: clip(p.text) }] : []).slice(0, 8),
            mentions: view.mentions.slice(0, 6).map(p => ({ page: p.page, text: clip(p.text) })),
          } };
        } finally {
          rendering = false;
        }
      } else if (request.op === "files") {
        const page = pagination(["files", first.id], request.cursor);
        const { files, total } = await ipc.listCatalog({
          ...scope(first), limit: FILES, offset: page.offset,
        }, signal);
        const visible = await batches(files.slice(0, FILES), async file => {
          guard();
          const item = metadata(first, file, pdfConfig());
          if (!item) return;
          const path = await ipc.checkPath({ ...scope(first), op: "read", rel_path: item.path });
          return path.allowed && path.resolved_rel_path === item.path ? item : undefined;
        });
        const offset = page.offset + files.length;
        response = { items: visible.filter((item): item is Item => !!item),
          ...(files.length && offset < total ? { next: page.next(offset) } : {}) };
      } else if (request.op === "search") {
        const doc = request.document;
        const page = pagination(["search", request.q, allowed.map(t => t.id), doc], request.cursor);
        // A phone can refer to a document, but it cannot supply an index path.
        const selected = doc && (await verified(first, doc.id, 1, 1)).item;
        if (selected && selected.version !== doc?.version) throw conflict();
        // Always pin a workspace, even when multiple folders share a visibility label.
        const ranked = await batches(allowed, async target => {
          guard();
          const { hits } = await ipc.searchIndex({ ...scope(target), query: request.q,
            mode: "lexical", adjacent_chunks: 0, ...(selected
              ? { source_path: selected.path, top_k: 3, max_chunks_per_doc: 3 }
              : { top_k: 50, max_chunks_per_doc: 1 }) }, signal);
          const seen = new Set<string>();
          return hits.slice(0, 50).flatMap(hit => {
            if (!validEvidence(target, hit)) return [];
            if (selected && (hit.doc_id !== selected.docId || hit.content_version !== selected.version ||
                hit.locator.path !== selected.path)) return [];
            const key = selected ? String(hit.locator.start_line ?? 1) : hit.doc_id;
            if (seen.has(key)) return [];
            seen.add(key);
            return [{ target, hit }];
          });
        });
        const hits = ranked.flat().sort((a, b) => (b.hit.score ?? 0) - (a.hit.score ?? 0));
        const rows = hits.slice(page.offset, page.offset + (selected ? 3 : SEARCH));
        const checked = await batches(rows, async ({ target, hit }) => {
          try {
            const start = hit.locator.start_line || 1;
            // A hit can span many short PDF lines. Read the matching range
            // (at most one reader page), including context after short headings.
            // Use only the revalidated text, never the cached search payload.
            const tail = hit.text.length < EXCERPT ? 8 : 0;
            const end = Math.min(start + LINES - 1, (hit.locator.end_line ?? start) + tail);
            const { item, result } = await verified(target, hit.doc_id, start, end);
            if (item.version !== hit.content_version || item.path !== hit.locator.path) {
              if (selected) throw conflict();
              return;
            }
            const excerpt = searchExcerpt(result.evidence.text.trim(), request.q);
            if (excerpt) return { ...item, excerpt };
          } catch (error) {
            if (selected || offline(error)) throw error;
            guard(); // A removed document must not leak its cached search snippet.
          }
        });
        const offset = page.offset + rows.length;
        response = { items: checked.flatMap(item => item ? [item] : []),
          ...(offset < hits.length ? { next: page.next(offset) } : {}) };
      } else {
        const page = pagination(["read", first.id, request.docId], request.cursor);
        let start = page.offset + 1;
        const { item, result } = await verified(first, request.docId, start, start + LINES - 1);
        if ((request.version && request.version !== item.version) || (page.version && page.version !== item.version)) throw conflict();
        if (request.ifVersion === item.version) {
          response = { item, unchanged: true, text: "" };
        } else {
          // Coalesce only explicit downloads. Verify each underlying slice
          // independently and discard the whole page if its version changes.
          const pages = request.download ? 6 : 1;
          let text = "";
          let next: string | undefined;
          for (let n = 0; n < pages; n++) {
            const slice = n ? (await verified(first, request.docId, start, start + LINES - 1)).result : result;
            const e = slice.evidence;
            if (e.content_version !== item.version || e.locator.path !== item.path) throw conflict();
            const end = e.locator.end_line ?? start + e.text.split("\n").length - 1;
            const more = slice.total_lines != null ? slice.total_lines > end : !!slice.next_cursor;
            if (end < start || !Number.isSafeInteger(end)) throw unavailable();
            const piece = e.text + (more ? "\n" : "");
            const char = n ? 0 : page.char;
            let stop = Math.min(piece.length, char + pages * CHARS - text.length);
            if (stop < piece.length && /[\uDC00-\uDFFF]/.test(piece.charAt(stop))) stop--;
            text += piece.slice(char, stop);
            if (stop < piece.length) {
              next = page.next(start - 1, stop, item.version);
              break;
            }
            next = more ? page.next(end, 0, item.version) : undefined;
            if (!more || text.length >= pages * CHARS) break;
            start = end + 1;
          }
          response = { item, text, ...(next ? { next } : {}) };
        }
      }
    } catch (error) {
      if (error instanceof PeerError) throw error;
      guard();
      if (offline(error)) throw retry();
      if (request.op === "pdf" || request.op === "read" || request.op === "search" && request.document) throw unavailable();
      throw retry();
    }
    const after = await authorized();
    if (after.length !== allowed.length || after.some((t, i) => allowed[i]?.id !== t.id)) throw retry();
    return response;
  }

  return {
    workspaces: () => targets().map(display),
    currentHandles: () => new Map(targets().map(t => [hash(handles.get(t.workspace)!.fingerprint), t.id])),
    // Called once before the first listing. A re-registration within this
    // process always obtains a fresh ID, even for the same path and name.
    restoreHandles(saved) {
      const assigned = new Set<string>();
      for (const ws of registered()) {
        if (handles.has(ws)) continue;
        const fingerprint = JSON.stringify([ws.id, ws.path, ws.visibility]);
        const id = saved.get(hash(fingerprint));
        if (!id || !/^[a-f0-9-]{36}$/.test(id) || assigned.has(id)) continue;
        handles.set(ws, { fingerprint, id });
        assigned.add(id);
      }
    },
    resolveWorkspace: id => targets().find(t => t.id === id)?.workspace,
    query,
  };
}
