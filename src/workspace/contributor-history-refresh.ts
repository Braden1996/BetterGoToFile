/**
 * Record the checked-out commit observed for a repository.
 *
 * The first observation establishes a baseline. Subsequent observations only
 * request a contributor-history refresh when the checked-out commit changed;
 * remote refs, tags, and packed-ref maintenance therefore remain cheap.
 */
export function recordObservedRepoHead(
  observedHeads: Map<string, string | undefined>,
  repoRootPath: string,
  headCommit: string | undefined,
): boolean {
  if (!observedHeads.has(repoRootPath)) {
    observedHeads.set(repoRootPath, headCommit);

    return false;
  }

  if (observedHeads.get(repoRootPath) === headCommit) {
    return false;
  }

  observedHeads.set(repoRootPath, headCommit);

  return true;
}
