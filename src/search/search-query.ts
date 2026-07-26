/**
 * Canonical query form shared by ranking and its incremental candidate cache.
 *
 * Workspace paths are stored with POSIX separators even on Windows. Converting
 * pasted backslash paths here keeps cache keys and ranking semantics identical.
 */
export function normalizeSearchQuery(query: string): string {
  return query.trim().replaceAll("\\", "/").toLowerCase();
}
