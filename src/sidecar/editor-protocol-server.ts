import {
  EditorProtocolError,
  type EditorErrorResponse,
  type EditorReadyResponse,
  type EditorRefreshedResponse,
  type EditorRequest,
  type EditorResponse,
  type EditorResultsResponse,
  type SearchEditorRequest,
  type SelectEditorRequest,
  type InitializeEditorRequest,
  type EditorSelectedResponse,
  parseEditorRequest,
} from "../core/editor-protocol";
import { SearchResultPublication } from "../core/result-publication";
import { EditorSearchService } from "./editor-search-service";

interface EditorProtocolServerOptions {
  readonly log?: (message: string) => void;
  readonly onResponse: (response: EditorResponse) => void;
  readonly onStopped?: () => void;
  readonly service?: EditorSearchServiceContract;
}

export interface EditorSearchServiceContract {
  readonly initialized: boolean;
  dispose(): Promise<void>;
  initialize(request: InitializeEditorRequest): Promise<EditorReadyResponse>;
  recordSelection(request: SelectEditorRequest): EditorSelectedResponse;
  refresh(id: number): Promise<EditorRefreshedResponse>;
  search(request: SearchEditorRequest): EditorResultsResponse;
}

/**
 * Strict protocol dispatcher with a latest-only search mailbox.
 *
 * Non-search requests are independent, but results are guarded by a monotonic
 * input revision. Background refreshes never produce search rows.
 */
export class EditorProtocolServer {
  private cachedResult: EditorResultsResponse | undefined;
  private initializationPromise: Promise<EditorReadyResponse> | undefined;
  private pendingSearch: SearchEditorRequest | undefined;
  private processingSearch = false;
  private readonly publication = new SearchResultPublication();
  private readonly service: EditorSearchServiceContract;
  private stopped = false;

  constructor(private readonly options: EditorProtocolServerOptions) {
    this.service =
      options.service ??
      new EditorSearchService({
        log: options.log,
      });
  }

  acceptLine(line: string): void {
    if (this.stopped || !line.trim()) {
      return;
    }

    let value: unknown;

    try {
      value = JSON.parse(line);
    } catch {
      this.respondError(undefined, "invalid-request", "Request is not valid JSON.");
      return;
    }

    let request: EditorRequest;

    try {
      request = parseEditorRequest(value);
    } catch (error) {
      this.respondError(
        readRequestId(value),
        error instanceof EditorProtocolError &&
          error.message.startsWith("Unsupported protocol version")
          ? "protocol-version"
          : "invalid-request",
        toErrorMessage(error),
      );
      return;
    }

    this.dispatch(request);
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }

    this.stopped = true;
    this.pendingSearch = undefined;

