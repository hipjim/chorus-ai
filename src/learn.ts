import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";
import { resolveGithubRepo } from "./github.js";
import { run, runOrThrow } from "./sh.js";

const SENTINEL_START = "<!-- chorus-learned:start -->";
const SENTINEL_END = "<!-- chorus-learned:end -->";
const INPUT_FILE = ".chorus-learn-input.md";
const OUTPUT_FILE = ".chorus-learn-output.md";
const RULES_FILE = ".claude-review.md";

type ReactionGroup = { content: string; reactors: { totalCount: number } };
type Comment = {
  author: { login: string } | null;
  body: string | null;
  path: string | null;
  line: number | null;
  reactionGroups: ReactionGroup[];
};
type Thread = { isResolved: boolean; comments: { nodes: Comment[] } };
type PR = {
  number: number;
  title: string;
  url: string;
  reviewThreads: { nodes: Thread[] };
};
type GqlResponse = {
  data: {
    viewer: { login: string };
    repository: { pullRequests: { nodes: PR[] } };
  };
};

const GRAPHQL_QUERY = `
query($owner:String!, $name:String!, $prCount:Int!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    pullRequests(states:[MERGED,CLOSED], first:$prCount, orderBy:{field:UPDATED_AT,direction:DESC}) {
      nodes {
        number
        title
        url
        reviewThreads(first:50) {
          nodes {
            isResolved
            comments(first:20) {
              nodes {
                author { login }
                body
                path
                line
                reactionGroups {
                  content
                  reactors { totalCount }
                }
              }
            }
          }
        }
      }
    }
  }
}
`.trim();

// Inline comments we post start with `**Name (Role):**` — set in mergeReviews.
const BOT_PREFIX_RE = /^\*\*[^*]+\([^)]+\):\*\*/;

// Signals that a human replied disagreeing with our comment.
const REJECT_KEYWORDS = [
  "disagree",
  "false positive",
  "wontfix",
  "won't fix",
  "won't do",
  "not applicable",
  "by design",
  "intentional",
  "not a bug",
  "nit",
  "no thanks",
  "ignore this",
  "ignoring",
  "not worth",
  "out of scope",
];

type RejectedComment = {
  prNumber: number;
  prTitle: string;
  path: string | null;
  body: string;
  reason: string;
};

function isBotComment(c: Comment, viewerLogin: string): boolean {
  if (!c.author || c.author.login !== viewerLogin) return false;
  if (!c.body) return false;
  return BOT_PREFIX_RE.test(c.body.trim());
}

function hasDownvote(c: Comment): boolean {
  return c.reactionGroups.some(
    (r) => r.content === "THUMBS_DOWN" && r.reactors.totalCount > 0,
  );
}

function humanReplyKeyword(thread: Thread, viewerLogin: string): string | null {
  for (const c of thread.comments.nodes) {
    if (!c.author || c.author.login === viewerLogin) continue;
    if (!c.body) continue;
    const body = c.body.toLowerCase();
    for (const kw of REJECT_KEYWORDS) {
      if (body.includes(kw)) return kw;
    }
  }
  return null;
}

async function fetchClosedPRs(
  prCount: number,
): Promise<{ viewerLogin: string; prs: PR[] }> {
  const repo = await resolveGithubRepo();
  const [owner, name] = repo.split("/");
  const out = await runOrThrow("gh", [
    "api",
    "graphql",
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-F",
    `prCount=${prCount}`,
    "-f",
    `query=${GRAPHQL_QUERY}`,
  ]);
  const parsed = JSON.parse(out) as GqlResponse;
  return {
    viewerLogin: parsed.data.viewer.login,
    prs: parsed.data.repository.pullRequests.nodes,
  };
}

function classify(prs: PR[], viewerLogin: string): RejectedComment[] {
  const rejected: RejectedComment[] = [];
  for (const pr of prs) {
    for (const thread of pr.reviewThreads.nodes) {
      const botComments = thread.comments.nodes.filter((c) => isBotComment(c, viewerLogin));
      if (botComments.length === 0) continue;
      const replyKw = humanReplyKeyword(thread, viewerLogin);
      for (const c of botComments) {
        let reason: string | null = null;
        if (hasDownvote(c)) reason = "👎 reaction from human";
        else if (replyKw) reason = `human reply contained: "${replyKw}"`;
        if (reason && c.body) {
          rejected.push({
            prNumber: pr.number,
            prTitle: pr.title,
            path: c.path,
            body: c.body,
            reason,
          });
        }
      }
    }
  }
  return rejected;
}

