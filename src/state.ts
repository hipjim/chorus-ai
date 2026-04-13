import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const STATE_FILE = ".agent-state.json";

type State = {
  /** repo slug -> PR number -> last reviewed HEAD SHA */
  reviewedPRs: Record<string, Record<string, string>>;
};

const EMPTY: State = { reviewedPRs: {} };

async function load(): Promise<State> {
  try {
    const raw = await readFile(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<State>;
    return { reviewedPRs: parsed.reviewedPRs ?? {} };
  } catch {
    return { reviewedPRs: {} };
  }
}

async function save(state: State): Promise<void> {
  await mkdir(dirname(STATE_FILE) || ".", { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

let cached: State | null = null;

async function get(): Promise<State> {
  if (!cached) cached = await load();
  return cached;
}

export async function lastReviewedSha(repo: string, prNumber: number): Promise<string | null> {
  const s = await get();
  return s.reviewedPRs[repo]?.[String(prNumber)] ?? null;
}

export async function markPRReviewed(
  repo: string,
  prNumber: number,
  headSha: string,
): Promise<void> {
  const s = await get();
  if (!s.reviewedPRs[repo]) s.reviewedPRs[repo] = {};
  s.reviewedPRs[repo][String(prNumber)] = headSha;
  await save(s);
}
