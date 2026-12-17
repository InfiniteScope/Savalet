export * from "./types.ts";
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
export {
  createHttpSavaletdClient,
  IpcClientError,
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
