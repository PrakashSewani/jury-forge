// Where a turn keeps the diff it fetched, and reads it back (WP 1-29, 1-30): the instance's own database, as an expiring
// artefact (at most 2 MiB, 30 days). A port, so the pipeline never imports the store.

export interface StoredDiff {
  id: string;
  size: number;
  /** Hex SHA-256 of the bytes. */
  sha256: string;
}

export interface DiffStore {
  /** Keeps the diff for the retention period; throws when it is over the artefact cap. */
  put(orgId: string, diff: Uint8Array): Promise<StoredDiff>;
  /** The stored bytes, or null when they are gone (expired, or the org was purged). */
  get(orgId: string, id: string): Promise<Uint8Array | null>;
  /** The most bytes `put` accepts. */
  readonly maxBytes: number;
}
