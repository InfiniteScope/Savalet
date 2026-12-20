// These names route reads to the document parser. They never authorize
// writes, classify arbitrary bytes or replace MIME/header validation.
export const PARSED_EXTENSIONS = ["pdf", "doc", "docx", "ppt", "pptx", "xlsx", "epub", "ipynb", "png", "jpg", "jpeg"] as const;
const extension = "(?:" + PARSED_EXTENSIONS.join("|") + ")";
export const PARSED_DOCUMENT_NAME = new RegExp(String.raw`[\p{L}\p{N}_-]\.` + extension + "(?![a-z0-9_-])", "iu");
export const PARSED_DOCUMENT_PATH = new RegExp("\\." + extension + "$", "i");
