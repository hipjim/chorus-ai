import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";
import {
  fetchPRBody,
  postStructuredReview,
  removeLabel,
  type PullRequest,
  type ReviewFilter,
} from "./github.js";
import { createWorktree, destroyWorktree } from "./git.js";
import { run, runOrThrow } from "./sh.js";
import { lastReviewedSha, markPRReviewed } from "./state.js";
import { loadPersonas, selectPersonas, type Persona } from "./personas.js";
import { mapWithConcurrency, withRetry } from "./pool.js";

const REPO_RULES_FILE = ".claude-review.md";

type Severity = "blocker" | "major" | "minor" | "nit";

type ReviewComment = {
  path: string;
  line: number;
  side?: "LEFT" | "RIGHT";
  body: string;
};

type PersonaReview = {
  body: string;
  event?: "COMMENT" | "REQUEST_CHANGES" | "APPROVE";
  comments?: ReviewComment[];
};

type MergedReview = {
  body: string;
  event: "COMMENT" | "REQUEST_CHANGES" | "APPROVE";
  comments: ReviewComment[];
};

const SEVERITY_RANK: Record<Severity, number> = {
  blocker: 4,
  major: 3,
  minor: 2,
  nit: 1,
};

function severityOf(body: string): Severity {
  const m = body.toLowerCase().match(/\[(blocker|major|minor|nit)\]/);
  return ((m?.[1] as Severity) ?? "minor");
}

