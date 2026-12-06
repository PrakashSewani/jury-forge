// The reviewed files' patches, in the plan's order, from the stored diff (WP 1-31).

import { splitDiff } from '@jury-forge/domain';

/** The patches of `order`'s paths, in that order. A path the diff no longer holds is left out. */
export function splitDiffPatches(
  diff: string,
  order: readonly string[],
): { path: string; patch: string }[] {
  const byPath = new Map(splitDiff(diff).map((p) => [p.path, p.patch]));
  const out: { path: string; patch: string }[] = [];
  for (const path of order) {
    const patch = byPath.get(path);
    if (patch !== undefined) out.push({ path, patch });
  }
  return out;
}
