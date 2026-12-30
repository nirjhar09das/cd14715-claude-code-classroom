import * as dotenv from 'dotenv';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodeReviewOrchestrator } from './orchestrator.js';
import { ReportGenerator } from './utils/report-generator.js';

const modulePath = fileURLToPath(import.meta.url);
const projectRoot = resolve(dirname(modulePath), '..');
dotenv.config({ path: resolve(projectRoot, '.env') });

function validateArguments(args: string[]): { owner: string; repo: string; prNumber: number } {
  const [owner, repo, prString, ...extra] = args;
  const prNumber = Number(prString);

  if (
    !owner ||
    !repo ||
    !/^[A-Za-z0-9_.-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(repo) ||
    !prString ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    extra.length > 0
  ) {
    throw new Error('Usage: npm run dev -- <owner> <repo> <pr-number>');
  }

  return { owner, repo, prNumber };
}

function validateEnvironment(): void {
  const hasAnthropicCredentials = Boolean(
    process.env.ANTHROPIC_API_KEY ||
    process.env.ANTHROPIC_AUTH_TOKEN
  );
  const usesBedrock = process.env.CLAUDE_CODE_USE_BEDROCK === '1';

  if (!hasAnthropicCredentials && !usesBedrock) {
    throw new Error(
      'Configure ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), ' +
      'or set CLAUDE_CODE_USE_BEDROCK=1 with AWS credentials.'
    );
  }

  if (usesBedrock && !(process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION)) {
    throw new Error('Bedrock requires AWS_REGION or AWS_DEFAULT_REGION.');
  }
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const { owner, repo, prNumber } = validateArguments(args);
  validateEnvironment();
  const { logger } = await import('./utils/logger.js');

  const root = resolve(process.env.PROJECT_ROOT?.trim() || projectRoot);
  const orchestrator = new CodeReviewOrchestrator({
    githubToken: process.env.GITHUB_TOKEN,
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    projectRoot: root
  });

  logger.info('Starting pull request review', { owner, repo, prNumber });
  const report = await orchestrator.reviewPullRequest(owner, repo, prNumber);
  const reportGenerator = new ReportGenerator();
  const reportsDirectory = resolve(root, 'reports');
  const filePrefix = `${owner}-${repo}-pr-${prNumber}`;

  await mkdir(reportsDirectory, { recursive: true });
  await Promise.all([
    writeFile(resolve(reportsDirectory, `${filePrefix}.json`), reportGenerator.generateJSONReport(report)),
    writeFile(resolve(reportsDirectory, `${filePrefix}.md`), reportGenerator.generateMarkdownReport(report)),
    writeFile(resolve(reportsDirectory, `${filePrefix}.html`), reportGenerator.generateHTMLReport(report))
  ]);

  logger.info('Reports written', { reportsDirectory, filePrefix });
  console.log(`Review complete. Reports saved to ${reportsDirectory}`);
}

if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Review failed: ${message}`);
    process.exitCode = 1;
  });
}