function buildPersonaPrompt(
  pr: PullRequest,
  prBody: string,
  persona: Persona,
  repoRules: string,
): string {
  const outFile = `AGENT_REVIEW_${persona.id}.json`;
  return [
    `You are **${persona.name}**, a ${persona.role}.`,
    persona.bio,
    `Voice: ${persona.voice}.`,
    `Focus: ${persona.focus}.`,
    "",
    "You are reviewing a GitHub pull request. Stay in character. Stay in your focus area.",
    "Other reviewers are covering their own focus areas in parallel — do not duplicate their work.",
    "",
    `## PR #${pr.number}: ${pr.title}`,
    `${pr.url}`,
    `Base: ${pr.baseRefName}   Head: ${pr.headRefName}   Author: ${pr.author.login}`,
    "",
    "### PR description",
    prBody.trim() || "(no description provided)",
    "",
    ...(repoRules.trim()
      ? ["## Repo-specific review rules (from .claude-review.md)", repoRules.trim(), ""]
      : []),
    "## Your environment",
    "The PR branch is checked out in the current working directory.",
    `Base branch available as \`origin/${pr.baseRefName}\`.`,
    "Useful commands:",
    `  git diff origin/${pr.baseRefName}...HEAD`,
    `  git diff origin/${pr.baseRefName}...HEAD -- <file>`,
    `  git log origin/${pr.baseRefName}..HEAD`,
    "",
    `## ${persona.name}'s review rules`,
    ...persona.rules.map((r) => `- ${r}`),
    "",
    "## Task",
    "1. Inspect the diff and read changed files in full for context.",
    "2. Find issues ONLY within your focus area. If the PR is clean from your angle, say so briefly and stop.",
    `3. Write your findings to \`${outFile}\` in the current directory.`,
    "4. Do NOT modify source files. Do NOT commit.",
    "",
    `## ${outFile} schema`,
    "Valid JSON matching GitHub's pulls/reviews API body:",
    "",
    "```json",
    "{",
    `  "body": "1-2 sentence summary in your voice",`,
    `  "event": "COMMENT",`,
    `  "comments": [`,
    `    { "path": "src/foo.ts", "line": 42, "side": "RIGHT", "body": "**[major]** ..." }`,
    `  ]`,
    "}",
    "```",
    "",
    "Rules:",
    "- Each comment's `line` MUST be a line present in the diff on the given `side` (`RIGHT` = new file). Do not guess — if unsure, put the feedback in `body` instead.",
    "- Prefix every comment body with severity: **[blocker]**, **[major]**, **[minor]**, or **[nit]**.",
    `- If you find nothing, emit \`{"body": "LGTM from ${persona.name}'s perspective.", "event": "COMMENT", "comments": []}\`.`,
    "- `event` is `COMMENT` unless you alone find a blocker in your focus area (then `REQUEST_CHANGES`). Never `APPROVE` — approval is decided across all reviewers.",
    "- Do not invent issues to look useful. A short, honest review is better than a padded one.",
  ].join("\n");
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function loadRepoRules(worktreePath: string): Promise<string> {
  const path = join(worktreePath, REPO_RULES_FILE);
  if (!(await exists(path))) return "";
  return readFile(path, "utf8");
}

async function runPersona(
  pr: PullRequest,
  prBody: string,
  persona: Persona,
  repoRules: string,
  worktreePath: string,
): Promise<PersonaReview | null> {
  const prompt = buildPersonaPrompt(pr, prBody, persona, repoRules);
  const outPath = join(worktreePath, `AGENT_REVIEW_${persona.id}.json`);

  try {
    return await withRetry(
      async (attempt) => {
        console.log(
          `[PR #${pr.number}] persona ${persona.id} (${persona.name}) → claude (attempt ${attempt})`,
        );
        // Remove stale output from prior attempt so we don't confuse "silent success" with failure.
        await run("rm", ["-f", outPath]);

        const r = await run(
          config.claudeBin,
          ["-p", prompt, "--dangerously-skip-permissions"],
          { cwd: worktreePath, inherit: true },
        );
        if (r.code !== 0) {
          throw new Error(`claude exited with code ${r.code}`);
        }
        if (!(await exists(outPath))) {
          throw new Error(`claude produced no ${outPath}`);
        }
        return JSON.parse(await readFile(outPath, "utf8")) as PersonaReview;
      },
      {
        attempts: config.retryAttempts,
        onRetry: (err, attempt) => {
          console.warn(
            `[PR #${pr.number}] persona ${persona.id} attempt ${attempt} failed, retrying: ${(err as Error).message}`,
          );
        },
      },
    );
  } catch (err) {
    console.error(
      `[PR #${pr.number}] persona ${persona.id} failed after ${config.retryAttempts} attempts: ${(err as Error).message}`,
    );
    return null;
  }
}

function mergeReviews(
  results: { persona: Persona; review: PersonaReview }[],
  totalPersonas: number,
): MergedReview {
  const summaryParts: string[] = [];
  let requestChanges = false;
  const byKey = new Map<string, ReviewComment>();

  for (const { persona, review } of results) {
    const trimmed = (review.body || "").trim();
    if (trimmed) {
      summaryParts.push(`### ${persona.name} — ${persona.role}\n${trimmed}`);
    }
    if (review.event === "REQUEST_CHANGES") requestChanges = true;
    for (const c of review.comments ?? []) {
      if (!c.path || typeof c.line !== "number" || !c.body) continue;
      // Attribute inline comments to the persona in the rendered body.
      const attributed: ReviewComment = {
        ...c,
        body: `**${persona.name} (${persona.role}):** ${c.body}`,
      };
      const key = `${c.path}:${c.line}:${c.side ?? "RIGHT"}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, attributed);
        continue;
      }
      const a = SEVERITY_RANK[severityOf(existing.body)];
      const b = SEVERITY_RANK[severityOf(attributed.body)];
      byKey.set(key, b > a ? attributed : existing);
    }
  }

  const comments = [...byKey.values()];
  const header = "🤖 **Multi-persona review**";
  const body =
    summaryParts.length > 0
      ? `${header}\n\n${summaryParts.join("\n\n")}`
      : `${header} — all reviewers say LGTM.`;

  // Auto-approve only when every persona ran successfully and nobody flagged anything.
  const allSuccessful = results.length === totalPersonas;
  const clean = !requestChanges && comments.length === 0;
  const event: MergedReview["event"] = requestChanges
    ? "REQUEST_CHANGES"
    : allSuccessful && clean
      ? "APPROVE"
      : "COMMENT";

  return { body, event, comments };
}

export async function reviewPR(pr: PullRequest, filter: ReviewFilter): Promise<void> {
  console.log(`[PR #${pr.number}] review start: ${pr.title}`);

  const localBranch = `agent-review/pr-${pr.number}`;

  await runOrThrow("git", ["fetch", "origin", pr.baseRefName], { cwd: config.targetRepo });
  await runOrThrow(
    "git",
    ["fetch", "origin", `pull/${pr.number}/head:${localBranch}`, "--force"],
    { cwd: config.targetRepo },
  );

  const headSha = await runOrThrow("git", ["rev-parse", localBranch], { cwd: config.targetRepo });
  if (filter.kind !== "label") {
    const prior = await lastReviewedSha(config.githubRepo, pr.number);
    if (prior === headSha) {
      console.log(`[PR #${pr.number}] already reviewed at ${headSha.slice(0, 7)}, skipping`);
      return;
    }
  }

  const worktreePath = await createWorktree(`pr-${pr.number}`, localBranch);

  try {
    const [prBody, repoRules, allPersonas] = await Promise.all([
      fetchPRBody(pr.number),
      loadRepoRules(worktreePath),
      loadPersonas(config.targetRepo),
    ]);

    const personas = selectPersonas(allPersonas, config.personas);
    console.log(
      `[PR #${pr.number}] running ${personas.length} persona(s) at concurrency ${config.concurrency}: ${personas.map((p) => p.name).join(", ")}`,
    );

    const results = await mapWithConcurrency(personas, config.concurrency, async (persona) => ({
      persona,
      review: await runPersona(pr, prBody, persona, repoRules, worktreePath),
    }));
    const successful = results.filter(
      (r): r is { persona: Persona; review: PersonaReview } => r.review !== null,
    );

    if (successful.length === 0) {
      throw new Error("all personas failed");
    }

    const merged = mergeReviews(successful, personas.length);
    const reviewFile = join(worktreePath, "AGENT_REVIEW_MERGED.json");
    await writeFile(reviewFile, JSON.stringify(merged, null, 2));

    await postStructuredReview(pr.number, reviewFile);
    await markPRReviewed(config.githubRepo, pr.number, headSha);
    if (filter.kind === "label") {
      await removeLabel(pr.number, filter.label);
    }
    console.log(
      `[PR #${pr.number}] review posted (${merged.event}, ${merged.comments.length} inline comments)`,
    );
  } finally {
    await destroyWorktree(worktreePath, localBranch);
  }
}
