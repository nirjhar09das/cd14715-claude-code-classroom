import { query } from '@anthropic-ai/claude-agent-sdk';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  codeQualityAgentOutputSchema,
  refactoringAgentOutputSchema,
  reviewAgents,
  testCoverageAgentOutputSchema,
  type ReviewAgent
} from './agents/index.js';
import {
  type CodeQualityResult,
  type RefactoringSuggestion,
  type TestCoverageResult
} from './types/analysis-results.js';
import { ReviewReportSchema, type ReviewReport } from './types/report-types.js';
import { buildReviewPrompt, type PullRequestChange } from './prompts/index.js';
import {
  ErrorCodes,
  RateLimiter,
  ReviewError,
  withRateLimit,
  withRetry,
  withTimeout,
  type RateLimiterConfig
} from './utils/index.js';
import { buildSdkEnv } from './utils/sdk-env.js';
import { logger } from './utils/logger.js';

const GITHUB_API = 'https://api.github.com';
const MAX_DIFF_CHARACTERS = 100000;
const DEFAULT_PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface OrchestratorOptions {
  rateLimits?: Partial<RateLimiterConfig>;
  githubToken?: string;
  model?: string;
  projectRoot?: string;
  maxDiffCharacters?: number;
  githubFetch?: typeof fetch;
}

interface GitHubPullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

interface SkippedFile {
  file: string;
  reason: string;
}

export async function fetchPullRequestFiles(
  owner: string,
  repo: string,
  prNumber: number,
  token?: string,
  fetcher: typeof fetch = fetch
): Promise<GitHubPullRequestFile[]> {
  const files: GitHubPullRequestFile[] = [];
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'claude-multiagent-code-review'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  for (let page = 1; ; page += 1) {
    const url = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
      `/pulls/${prNumber}/files?per_page=100&page=${page}`;
    let response: Response;
    try {
      response = await fetcher(url, {
        headers,
        signal: AbortSignal.timeout(30000)
      });
    } catch (error) {
      throw new ReviewError(
        `Could not fetch pull request files from GitHub: ${error instanceof Error ? error.message : String(error)}`,
        ErrorCodes.GITHUB_API_ERROR,
        { owner, repo, prNumber, page }
      );
    }

    if (!response.ok) {
      const details = (await response.text()).slice(0, 500);
      const code = response.status === 404
        ? ErrorCodes.PR_NOT_FOUND
        : response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0'
          ? ErrorCodes.RATE_LIMITED
          : ErrorCodes.GITHUB_API_ERROR;
      throw new ReviewError(
        `GitHub returned ${response.status} while fetching pull request files` +
          (details ? `: ${details}` : ''),
        code,
        { owner, repo, prNumber, page, status: response.status }
      );
    }

    const body: unknown = await response.json();
    if (
      !Array.isArray(body) ||
      !body.every(file =>
        typeof file === 'object' &&
        file !== null &&
        typeof file.filename === 'string' &&
        typeof file.status === 'string' &&
        typeof file.additions === 'number' &&
        typeof file.deletions === 'number' &&
        (file.patch === undefined || typeof file.patch === 'string')
      )
    ) {
      throw new ReviewError('GitHub returned an invalid pull request file list', ErrorCodes.GITHUB_API_ERROR, {
        owner,
        repo,
        prNumber,
        page
      });
    }

    files.push(...body as GitHubPullRequestFile[]);
    if (body.length < 100) return files;
  }
}

