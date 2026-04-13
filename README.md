# chorus-ai

Multi-persona AI code review for your PRs, powered by Claude.

`chorus-ai` runs a panel of specialized reviewers — Senior Engineer, Security Engineer, QA, Staff Architect, Performance Engineer — across every pull request in parallel, then merges their findings into a single structured GitHub review with inline comments.

```
[PR #622] running 5 persona(s) at concurrency 2: Sam, Riley, Jordan, Dana, Kai
[PR #622] persona engineer (Sam) → claude (attempt 1)
[PR #622] persona security (Riley) → claude (attempt 1)
[PR #622] persona tester (Jordan) → claude (attempt 1)
...
[PR #622] review posted (7 inline comments)
```

## How it works

1. Polls GitHub for PRs matching a filter (label, requested reviewer, or all open).
2. For each PR, fetches the diff into a local git worktree.
3. Fans out N `claude` subprocesses in parallel — one per persona — each with its own focused system prompt, voice, and rules.
4. Each persona writes structured JSON findings into its own file.
5. Merges the findings into a single review: concatenated summaries attributed to each reviewer, inline comments deduplicated by `{path, line}` keeping the highest severity.
6. Posts it to GitHub as a single structured review via the `pulls/reviews` API.

## Key features

- **Multi-persona panel** — 5 built-in reviewers, each with a distinct role, voice, and focus area. Stay-in-your-lane instructions prevent duplication.
- **Custom personas** — drop `.claude-review-personas.json` in the target repo to add or override reviewers.
- **Repo-specific rules** — `.claude-review.md` in the target repo is injected into every persona's prompt.
- **Learning loop** — `npm run learn` scans past PR reviews, detects which bot comments humans rejected, and auto-appends rules to `.claude-review.md` so future reviews get sharper.
- **Inline comments** — not just a bulk summary; line-level feedback via GitHub's structured review API, with automatic fallback if a line falls outside the diff.
- **HEAD-SHA dedupe** — a PR is re-reviewed only when the author pushes new commits.
- **Concurrency + retry** — configurable parallelism with exponential backoff, so subscription rate limits don't nuke a review.
- **Subscription auth** — shells out to `claude -p`, which inherits your `claude login` session. No API key needed.

## Prerequisites

