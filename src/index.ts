import { assertReviewConfig, config } from "./config.js";
import { fetchReviewablePRs, type ReviewFilter } from "./github.js";
import { reviewPR } from "./reviewer.js";

function log(scope: string, msg: string): void {
  console.log(`${new Date().toISOString()} [${scope}] ${msg}`);
}

function logErr(scope: string, msg: string, err: unknown): void {
  console.error(`${new Date().toISOString()} [${scope}] ${msg}`, err);
}

async function reviewTick(filter: ReviewFilter): Promise<void> {
  const prs = await fetchReviewablePRs(filter);
  if (prs.length === 0) {
    log("review", "no PRs awaiting review");
    return;
  }
  for (const pr of prs) {
    try {
      await reviewPR(pr, filter);
    } catch (err) {
      logErr("review", `[PR #${pr.number}] failed:`, err);
    }
  }
}

function parseRepo(): string | undefined {
  const arg = process.argv.find((a) => a.startsWith("--repo="));
  return arg?.split("=")[1];
}

function parseReviewFilter(): ReviewFilter {
  if (process.argv.includes("--all")) return { kind: "all" };
  if (process.argv.includes("--requested")) return { kind: "requested" };
  const labelArg = process.argv.find((a) => a.startsWith("--label="));
  const label = labelArg?.split("=")[1] ?? config.reviewLabel;
  return { kind: "label", label };
}

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const filter = parseReviewFilter();
  const repoOverride = parseRepo();
  if (repoOverride) config.targetRepo = repoOverride;
  assertReviewConfig();

  const filterDesc = filter.kind === "label" ? `label:${filter.label}` : filter.kind;
  log("main", `starting — repo=${config.targetRepo} filter=${filterDesc} once=${once}`);

  if (once) {
    await reviewTick(filter);
    return;
  }
  while (true) {
    try {
      await reviewTick(filter);
    } catch (err) {
      logErr("main", "tick failed:", err);
    }
    await new Promise((r) => setTimeout(r, config.pollInterval * 1000));
  }
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
