/**
 * Enforces the cross-editor publication invariant: a monotonically increasing
 * input revision may publish at most one immutable result set.
 */
export class SearchResultPublication {
  private currentRevision = 0;
  private publishedRevision: number | undefined;

  get revision(): number {
    return this.currentRevision;
  }

  get published(): number | undefined {
    return this.publishedRevision;
  }

  get isInitialRevisionPending(): boolean {
    return this.currentRevision === 0 && this.publishedRevision === undefined;
  }

  beginInputRevision(): number {
    this.currentRevision += 1;
    return this.currentRevision;
  }

  advanceToRevision(revision: number): boolean {
    if (!Number.isSafeInteger(revision) || revision < 0 || revision <= this.currentRevision) {
      return false;
    }

    this.currentRevision = revision;
    return true;
  }

  canPublish(revision: number): boolean {
    return revision === this.currentRevision && this.publishedRevision !== revision;
  }

  tryPublish(revision: number): boolean {
    if (!this.canPublish(revision)) {
      return false;
    }

    this.publishedRevision = revision;
    return true;
  }
}
