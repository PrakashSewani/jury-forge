// Where a turn keeps the diff it fetched (WP 1-29): the instance's own database, as an expiring
// artefact (at most 2 MiB, 30 days). A port, so the pipeline never imports the store.

export interface StoredDiff {
  id: string;
  size: number;
  /** Hex SHA-256 of the bytes. */
  sha256: string;
}

export interface DiffSink {
  /** Keeps the diff for the retention period; throws when it is over the artefact cap. */
  put(orgId: string, diff: Uint8Array): Promise<StoredDiff>;
  /** The most bytes `put` accepts. */
  readonly maxBytes: number;
}
