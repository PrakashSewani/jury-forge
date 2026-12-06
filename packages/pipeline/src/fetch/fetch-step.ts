// The first step of a review turn: fetch (WP 1-29; ADR-0027; security.md §9). Reads, from the host,
// what the rest of the turn works from:
//
// - the pull request's facts and its **diff at the head commit** (kept as an expiring artefact);
// - the **instruction files and `.jury-forge.yml` at the BASE commit**, capped and labelled, so a pull
//   request cannot rewrite the rules it is reviewed by: whatever the head branch says about them is
//   never read, and a pull request that edits them is flagged instead.
//
// It writes nothing to the host and decides nothing about the code. Its output is stored with the turn,
// so a retried turn reads it back instead of fetching again.

import {
  type DiffStore,
  type ForgeAdapter,
  ForgeError,
  type ForgeRepo,
  type JobJson,
} from '@jury-forge/contracts';
import {
  CONFIG_PATHS,
  changedPathsOfDiff,
  INSTRUCTION_READ_LIMIT_BYTES,
  type InstructionInput,
  type InstructionSkip,
  MAX_PATH_SPECIFIC_FILES,
  PATH_INSTRUCTIONS_DIR,
  ROOT_INSTRUCTION_PATHS,
  rulesChangedByPr,
  StepFailure,
  selectInstructions,
} from '@jury-forge/domain';
import type { StepContext, StepResult, TurnStep } from '../run-turn.ts';
import { parseRepoConfig } from './repo-config.ts';

export const FETCH_STEP = 'fetch';
/** Where a path-specific instruction directory is walked to, and how many entries it may list. */
const MAX_DIRECTORY_DEPTH = 3;
const MAX_DIRECTORY_ENTRIES = 100;
/** Changed paths listed in the output; a larger pull request is handled by the planner (WP 1-30). */
const MAX_LISTED_PATHS = 3000;

export interface FetchTarget {
  repo: ForgeRepo;
  prNumber: number;
}

export interface FetchStepDeps {
  forge: ForgeAdapter;
  diffs: DiffStore;
  /** Where the turn's pull request is; null when the session is gone. */
  loadTarget: (turn: StepContext['turn']) => Promise<FetchTarget | null>;
}

export function createFetchStep(deps: FetchStepDeps): TurnStep {
  return {
    name: FETCH_STEP,
    input: (context) => ({ turn_id: context.turn.turnId }),
    async run(_input, context): Promise<StepResult> {
      const target = await deps.loadTarget(context.turn);
      if (target === null) throw new StepFailure('terminal', 'pr_not_found');
      return { output: await fetchAll(deps, context, target) };
    },
  };
}

/** A failure of the host as the retry policy's: an outage retries, a refusal does not. */
function asFailure(error: unknown): unknown {
  if (!(error instanceof ForgeError)) return error;
  switch (error.code) {
    case 'unavailable':
    case 'rate_limited':
      return new StepFailure('transient', 'forge_unavailable', undefined, { cause: error });
    case 'not_found':
      return new StepFailure('terminal', 'pr_not_found', undefined, { cause: error });
    case 'unauthorized':
    case 'forbidden':
      return new StepFailure('terminal', 'forge_access', undefined, { cause: error });
    default:
      return new StepFailure('terminal', 'forge_rejected', undefined, { cause: error });
  }
}

