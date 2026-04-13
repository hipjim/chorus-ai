import { assertReviewConfig, config } from "./config.js";
import { runLearn } from "./learn.js";

function parseRepo(): string | undefined {
  const arg = process.argv.find((a) => a.startsWith("--repo="));
  return arg?.split("=")[1];
}

function parsePrCount(): number {
  const arg = process.argv.find((a) => a.startsWith("--prs="));
  if (!arg) return 50;
  const n = Number(arg.split("=")[1]);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`invalid --prs value: ${arg}`);
  return n;
}

async function main(): Promise<void> {
  const repoOverride = parseRepo();
  if (repoOverride) config.targetRepo = repoOverride;
  assertReviewConfig();
  await runLearn(parsePrCount());
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