async function runAgent<T extends { file: string }>(
  agent: ReviewAgent,
  resultSchema: z.ZodType<{ reviews: T[] }>,
  changes: PullRequestChange[],
  model: string,
  projectRoot: string,
  rateLimiter: RateLimiter
): Promise<T[]> {
  const prompt = buildReviewPrompt(agent, changes);
  const estimatedTokens = Math.max(1000, Math.ceil(prompt.length / 4));
  const startedAt = Date.now();

  console.log(`[${agent.name}] started`);
  try {
    const reviews = await withRetry(
      () => withRateLimit(rateLimiter, async () => {
        const abortController = new AbortController();
        try {
          return await withTimeout(async () => {
            let structuredOutput: unknown;
            for await (const message of query({
              prompt,
              options: {
                model,
                cwd: projectRoot,
                env: buildSdkEnv(),
                abortController,
                allowedTools: [],
                maxTurns: 2,
                outputFormat: {
                  type: 'json_schema',
                  schema: agent.jsonSchema
                }
              }
            })) {
              if (message.type !== 'result') continue;
              if (message.subtype !== 'success') {
                throw new ReviewError(
                  `${agent.name} failed: ${message.subtype}`,
                  ErrorCodes.AGENT_FAILED,
                  { agent: agent.name, subtype: message.subtype }
                );
              }
              structuredOutput = message.structured_output;
            }

            if (structuredOutput === undefined) {
              throw new ReviewError(
                `${agent.name} returned no structured output`,
                ErrorCodes.STRUCTURED_OUTPUT_FAILED,
                { agent: agent.name }
              );
            }

            try {
              return resultSchema.parse(structuredOutput).reviews;
            } catch (error) {
              throw new ReviewError(
                `${agent.name} returned output that did not match its schema`,
                ErrorCodes.STRUCTURED_OUTPUT_FAILED,
                { agent: agent.name, cause: error instanceof Error ? error.message : String(error) }
              );
            }
          }, 5 * 60 * 1000, `${agent.name} timed out`);
        } catch (error) {
          abortController.abort();
          throw error;
        }
      }, estimatedTokens),
      2,
      1000
    );
    console.log(`[${agent.name}] completed in ${Math.round((Date.now() - startedAt) / 1000)}s`);
    return reviews;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[${agent.name}] failed: ${message}`);
    throw error;
  }
}

function validateAgentResults<T extends { file: string }>(
  agent: ReviewAgent,
  reviews: T[],
  expectedFiles: Set<string>
): Map<string, T> {
  const byFile = new Map<string, T>();
  for (const review of reviews) {
    if (!expectedFiles.has(review.file) || byFile.has(review.file)) {
      throw new ReviewError(
        `${agent.name} returned an unknown or duplicate filename`,
        ErrorCodes.STRUCTURED_OUTPUT_FAILED,
        { agent: agent.name, file: review.file }
      );
    }
    byFile.set(review.file, review);
  }

  if (byFile.size !== expectedFiles.size) {
    const missingFiles = [...expectedFiles].filter(file => !byFile.has(file));
    throw new ReviewError(
      `${agent.name} did not return a result for every reviewed file`,
      ErrorCodes.STRUCTURED_OUTPUT_FAILED,
      { agent: agent.name, missingFiles }
    );
  }
  return byFile;
}

function priorityForImpact(impact: 'low' | 'medium' | 'high'): 'low' | 'medium' | 'high' {
  return impact;
}

export class CodeReviewOrchestrator {
  private readonly rateLimiter: RateLimiter;
  private readonly githubToken?: string;
  private readonly model: string;
  private readonly projectRoot: string;
  private readonly maxDiffCharacters: number;
  private readonly githubFetch: typeof fetch;

  constructor(options: OrchestratorOptions = {}) {
    this.rateLimiter = new RateLimiter(options.rateLimits);
    this.githubToken = options.githubToken || process.env.GITHUB_TOKEN;
    this.model = options.model || process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
    this.projectRoot = resolve(options.projectRoot || DEFAULT_PROJECT_ROOT);
    this.maxDiffCharacters = options.maxDiffCharacters ?? MAX_DIFF_CHARACTERS;
    this.githubFetch = options.githubFetch || fetch;

    if (!Number.isInteger(this.maxDiffCharacters) || this.maxDiffCharacters < 1) {
      throw new ReviewError('maxDiffCharacters must be a positive integer', ErrorCodes.INVALID_CONFIG, {
        maxDiffCharacters: this.maxDiffCharacters
      });
    }
  }

  async reviewPullRequest(owner: string, repo: string, prNumber: number): Promise<ReviewReport> {
    if (
      !/^[A-Za-z0-9_.-]+$/.test(owner) ||
      !/^[A-Za-z0-9_.-]+$/.test(repo) ||
      !Number.isSafeInteger(prNumber) ||
      prNumber < 1
    ) {
      throw new ReviewError('Pull request coordinates are invalid', ErrorCodes.INVALID_CONFIG, {
        owner,
        repo,
        prNumber
      });
    }

    const startedAt = Date.now();
    console.log(`Fetching files for ${owner}/${repo}#${prNumber}...`);
    const files = await fetchPullRequestFiles(owner, repo, prNumber, this.githubToken, this.githubFetch);
    const changes: PullRequestChange[] = [];
    const skippedFiles: SkippedFile[] = [];
    let diffCharacters = 0;

    for (const file of files) {
      if (!file.patch) {
        skippedFiles.push({
          file: file.filename,
          reason: 'GitHub did not provide a textual patch (binary file or diff too large).'
        });
        continue;
      }
      if (diffCharacters + file.patch.length > this.maxDiffCharacters) {
        skippedFiles.push({
          file: file.filename,
          reason: `Not analyzed because the configured diff limit (${this.maxDiffCharacters} characters) was reached.`
        });
        continue;
      }

      diffCharacters += file.patch.length;
      changes.push({
        file: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch
      });
    }

    if (changes.length === 0) {
      throw new ReviewError(
        'This pull request has no reviewable text diffs.',
        ErrorCodes.FILE_NOT_FOUND,
        { owner, repo, prNumber, skippedFiles }
      );
    }
    console.log(
      `Analyzing ${changes.length} text file(s) with three agents; ` +
      `${skippedFiles.length} file(s) will be noted as skipped.`
    );

    const [qualityAgent, coverageAgent, refactoringAgent] = reviewAgents;
    if (!qualityAgent || !coverageAgent || !refactoringAgent) {
      throw new ReviewError('Review agents are not configured correctly', ErrorCodes.INVALID_CONFIG);
    }

    const [qualityReviews, coverageReviews, refactoringReviews] = await Promise.all([
      runAgent<CodeQualityResult>(
        qualityAgent, codeQualityAgentOutputSchema,
        changes, this.model, this.projectRoot, this.rateLimiter
      ),
      runAgent<TestCoverageResult>(
        coverageAgent, testCoverageAgentOutputSchema,
        changes, this.model, this.projectRoot, this.rateLimiter
      ),
      runAgent<RefactoringSuggestion>(
        refactoringAgent, refactoringAgentOutputSchema,
        changes, this.model, this.projectRoot, this.rateLimiter
      )
    ]);

    const expectedFiles = new Set(changes.map(change => change.file));
    const qualityByFile = validateAgentResults(qualityAgent, qualityReviews, expectedFiles);
    const coverageByFile = validateAgentResults(coverageAgent, coverageReviews, expectedFiles);
    const refactoringByFile = validateAgentResults(refactoringAgent, refactoringReviews, expectedFiles);

    const fileReviews = changes.map(({ file }) => ({
      file,
      codeQuality: qualityByFile.get(file)!,
      testCoverage: coverageByFile.get(file)!,
      refactorings: refactoringByFile.get(file)!
    }));
    const recommendations: ReviewReport['recommendations'] = [];

    for (const review of fileReviews) {
      for (const issue of review.codeQuality.issues) {
        recommendations.push({
          priority: issue.severity === 'info' ? 'low' : issue.severity,
          category: issue.category,
          description: `Line ${issue.line}: ${issue.description} Suggestion: ${issue.suggestion}`,
          files: [review.file]
        });
      }
      for (const path of review.testCoverage.untestedPaths) {
        recommendations.push({
          priority: path.priority,
          category: 'test coverage',
          description: `${path.location}: ${path.reasoning} Suggested test: ${path.suggestedTest}`,
          files: [review.file]
        });
      }
      for (const suggestion of review.refactorings.suggestions) {
        recommendations.push({
          priority: priorityForImpact(suggestion.impact),
          category: 'refactoring',
          description: suggestion.description,
          files: [review.file]
        });
      }
    }

    recommendations.sort((a, b) => {
      const rank = { critical: 0, high: 1, medium: 2, low: 3 };
      return rank[a.priority] - rank[b.priority];
    });

    const report = ReviewReportSchema.parse({
      pullRequest: { owner, repo, number: prNumber },
      fileReviews,
      summary: {
        totalFiles: fileReviews.length,
        overallScore: Math.round(
          fileReviews.reduce((sum, review) => sum + review.codeQuality.overallScore, 0) /
          fileReviews.length
        ),
        criticalIssues: fileReviews.reduce(
          (sum, review) => sum + review.codeQuality.issues.filter(issue => issue.severity === 'critical').length,
          0
        ),
        highPriorityTests: fileReviews.reduce(
          (sum, review) => sum + review.testCoverage.untestedPaths.filter(path => path.priority === 'high').length,
          0
        ),
        refactoringOpportunities: fileReviews.reduce(
          (sum, review) => sum + review.refactorings.suggestions.length,
          0
        )
      },
      recommendations,
      metadata: {
        analyzedAt: new Date().toISOString(),
        duration: Date.now() - startedAt,
        agentVersions: {
          'claude-agent-sdk': this.model,
          [qualityAgent.name]: this.model,
          [coverageAgent.name]: this.model,
          [refactoringAgent.name]: this.model
        },
        skippedFiles
      }
    });

    logger.info('Pull request review completed', {
      owner,
      repo,
      prNumber,
      filesReviewed: fileReviews.length,
      skippedFiles: skippedFiles.length,
      duration: report.metadata.duration
    });
    return report;
  }
}
