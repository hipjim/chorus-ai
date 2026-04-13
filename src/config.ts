import "dotenv/config";

export const config = {
  targetRepo: process.env.TARGET_REPO ?? "",
  baseBranch: process.env.BASE_BRANCH ?? "main",
  pollInterval: Number(process.env.POLL_INTERVAL ?? "120"),
  claudeBin: process.env.CLAUDE_BIN ?? "claude",
  githubRepo: process.env.GITHUB_REPO ?? "",
  reviewLabel: process.env.GITHUB_REVIEW_LABEL ?? "claude-review",
  /** Comma-separated persona ids; empty = all personas. */
  personas: (process.env.REVIEW_PERSONAS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  /** Max concurrent `claude` subprocesses per PR. Subscription plans throttle parallel sessions. */
  concurrency: Number(process.env.REVIEW_CONCURRENCY ?? "2"),
  /** Retry attempts per persona on transient failures. */
  retryAttempts: Number(process.env.REVIEW_RETRY_ATTEMPTS ?? "3"),
};

export function assertReviewConfig(): void {
  if (!config.targetRepo) throw new Error("review mode requires TARGET_REPO or --repo");
}
