import { describe, expect, it, vi } from 'vitest';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { fetchPullRequestFiles, CodeReviewOrchestrator } from '../src/orchestrator.js';
import { ErrorCodes, ReviewError, withRetry, withTimeout } from '../src/utils/error-handler.js';
import { RateLimiter, withRateLimit } from '../src/utils/rate-limiter.js';
import { ReportGenerator } from '../src/utils/report-generator.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

function mockQueryResult(output: unknown): ReturnType<typeof query> {
  const message = {
    type: 'result',
    subtype: 'success',
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: '',
    total_cost_usd: 0,
    usage: {},
    modelUsage: {},
    permission_denials: [],
    structured_output: output,
    uuid: '00000000-0000-0000-0000-000000000000',
    session_id: 'test-session'
  } as SDKMessage;
  const iterator = (async function* () {
    yield message;
  })();

  return iterator as unknown as ReturnType<typeof query>;
}

describe('CodeReviewOrchestrator', () => {
  it('uses default and custom configuration', () => {
    expect(() => new CodeReviewOrchestrator()).not.toThrow();
    expect(() => new CodeReviewOrchestrator({
      model: 'test-model',
      rateLimits: { maxConcurrent: 2 },
      maxDiffCharacters: 500
    })).not.toThrow();
    expect(() => new CodeReviewOrchestrator({ maxDiffCharacters: 0 })).toThrow(ReviewError);
  });

  it('fetches changed files from the GitHub API with an optional token', async () => {
    let requestUrl = '';
    let requestHeaders = new Headers();
    const fetcher: typeof fetch = async (input, init) => {
      requestUrl = String(input);
      requestHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify([{
        filename: 'src/app.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch: '@@ -1 +1 @@'
      }]), { status: 200 });
    };

    const files = await fetchPullRequestFiles('octo', 'repo', 12, 'token-value', fetcher);

    expect(requestUrl).toContain('/repos/octo/repo/pulls/12/files?');
    expect(requestHeaders.get('authorization')).toBe('Bearer token-value');
    expect(files[0]?.filename).toBe('src/app.ts');
  });

  it('surfaces GitHub API errors with an actionable error code', async () => {
    const fetcher: typeof fetch = async () => new Response('not found', { status: 404 });

    await expect(fetchPullRequestFiles('octo', 'repo', 12, undefined, fetcher))
      .rejects.toMatchObject({ code: ErrorCodes.PR_NOT_FOUND });
  });

  it('runs the three analyses, validates them, and reports skipped files', async () => {
    const mockedQuery = vi.mocked(query);
    mockedQuery.mockImplementation(params => {
      const prompt = typeof params.prompt === 'string' ? params.prompt : '';
      if (prompt.includes('code-quality-analyzer')) {
        return mockQueryResult({
          reviews: [{
            file: 'src/app.ts',
            issues: [{
              line: 2,
              severity: 'critical',
              category: 'security',
              description: '<script>alert(1)</script>',
              suggestion: 'Validate the input.'
            }],
            overallScore: 50,
            summary: 'One critical security issue.'
          }]
        });
      }
      if (prompt.includes('test-coverage-analyzer')) {
        return mockQueryResult({
          reviews: [{
            file: 'src/app.ts',
            hasTests: false,
            testFiles: [],
            untestedPaths: [{
              type: 'branch',
              location: 'input validation',
              priority: 'high',
              reasoning: 'The invalid-input branch is not tested.',
              suggestedTest: 'Pass malformed input.'
            }],
            coverageEstimate: 60,
            summary: 'Add a test for invalid input.'
          }]
        });
      }
      return mockQueryResult({
        reviews: [{
          file: 'src/app.ts',
          suggestions: [],
          summary: 'No refactoring needed.'
        }]
      });
    });

    const githubFetch: typeof fetch = async () => new Response(JSON.stringify([
      {
        filename: 'src/app.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch: '@@ -1 +1 @@\n+const value = input;'
      },
      {
        filename: 'assets/logo.png',
        status: 'added',
        additions: 0,
        deletions: 0
      }
    ]), { status: 200 });
    const orchestrator = new CodeReviewOrchestrator({ githubFetch, model: 'test-model' });

    const report = await orchestrator.reviewPullRequest('octo', 'repo', 12);

    expect(mockedQuery).toHaveBeenCalledTimes(3);
    expect(report.summary).toMatchObject({
      totalFiles: 1,
      overallScore: 50,
      criticalIssues: 1,
      highPriorityTests: 1,
      refactoringOpportunities: 0
    });
    expect(report.metadata.skippedFiles[0]?.file).toBe('assets/logo.png');
    expect(report.recommendations).toHaveLength(2);
    const html = new ReportGenerator().generateHTMLReport(report);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
  });
});

describe('RateLimiter', () => {
  it('tracks request and token limits and releases slots', async () => {
    const limiter = new RateLimiter({
      maxRequestsPerMinute: 1,
      maxTokensPerMinute: 1000,
      maxConcurrent: 1
    });

    expect(limiter.canProceed(1000)).toBe(true);
    await limiter.acquire(1000);
    expect(limiter.canProceed(1)).toBe(false);
    expect(limiter.getStatus()).toMatchObject({
      activeRequests: 1,
      requestsInWindow: 1,
      tokensInWindow: 1000
    });

    limiter.release();
    expect(limiter.getStatus().activeRequests).toBe(0);
  });

  it('releases the request slot when a rate-limited operation rejects', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1 });

    await expect(withRateLimit(limiter, async () => {
      throw new Error('failed');
    })).rejects.toThrow('failed');

    expect(limiter.getStatus().activeRequests).toBe(0);
  });
});

describe('Error handling utilities', () => {
  it('retries failures and returns the successful result', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    let calls = 0;
    try {
      const result = await withRetry(async () => {
        calls += 1;
        if (calls === 1) throw new Error('temporary');
        return 'ok';
      }, 1, 0);

      expect(result).toBe('ok');
      expect(calls).toBe(2);
    } finally {
      random.mockRestore();
    }
  });

  it('reports exhausted retries and timeouts explicitly', async () => {
    await expect(withRetry(async () => {
      throw new Error('unavailable');
    }, 0, 0)).rejects.toMatchObject({ code: ErrorCodes.RETRY_EXHAUSTED });

    await expect(withTimeout(() => new Promise<string>(() => undefined), 5))
      .rejects.toMatchObject({ code: ErrorCodes.AGENT_TIMEOUT });
  });
});
