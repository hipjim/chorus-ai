import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";
import { run, runOrThrow } from "./sh.js";

/**
 * Create a clean worktree at `<repo>/.worktrees/<name>` checked out to `branch`.
 * Handles leftover state from prior runs:
 *  - deregisters any pre-existing worktree at that path
 *  - prunes stale worktree metadata
 *  - forces a fresh checkout
 */
export async function createWorktree(name: string, branch: string): Promise<string> {
  const worktreePath = join(config.targetRepo, ".worktrees", name);
  await mkdir(join(config.targetRepo, ".worktrees"), { recursive: true });

  // Best-effort: remove prior worktree registration (ignore errors if none).
  await run("git", ["worktree", "remove", "--force", worktreePath], {
    cwd: config.targetRepo,
  });
  await run("git", ["worktree", "prune"], { cwd: config.targetRepo });

  await runOrThrow(
    "git",
    ["worktree", "add", "--force", worktreePath, branch],
    { cwd: config.targetRepo },
  );
  return worktreePath;
}

export async function createWorktreeFromBase(name: string, branch: string): Promise<string> {
  const worktreePath = join(config.targetRepo, ".worktrees", name);
  await mkdir(join(config.targetRepo, ".worktrees"), { recursive: true });

  await run("git", ["worktree", "remove", "--force", worktreePath], {
    cwd: config.targetRepo,
  });
  await run("git", ["worktree", "prune"], { cwd: config.targetRepo });

  await runOrThrow("git", ["fetch", "origin", config.baseBranch], {
    cwd: config.targetRepo,
  });
  await runOrThrow(
    "git",
    ["worktree", "add", "-B", branch, worktreePath, `origin/${config.baseBranch}`],
    { cwd: config.targetRepo },
  );
  return worktreePath;
}

export async function destroyWorktree(worktreePath: string, branchToDelete?: string): Promise<void> {
  await run("git", ["worktree", "remove", "--force", worktreePath], {
    cwd: config.targetRepo,
  });
  if (branchToDelete) {
    await run("git", ["branch", "-D", branchToDelete], { cwd: config.targetRepo });
  }
}
