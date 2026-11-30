/** Resource policy for page-code publication and its retained immutable bytes. */
export const RESOURCE_LIMITS = Object.freeze({
  file_bytes: 8 * 1024 * 1024,
  // A site's retained bytes (still within the account's storage). Large sites stage their assets
  // over several requests (`peers/publication` action `stage`).
  page_bytes: 256 * 1024 * 1024,
  // Bounded by the release op: its file list must fit one 256 KiB control op (~120 B per entry).
  files_per_publication: 2048,
  path_characters: 512,
});
