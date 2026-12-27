export * from "./types.ts";
export { textPage, tailPage } from "./text-page.ts";
export { PARSED_DOCUMENT_NAME, PARSED_DOCUMENT_PATH } from "./document-formats.ts";
export { exactReference, containsReference, orderEvidence, searchWithReference } from "./evidence-order.ts";
export { sourcePath, sourceReference } from "./source-reference.ts";
export { APPROXIMATE_MATCH_NOTE, needsCoverage, searchCandidateCount, searchForCoverage, selectCoverage } from "./evidence-coverage.ts";
export { uniqueSpelling } from "./spelling.ts";
export { querySuggestions } from "./query-plan.ts";
export { catalogSnapshot } from "./catalog-snapshot.ts";
export {
  applyCachedOutlineSummaries,
  buildDocumentOutline,
  formatOutlineMarkdown,
  resolveDocumentOutline,
  type BuildOutlineInput,
  type CachedOutlineSummary,
  type FormatOutlineOptions,
} from "./outline.ts";
export { createMockSavaletdClient, type MockDataset } from "./mock-client.ts";
export { createLocalKnowledgeClient } from "./knowledge-client.ts";
export {
  createHttpSavaletdClient,
  IpcClientError,
  ipcDenialCode,
  type HttpSavaletdClientOptions,
} from "./http-client.ts";
export {
  buildSqliteFtsQuery,
  buildSqliteRelaxedFtsQuery,
  createResilientSavaletdClient,
  createSqliteReadonlySavaletdClient,
  type RelaxedSqliteFtsQuery,
  type ResilientClientMode,
  type ResilientSavaletdClient,
  type ResilientSavaletdClientOptions,
  type SqliteEmbeddingEndpoint,
  type SqliteReadonlyClientOptions,
} from "./sqlite-client.ts";
export {
  createCoreClient, type CoreClient, type CoreRuntimeState, type RuntimeRequest, type CoreAttachment,
  type PersonalRequest, type PersonalKey, type CoreDocument,
} from "./core.ts";
