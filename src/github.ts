import { readFile } from "node:fs/promises";
import { config } from "./config.js";
import { run, runOrThrow } from "./sh.js";

/** Infer `owner/name` from the local repo's origin remote if not set explicitly. */
export async function resolveGithubRepo(): Promise<string> {
  if (config.githubRepo) return config.githubRepo;
  const url = await runOrThrow("git", ["remote", "get-url", "origin"], {
    cwd: config.targetRepo,
  });
  // Supports: git@github.com:owner/name.git, https://github.com/owner/name(.git)
  const m = url.match(/github\.com[:/]([^/]+\/[^/\s]+?)(?:\.git)?$/);
  if (!m || !m[1]) {
    throw new Error(`could not parse GitHub repo from origin remote: ${url}`);
  }
  config.githubRepo = m[1];
  return config.githubRepo;
}

export type PullRequest = {
  number: number;
  title: string;
  url: string;
  headRefName: string;
  baseRefName: string;
  author: { login: string };
  body?: string;
};

export type ReviewFilter =
  | { kind: "label"; label: string }
  | { kind: "all" }
  | { kind: "requested" };

/** PRs in GITHUB_REPO matching the chosen filter. */
export async function fetchReviewablePRs(filter: ReviewFilter): Promise<PullRequest[]> {
  await resolveGithubRepo();
  const args = [
    "pr",
    "list",
    "--repo",
    config.githubRepo,
    "--state",
    "open",
    "--json",
    "number,title,url,headRefName,baseRefName,author",
  ];
  if (filter.kind === "label") {
    args.push("--label", filter.label);
  } else if (filter.kind === "requested") {
    // --search goes through GitHub's search API; must include repo: qualifier.
    args.push(
      "--search",
      `repo:${config.githubRepo} is:pr is:open review-requested:@me`,
    );
  }
  const json = await runOrThrow("gh", args);
  return JSON.parse(json) as PullRequest[];
}

export async function fetchPRBody(prNumber: number): Promise<string> {
  const json = await runOrThrow("gh", [
    "pr",
    "view",
    String(prNumber),
    "--repo",
    config.githubRepo,
    "--json",
    "body",
  ]);
  const parsed = JSON.parse(json) as { body?: string };
  return parsed.body ?? "";
}

/**
 * Post a structured review. The JSON file must match GitHub's
 * POST /repos/{o}/{r}/pulls/{n}/reviews body shape:
 *   { body, event, comments: [{path, line, side, body}] }
 *
 * If line-level comments are rejected (usually because a line is outside the diff),
 * falls back to a summary-only review so the feedback still lands.
 */
export async function postStructuredReview(
  prNumber: number,
  reviewJsonFile: string,
): Promise<void> {
  const [owner, name] = config.githubRepo.split("/");
  const endpoint = `repos/${owner}/${name}/pulls/${prNumber}/reviews`;

  const first = await run("gh", ["api", endpoint, "-X", "POST", "--input", reviewJsonFile]);
  if (first.code === 0) return;

  const raw = JSON.parse(await readFile(reviewJsonFile, "utf8")) as {
    body?: string;
    summary?: string;
    event?: string;
    comments?: unknown[];
  };

  // GitHub refuses self-approval and self-request-changes. Downgrade to COMMENT and retry.
  const isSelfReviewError = /can not approve|can not request changes/i.test(first.stderr);
  if (isSelfReviewError && raw.event !== "COMMENT") {
    console.warn(
      `[PR #${prNumber}] cannot ${raw.event} own PR — retrying as COMMENT.`,
    );
    const downgraded = { ...raw, event: "COMMENT" };
    const retry = await run("gh", ["api", endpoint, "-X", "POST", "--input", "-"], {
      input: JSON.stringify(downgraded),
    });
    if (retry.code === 0) return;
    console.warn(
      `[PR #${prNumber}] downgraded review still rejected: ${retry.stderr.trim()}`,
    );
  } else {
    console.warn(
      `[PR #${prNumber}] structured review rejected, falling back to summary-only. stderr: ${first.stderr.trim()}`,
    );
  }

  // Final fallback: summary-only review, drop inline comments entirely.
  const fallbackBody = {
    body:
      (raw.body || raw.summary || "Automated review") +
      "\n\n_(line-level comments were dropped because at least one was outside the diff)_",
    event: "COMMENT",
  };
  await runOrThrow("gh", ["api", endpoint, "-X", "POST", "--input", "-"], {
    input: JSON.stringify(fallbackBody),
  });
}

export async function removeLabel(prNumber: number, label: string): Promise<void> {
  await run("gh", [
    "pr",
    "edit",
    String(prNumber),
    "--repo",
    config.githubRepo,
    "--remove-label",
    label,
  ]);
}

export async function addLabel(prNumber: number, label: string): Promise<void> {
  await run("gh", [
    "pr",
    "edit",
    String(prNumber),
    "--repo",
    config.githubRepo,
    "--add-label",
    label,
  ]);
}
