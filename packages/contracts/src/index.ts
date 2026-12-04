export * from "./types.ts";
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