    await this.service.dispose();
    this.options.onStopped?.();
  }

  private dispatch(request: EditorRequest): void {
    switch (request.type) {
      case "initialize":
        if (this.initializationPromise || this.service.initialized) {
          this.respondError(
            request.id,
            "already-initialized",
            "The editor engine is already initialized.",
          );
          return;
        }

        this.initializationPromise = this.service.initialize(request);
        void this.initializationPromise.then(
          (response) => {
            if (this.stopped) {
              return;
            }

            this.options.onResponse(response);
            this.scheduleSearchProcessing();
          },
          (error) => {
            this.initializationPromise = undefined;
            this.pendingSearch = undefined;

            if (this.stopped) {
              return;
            }

            this.respondError(request.id, "internal-error", toErrorMessage(error));
          },
        );
        return;
      case "search":
        this.queueSearch(request);
        return;
      case "select":
        void this.waitUntilInitialized(request.id).then((isReady) => {
          if (!isReady || this.stopped) {
            return;
          }

          try {
            this.options.onResponse(this.service.recordSelection(request));
          } catch (error) {
            this.respondError(request.id, "invalid-request", toErrorMessage(error));
          }
        });
        return;
      case "refresh":
        void this.waitUntilInitialized(request.id).then(async (isReady) => {
          if (!isReady || this.stopped) {
            return;
          }

          try {
            const response = await this.service.refresh(request.id);

            if (!this.stopped) {
              this.options.onResponse(response);
            }
          } catch (error) {
            if (!this.stopped) {
              this.respondError(request.id, "internal-error", toErrorMessage(error));
            }
          }
        });
        return;
      case "shutdown":
        void this.stop().then(() => {
          this.options.onResponse({ id: request.id, type: "stopped" });
        });
    }
  }

  private queueSearch(request: SearchEditorRequest): void {
    if (!this.initializationPromise && !this.service.initialized) {
      this.respondError(request.id, "not-initialized", "Initialize the editor engine first.");
      return;
    }

    if (request.revision < this.publication.revision) {
      this.respondError(
        request.id,
        "invalid-request",
        `Search revision ${request.revision} has been superseded.`,
      );
      return;
    }

    if (request.revision === this.publication.revision) {
      const cached = this.cachedResult;

      if (cached?.revision === request.revision) {
        if (cached.rawQuery !== request.query) {
          this.respondError(
            request.id,
            "invalid-request",
            `Search revision ${request.revision} was already used for different input.`,
          );
          return;
        }

        this.respondError(
          request.id,
          "invalid-request",
          `Search revision ${request.revision} has already published.`,
        );
        return;
      }

      if (this.pendingSearch && this.pendingSearch.query !== request.query) {
        this.respondError(
          request.id,
          "invalid-request",
          `Search revision ${request.revision} is already pending for different input.`,
        );
        return;
      }
    } else {
      this.publication.advanceToRevision(request.revision);
    }

    this.pendingSearch = request;
    this.scheduleSearchProcessing();
  }

  private scheduleSearchProcessing(): void {
    if (this.processingSearch || !this.pendingSearch || this.stopped) {
      return;
    }

    this.processingSearch = true;
    setImmediate(() => {
      void this.processSearchMailbox();
    });
  }

  private async processSearchMailbox(): Promise<void> {
    try {
      const queuedSearch = this.pendingSearch;

      if (!queuedSearch) {
        return;
      }

      if (!(await this.waitUntilInitialized(queuedSearch.id))) {
        // A queued search belongs to the initialization attempt it was
        // submitted behind. If that attempt fails, discard the mailbox
        // atomically instead of re-scheduling it as an uninitialized request.
        this.pendingSearch = undefined;
        return;
      }

      while (this.pendingSearch && !this.stopped) {
        const request = this.pendingSearch;

        this.pendingSearch = undefined;

        if (!this.publication.canPublish(request.revision)) {
          continue;
        }

        let response: EditorResultsResponse;

        try {
          response = this.service.search(request);
        } catch (error) {
          this.respondError(request.id, "internal-error", toErrorMessage(error));
          continue;
        }

        // A newer request may have arrived while the service was waiting for
        // initialization. Never let the older snapshot publish afterwards.
        if (this.publication.revision !== request.revision) {
          continue;
        }

        if (!this.publication.tryPublish(request.revision)) {
          continue;
        }

        this.cachedResult = response;
        this.options.onResponse(response);
      }
    } finally {
      this.processingSearch = false;

      if (this.pendingSearch && !this.stopped) {
        this.scheduleSearchProcessing();
      }
    }
  }

  private async waitUntilInitialized(requestId: number | undefined): Promise<boolean> {
    if (this.service.initialized && !this.initializationPromise) {
      return true;
    }

    if (!this.initializationPromise) {
      this.respondError(requestId, "not-initialized", "Initialize the editor engine first.");
      return false;
    }

    try {
      await this.initializationPromise;
      this.initializationPromise = undefined;
      return !this.stopped;
    } catch {
      return false;
    }
  }

  private respondError(
    id: number | undefined,
    code: EditorErrorResponse["code"],
    message: string,
  ): void {
    this.options.onResponse(
      Object.freeze({
        code,
        ...(id === undefined ? {} : { id }),
        message,
        type: "error",
      }),
    );
  }
}

function readRequestId(value: unknown): number | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const id = (value as Record<string, unknown>).id;

  return Number.isSafeInteger(id) && (id as number) >= 0 ? (id as number) : undefined;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
