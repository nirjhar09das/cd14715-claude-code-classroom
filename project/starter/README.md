# Enterprise Multi-Agent Code Review Orchestrator

Review a GitHub pull request with three Claude Agent SDK analyses: code quality, test coverage, and refactoring opportunities. The CLI writes JSON, Markdown, and HTML reports to `reports/`.

## Requirements

- Node.js 18+
- Anthropic API access (or Claude Code SDK Bedrock credentials)
- A GitHub token is optional for public repositories and recommended to avoid low unauthenticated API limits. Private repositories require a token with read access.

## Install

From this directory:

```bash
npm install
```

Or from the repository root, install the `project/starter` workspace.

```bash
npm install --workspace project/starter
```

Copy `.env.example` to `.env` and configure your credentials:

```dotenv
ANTHROPIC_API_KEY=your-key
ANTHROPIC_MODEL=claude-sonnet-5-5
GITHUB_TOKEN=your-token
```

`PROJECT_ROOT` is optional; by default the CLI uses this project directory. For Bedrock, configure the environment variables required by Claude Code, including `CLAUDE_CODE_USE_BEDROCK=1` and `AWS_REGION`.

## Run a review

```bash
npm run dev -- <owner> <repo> <pr-number>
```

Example:

```bash
npm run dev -- facebook react 12345
```

Build and run the compiled CLI:

```bash
npm run build
npm start -- <owner> <repo> <pr-number>
```

The GitHub API supplies text patches to the three analyzers. Binary files and files without a patch are listed as skipped in the reports. To avoid sending exceptionally large pull requests in one request, the default combined diff limit is 100,000 characters.

The CLI prints progress while fetching files and while each analyzer runs. An analyzer has a five-minute timeout per attempt.

## Checks

```bash
npm run lint
npm test
```
