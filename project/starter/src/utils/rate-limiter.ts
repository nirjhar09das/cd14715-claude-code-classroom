import { ErrorCodes, ReviewError } from './error-handler.js';

export interface RateLimiterConfig {
  maxRequestsPerMinute: number;
  maxTokensPerMinute: number;
  maxConcurrent: number;
}

export const DEFAULT_RATE_LIMITS: RateLimiterConfig = {
  maxRequestsPerMinute: 50,
  maxTokensPerMinute: 100000,
  maxConcurrent: 5
};

interface RequestRecord {
  timestamp: number;
  tokens: number;
}

export class RateLimiter {
  private readonly config: RateLimiterConfig;
  private requestHistory: RequestRecord[] = [];
  private activeRequests = 0;
  private activeRecords: RequestRecord[] = [];
  private waitQueue: Array<() => void> = [];

  constructor(config: Partial<RateLimiterConfig> = {}) {
    this.config = { ...DEFAULT_RATE_LIMITS, ...config };
    if (
      !Number.isInteger(this.config.maxRequestsPerMinute) ||
      this.config.maxRequestsPerMinute < 1 ||
      !Number.isFinite(this.config.maxTokensPerMinute) ||
      this.config.maxTokensPerMinute < 1 ||
      !Number.isInteger(this.config.maxConcurrent) ||
      this.config.maxConcurrent < 1
    ) {
      throw new ReviewError('Rate limit configuration is invalid', ErrorCodes.INVALID_CONFIG, {
        ...this.config
      });
    }
  }

  async acquire(estimatedTokens = 1000): Promise<void> {
    if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0) {
      throw new ReviewError('Estimated tokens must be a non-negative number', ErrorCodes.INVALID_CONFIG, {
        estimatedTokens
      });
    }
    if (estimatedTokens > this.config.maxTokensPerMinute) {
      throw new ReviewError(
        'A request exceeds the configured tokens-per-minute limit',
        ErrorCodes.INVALID_CONFIG,
        { estimatedTokens, maxTokensPerMinute: this.config.maxTokensPerMinute }
      );
    }

    while (!this.canProceed(estimatedTokens)) {
      if (this.activeRequests >= this.config.maxConcurrent) {
        await this.waitForSlot();
      } else {
        await this.waitForRateLimit(estimatedTokens);
      }
    }

    const record = { timestamp: Date.now(), tokens: estimatedTokens };
    this.activeRequests += 1;
    this.requestHistory.push(record);
    this.activeRecords.push(record);
  }

  release(actualTokens?: number): void {
    if (actualTokens !== undefined) {
      if (!Number.isFinite(actualTokens) || actualTokens < 0) {
        throw new ReviewError('Actual tokens must be a non-negative number', ErrorCodes.INVALID_CONFIG, {
          actualTokens
        });
      }
    }

    const record = this.activeRecords.shift();
    if (!record) return;

    this.activeRequests -= 1;
    if (actualTokens !== undefined) {
      record.tokens = actualTokens;
    }

    const next = this.waitQueue.shift();
    if (next) next();
  }

  getStatus(): {
    activeRequests: number;
    requestsInWindow: number;
    tokensInWindow: number;
    availableRequests: number;
    availableTokens: number;
  } {
    this.pruneOldRecords();
    const requestsInWindow = this.requestHistory.length;
    const tokensInWindow = this.requestHistory.reduce((sum, record) => sum + record.tokens, 0);

    return {
      activeRequests: this.activeRequests,
      requestsInWindow,
      tokensInWindow,
      availableRequests: Math.max(0, this.config.maxRequestsPerMinute - requestsInWindow),
      availableTokens: Math.max(0, this.config.maxTokensPerMinute - tokensInWindow)
    };
  }

  canProceed(estimatedTokens = 1000): boolean {
    this.pruneOldRecords();
    const tokensInWindow = this.requestHistory.reduce((sum, record) => sum + record.tokens, 0);

    return (
      this.activeRequests < this.config.maxConcurrent &&
      this.requestHistory.length < this.config.maxRequestsPerMinute &&
      tokensInWindow + estimatedTokens <= this.config.maxTokensPerMinute
    );
  }

  private async waitForSlot(): Promise<void> {
    await new Promise<void>(resolve => this.waitQueue.push(resolve));
  }

  private async waitForRateLimit(estimatedTokens: number): Promise<void> {
    while (!this.canProceedWithoutConcurrency(estimatedTokens)) {
      this.pruneOldRecords();
      const oldest = this.requestHistory[0];
      if (!oldest) return;

      const untilOldestExpires = oldest.timestamp + 60000 - Date.now() + 10;
      await new Promise(resolve => setTimeout(resolve, Math.min(5000, Math.max(50, untilOldestExpires))));
    }
  }

  private canProceedWithoutConcurrency(estimatedTokens: number): boolean {
    this.pruneOldRecords();
    const tokensInWindow = this.requestHistory.reduce((sum, record) => sum + record.tokens, 0);
    return (
      this.requestHistory.length < this.config.maxRequestsPerMinute &&
      tokensInWindow + estimatedTokens <= this.config.maxTokensPerMinute
    );
  }

  private pruneOldRecords(): void {
    const cutoff = Date.now() - 60000;
    this.requestHistory = this.requestHistory.filter(record => record.timestamp > cutoff);
  }
}

export async function withRateLimit<T>(
  rateLimiter: RateLimiter,
  fn: () => Promise<T>,
  estimatedTokens = 1000
): Promise<T> {
  await rateLimiter.acquire(estimatedTokens);
  try {
    return await fn();
  } finally {
    rateLimiter.release();
  }
}

export const globalRateLimiter = new RateLimiter();
