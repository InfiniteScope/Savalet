export const KNOWLEDGE_ATLAS_MODULE = "@savalet/knowledge-atlas";

export {
  DEFAULT_ATLAS_DATA_DIR,
  computeFilesSnapshot,
  createKnowledgeAtlasService,
  partitionsToAtlasContexts,
  type AtlasPartitionContext,
  type GetOwnerAtlasOptions,
  type GetPublicAtlasOptions,
  type KnowledgeAtlasService,
  type KnowledgeAtlasServiceDeps,
  type PatchOwnerAtlasNodeOptions,
  type RefreshOwnerAtlasOptions,
} from "./service.ts";

export {
  buildFeatureFromSlice,
  extractDocFeatures,
  extractKeywords,
  normalizeTag,
  stemFromRelPath,
  type AtlasDocFeature,
} from "./extract.ts";

export {
  buildDeterministicSemanticDomains,
  buildHybridDomains,
  buildStructureDomains,
  materializeAtlasGraph,
  slugifyId,
  type AtlasSemanticSnapshot,
  type AtlasTaxonomyDomain,
  type AtlasTaxonomyTopic,
} from "./taxonomy.ts";