function formatInput(rejected: RejectedComment[]): string {
  const lines: string[] = [
    "# Rejected review comments",
    "",
    "These are inline review comments that AI reviewers posted on this repo's past pull requests, which humans subsequently rejected (via 👎 reaction or a reply indicating disagreement).",
    "",
    `Total: ${rejected.length}`,
    "",
  ];
  for (const r of rejected) {
    lines.push(`## PR #${r.prNumber}: ${r.prTitle}`);
    if (r.path) lines.push(`File: \`${r.path}\``);
    lines.push(`Rejection signal: ${r.reason}`);
    lines.push("");
    lines.push("```");
    lines.push(r.body.trim());
    lines.push("```");
    lines.push("");
  }
  return lines.join("\n");
}

function synthesisPrompt(): string {
  return [
    `You have been given a file \`${INPUT_FILE}\` in the current directory containing inline review comments that AI code reviewers posted on this repo's past pull requests and that humans subsequently rejected.`,
    "",
    "## Your task",
    `1. Read \`${INPUT_FILE}\` in full.`,
    "2. Look for patterns — what kinds of comments keep getting rejected in this specific codebase?",
    "3. Extract **3 to 10 specific, actionable rules** that would prevent similar false positives in future reviews without causing legitimate issues to be missed.",
    "4. Rules must be concrete and grounded in the evidence. Avoid generic platitudes like 'be more thoughtful'.",
    "5. Where useful, you may inspect the actual repo files (you are in the repo root) to ground a rule in the real codebase structure or conventions.",
    "6. If the evidence is thin or contradictory, emit fewer rules. Quality > quantity.",
    "",
    "## Output",
    `Write your rules to \`${OUTPUT_FILE}\` as a markdown bulleted list. No preamble, no headings, no explanation — just the bullets.`,
    "",
    "Example of the shape:",
    "```",
    "- Do not flag missing tests for files under `scripts/` — they are one-off utilities.",
    "- Do not flag `console.log` in files under `src/cli/` — CLI output is intentional.",
    "- Do not suggest extracting helpers when the code is only called once.",
    "```",
  ].join("\n");
}

function mergeRules(existing: string, newRules: string): string {
  const block = [
    SENTINEL_START,
    "<!-- Auto-generated by `npm run learn`. Human edits above this block are preserved; this block is regenerated on each run. -->",
    "",
    newRules.trim(),
    SENTINEL_END,
  ].join("\n");

  if (existing.includes(SENTINEL_START) && existing.includes(SENTINEL_END)) {
    const startIdx = existing.indexOf(SENTINEL_START);
    const endIdx = existing.indexOf(SENTINEL_END) + SENTINEL_END.length;
    const before = existing.substring(0, startIdx).trimEnd();
    const after = existing.substring(endIdx).trimStart();
    return `${before}\n\n${block}\n${after ? `\n${after}` : ""}`.trimEnd() + "\n";
  }

  const header = "## Learned from past reviews";
  const sep = existing.trim() ? "\n\n" : "";
  return `${existing.trimEnd()}${sep}${header}\n\n${block}\n`;
}

export async function runLearn(prCount: number): Promise<void> {
  console.log(`fetching last ${prCount} closed PRs...`);
  const { viewerLogin, prs } = await fetchClosedPRs(prCount);
  console.log(`viewer login: ${viewerLogin}`);
  console.log(`scanning ${prs.length} PRs for rejected bot comments`);

  const rejected = classify(prs, viewerLogin);
  if (rejected.length === 0) {
    console.log("no rejected bot comments found — nothing to learn yet.");
    console.log("(tip: humans need to react 👎 or reply with disagreement keywords for the signal to register)");
    return;
  }
  console.log(`found ${rejected.length} rejected comment(s), synthesizing rules via claude...`);

  const inputPath = join(config.targetRepo, INPUT_FILE);
  const outputPath = join(config.targetRepo, OUTPUT_FILE);
  await writeFile(inputPath, formatInput(rejected));

  try {
    const r = await run(
      config.claudeBin,
      ["-p", synthesisPrompt(), "--dangerously-skip-permissions"],
      { cwd: config.targetRepo, inherit: true },
    );
    if (r.code !== 0) throw new Error(`claude exited with code ${r.code}`);

    let newRules: string;
    try {
      newRules = await readFile(outputPath, "utf8");
    } catch {
      throw new Error(`claude did not produce ${OUTPUT_FILE}`);
    }
    if (!newRules.trim()) {
      console.log("claude returned no rules — nothing actionable to write.");
      return;
    }

    const rulesFilePath = join(config.targetRepo, RULES_FILE);
    let existing = "";
    try {
      existing = await readFile(rulesFilePath, "utf8");
    } catch {
      /* file doesn't exist yet */
    }

    const merged = mergeRules(existing, newRules);
    await writeFile(rulesFilePath, merged);
    console.log(`wrote learned rules to ${rulesFilePath}`);
    console.log("next review will pick these up automatically.");
  } finally {
    await run("rm", ["-f", inputPath, outputPath]);
  }
}