- Node.js 20+
- [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) CLI, authenticated (`claude login`)
- [GitHub CLI](https://cli.github.com/) (`gh auth login`)
- A local git checkout of the repo you want reviewed

## Setup

```bash
git clone https://github.com/hipjim/chorus-ai
cd chorus-ai
npm install
cp .env.example .env
# edit .env: set TARGET_REPO to your local repo checkout
```

## Usage

```bash
# Review every PR where you're a requested reviewer
npm start -- --repo=/path/to/repo --requested

# Review every open PR
npm start -- --repo=/path/to/repo --all

# Review only PRs tagged with a label
npm start -- --repo=/path/to/repo --label=claude-review

# Run once and exit (no polling loop)
npm run once -- --repo=/path/to/repo --requested
```

Running specific personas only:

```bash
REVIEW_PERSONAS=engineer,security npm start -- --repo=/path/to/repo --requested
```

## Built-in personas

| id | Name | Role |
|---|---|---|
| `engineer` | Sam | Senior Software Engineer — logic bugs, edge cases, error handling |
| `security` | Riley | Security Engineer — auth, input validation, injection, secrets |
| `tester` | Jordan | QA / Test Engineer — coverage gaps, weak assertions, flaky patterns |
| `architect` | Dana | Staff Architect — module boundaries, premature abstraction, scalability |
| `performance` | Kai | Performance Engineer — N+1s, memory, hot paths, caching |

## Custom personas

Create `.claude-review-personas.json` in your target repo. Same shape as the built-ins; personas are merged by `id` so you can override or extend.

```json
[
  {
    "id": "accessibility",
    "name": "Morgan",
    "role": "Accessibility Specialist",
    "bio": "Ships WCAG 2.1 AA or nothing.",
    "voice": "specific, standards-citing",
    "focus": "ARIA, keyboard nav, color contrast, screen readers",
    "rules": [
      "Flag any interactive element without an accessible name or keyboard handler.",
      "Flag images without alt text.",
      "Flag color-only state indicators."
    ]
  }
]
```

## Repo-specific review rules

Drop a `.claude-review.md` in your target repo with house conventions — it gets injected into every persona's system prompt. Examples:

```markdown
- Never flag missing tests for files under `scripts/`.
- Our error-handling convention is `Result<T, E>`; flag thrown errors in domain code.
- Database queries must go through `db/query.ts` — flag direct `knex(...)` calls.
```

## Learning loop

`chorus-ai` can learn from past rejected feedback and auto-update `.claude-review.md`:

```bash
npm run learn -- --repo=/path/to/repo --prs=50
```

**How it works**:

1. Walks the last N closed/merged PRs (default 50) via the GitHub GraphQL API.
2. Finds inline comments the bot posted (identified by the `**Name (Role):**` prefix) and checks each for rejection signals:
   - 👎 reaction from a human
   - A reply in the same thread containing words like `disagree`, `false positive`, `wontfix`, `by design`, `nit`, `out of scope`, `not applicable`, etc.
3. Feeds every rejected comment (with file paths and original bodies) into a single `claude -p` call with a synthesis prompt: *"look at what got rejected, extract 3–10 specific actionable rules that would prevent similar false positives without missing legitimate issues."*
4. Writes the result into `.claude-review.md` inside a sentinel block:

   ```
   <!-- chorus-learned:start -->
   - Do not flag missing tests for files under scripts/ — they are one-off utilities.
   - Do not suggest extracting helpers when called only once.
   ...
   <!-- chorus-learned:end -->
   ```

   Human-written rules above the block are preserved. Re-running `npm run learn` regenerates only the block.

5. Next review automatically picks up the new rules — no further wiring needed; the learning loop just writes to the existing rules-injection point.

**Tips**:

- The signal only registers on 👎 reactions and disagreement-keyword replies. Teams need to react on the bot's comments (or reply) for the loop to learn anything. Silent-resolve without engagement gives no signal.
- Run it weekly, or after a batch of reviews.
- Inspect the resulting `.claude-review.md` — the human-readable diff is the whole feedback loop.

## Configuration

All via `.env` or environment variables. See [`.env.example`](./.env.example).

| Variable | Default | Description |
|---|---|---|
| `TARGET_REPO` | — | Local path to the git checkout (overridable with `--repo`) |
| `GITHUB_REPO` | auto-detected | `owner/name`; auto-inferred from `origin` remote if unset |
| `BASE_BRANCH` | `main` | Base branch for diffing |
| `POLL_INTERVAL` | `120` | Seconds between polls (ignored with `--once`) |
| `REVIEW_PERSONAS` | all | Comma-separated persona ids |
| `REVIEW_CONCURRENCY` | `2` | Max parallel `claude` processes per PR |
| `REVIEW_RETRY_ATTEMPTS` | `3` | Retries per persona on transient failure |
| `GITHUB_REVIEW_LABEL` | `claude-review` | Label name for label-filter mode |
| `CLAUDE_BIN` | `claude` | Path to the Claude Code CLI |

## Notes on subscription auth

`chorus-ai` shells out to `claude -p "<prompt>"`, which inherits the session from `claude login` — no `ANTHROPIC_API_KEY` required. Subscription plans rate-limit concurrent sessions, which is why `REVIEW_CONCURRENCY` defaults to `2`. Bump it up if you have headroom, or drop to `1` for bulletproof sequential reviews.

## Roadmap

- Test/lint output injected into persona prompts (so reviewers see actual failures)
- File-history context (`git log -p` on hot files)
- Multi-repo fleet mode (one agent watching many repos)
- Per-persona learning (today the loop produces shared rules)

## License

MIT — see [LICENSE](./LICENSE).