async function fetchAll(
  deps: FetchStepDeps,
  context: StepContext,
  target: FetchTarget,
): Promise<JobJson> {
  const { forge } = deps;
  const ref = { repo: target.repo, number: target.prNumber };
  try {
    const pull = await forge.getPullRequest(ref);
    if (pull.state !== 'open') throw new StepFailure('terminal', 'pr_closed');

    // The diff at the head commit.
    let diff: JobJson;
    let changed: string[] = [];
    try {
      const text = await forge.getDiff(ref);
      const bytes = new TextEncoder().encode(text);
      changed = changedPathsOfDiff(text);
      if (bytes.byteLength > deps.diffs.maxBytes) {
        diff = {
          status: 'over_cap',
          bytes: bytes.byteLength,
          files: changed.slice(0, MAX_LISTED_PATHS),
        };
      } else {
        const stored = await deps.diffs.put(context.turn.orgId, bytes);
        diff = {
          status: 'stored',
          artefact_id: stored.id,
          bytes: stored.size,
          sha256: stored.sha256,
          files: changed.slice(0, MAX_LISTED_PATHS),
        };
      }
    } catch (error) {
      // The host will not give a whole diff for a very large change: the planner works from the
      // file count and fetches what it can (WP 1-30). It is not a failure of the turn.
      if (!(error instanceof ForgeError) || error.code !== 'too_large') throw error;
      diff = { status: 'too_large', bytes: null, files: [] };
    }

    // Everything below is read at the BASE commit, never the head.
    const baseSha = pull.baseSha;
    const files = await readInstructionFiles(forge, target.repo, baseSha);
    const selection = selectInstructions(files.found, changed);
    const rules = rulesChangedByPr(changed);
    const config = await readConfig(forge, target.repo, baseSha);

    return {
      pr: {
        number: pull.number,
        title: pull.title,
        body: pull.body,
        head_sha: pull.headSha,
        base_sha: baseSha,
        head_ref: pull.headRef,
        base_ref: pull.baseRef,
        draft: pull.draft,
        from_fork: pull.fromFork,
        author: pull.author.login,
        changed_files: pull.changedFiles,
        additions: pull.additions,
        deletions: pull.deletions,
      },
      diff,
      instructions: {
        base_sha: baseSha,
        files: selection.used.map((u) => ({
          path: u.path,
          apply_to: u.applyTo,
          bytes: u.bytes,
          tokens: u.tokens,
          truncated: u.truncated,
          content: u.content,
        })),
        skipped: [...files.skipped, ...selection.skipped].map((s) => ({
          path: s.path,
          reason: s.reason,
        })),
        changed_by_pr: rules.paths,
        note: rules.note,
      },
      config: {
        path: config.path,
        valid: config.valid,
        warnings: config.warnings,
        note: config.note,
        values: config.config as unknown as JobJson,
      },
    };
  } catch (error) {
    throw asFailure(error);
  }
}

/** The S11 files at a commit: the five fixed ones, and `.github/instructions/**\/*.instructions.md`. */
async function readInstructionFiles(
  forge: ForgeAdapter,
  repo: ForgeRepo,
  sha: string,
): Promise<{ found: InstructionInput[]; skipped: { path: string; reason: InstructionSkip }[] }> {
  const found: InstructionInput[] = [];
  const skipped: { path: string; reason: InstructionSkip }[] = [];
  const read = async (path: string) => {
    const file = await forge.getFile(repo, path, sha, INSTRUCTION_READ_LIMIT_BYTES);
    if (file === null) return;
    if (file.truncated) skipped.push({ path, reason: 'too_large' });
    else found.push({ path, content: file.content });
  };
  for (const path of ROOT_INSTRUCTION_PATHS) await read(path);
  for (const path of await listPathSpecific(forge, repo, sha)) await read(path);
  return { found, skipped };
}

async function listPathSpecific(
  forge: ForgeAdapter,
  repo: ForgeRepo,
  sha: string,
): Promise<string[]> {
  const out: string[] = [];
  let seen = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DIRECTORY_DEPTH || out.length >= MAX_PATH_SPECIFIC_FILES * 2) return;
    const entries = await forge.listDirectory(repo, dir, sha);
    if (entries === null) return;
    for (const entry of entries.sort((a, b) => a.path.localeCompare(b.path))) {
      seen += 1;
      if (seen > MAX_DIRECTORY_ENTRIES) return;
      if (entry.type === 'dir') await walk(entry.path, depth + 1);
      else if (entry.path.endsWith('.instructions.md')) out.push(entry.path);
    }
  };
  await walk(PATH_INSTRUCTIONS_DIR, 0);
  return out;
}

async function readConfig(forge: ForgeAdapter, repo: ForgeRepo, sha: string) {
  for (const path of CONFIG_PATHS) {
    const file = await forge.getFile(repo, path, sha, INSTRUCTION_READ_LIMIT_BYTES);
    if (file === null) continue;
    // A file too big to read is an invalid file, not a missing one.
    return parseRepoConfig(path, file.content, file.truncated);
  }
  return parseRepoConfig(null, null);
}
