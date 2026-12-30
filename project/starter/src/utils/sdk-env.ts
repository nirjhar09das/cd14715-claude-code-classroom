/**
 * SDK Environment Helper
 *
 * Provides proper environment configuration for the Claude Agent SDK
 * in containerized environments like Vocareum.
 *
 * The Claude Agent SDK spawns child processes that need access to the
 * PATH environment variable to find the `node` executable. In container
 * environments, this isn't always inherited automatically.
 *
 * @see https://github.com/anthropics/claude-code/issues/4383
 */

/**
 * Builds the environment object for Claude Agent SDK's query() function.
 *
 * This ensures that essential environment variables (especially PATH) are
 * properly passed to spawned child processes, preventing "spawn node ENOENT" errors.
 *
 * @example
 * ```typescript
 * import { query } from "@anthropic-ai/claude-agent-sdk";
 * import { buildSdkEnv } from "./utils/sdk-env.js";
 *
 * for await (const message of query({
 *   prompt: generateMessages(userPrompt),
 *   options: {
 *     model: process.env.ANTHROPIC_MODEL,
 *     allowedTools: ["Task"],
 *     agents: subagents,
 *     env: buildSdkEnv(),  // <-- Add this to prevent spawn errors
 *   },
 * })) {
 *   // handle messages
 * }
 * ```
 */
export function buildSdkEnv(): Record<string, string> {
  // Essential environment variables for SDK child process spawning
  const essentialVars = [
    'PATH',
    'SYSTEMROOT',
    'PATHEXT',
    'COMSPEC',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOME',
    'USER',
    'SHELL',
    'TERM',
    'NODE_ENV',
    'CI',
    // Anthropic SDK variables
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK',
    // AWS Bedrock variables (if using Bedrock)
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_REGION',
    'AWS_DEFAULT_REGION',
    'AWS_SESSION_TOKEN',
    'AWS_PROFILE',
    'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_CONFIG_FILE',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_ROLE_ARN',
    'AWS_ROLE_SESSION_NAME',
    'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    // GitHub token for MCP
    'GITHUB_TOKEN',
    'GITHUB_PERSONAL_ACCESS_TOKEN',
  ];

  const env: Record<string, string> = {};

  for (const key of essentialVars) {
    if (process.env[key]) {
      env[key] = process.env[key]!;
    }
  }

  // Ensure PATH is always set (critical for spawn)
  if (!env.PATH && process.env.PATH) {
    env.PATH = process.env.PATH;
  }

  return env;
}

/**
 * Alternative: Get the full process environment with DEBUG filtered out.
 *
 * This is a more permissive approach that passes all environment variables
 * except DEBUG (which can pollute stdout).
 *
 * @example
 * ```typescript
 * options: {
 *   env: getFullSdkEnv(),
 * }
 * ```
 */
export function getFullSdkEnv(): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;

  // Remove DEBUG to prevent stdout pollution
  delete env.DEBUG;

  // Remove NODE_OPTIONS which can cause issues
  delete env.NODE_OPTIONS;

  return env;
}
