import type { AccountModel } from '@/lib/model-settings/account-models';

/**
 * Claude Code plan provider (preview): model requests go through the Claude
 * Code CLI that is already signed in on the server's machine, so the person
 * who owns the Claude subscription needs no API key. The server side lives in
 * `lib/server/claude-code-plan`. OpenMAIC never reads, stores or sends the
 * CLI's sign-in: the CLI keeps it and uses it itself.
 */

/** The provider's registry id (`lib/ai/providers.ts`). */
export const CLAUDE_CODE_PLAN_PROVIDER_ID = 'claude-code-plan';

/** Where the account owner reviews the plan's usage. */
export const CLAUDE_USAGE_SETTINGS_URL = 'https://claude.ai/settings/usage';

export const CLAUDE_CODE_PLAN_API = {
  status: '/api/claude-code-plan/status',
  models: '/api/claude-code-plan/models',
} as const;

/** Why the provider cannot be offered here. */
export type ClaudeCodePlanUnavailableReason = 'disabled' | 'not-personal-installation';

/**
 * - `connected`: the CLI is installed and signed in.
 * - `signed-out`: the CLI is installed but not signed in (run `claude` and `/login`).
 * - `cli-missing`: the CLI was not found or did not answer.
 */
export type ClaudeCodePlanConnectionState = 'connected' | 'signed-out' | 'cli-missing';

export interface ClaudeCodePlanStatus {
  available: boolean;
  reason?: ClaudeCodePlanUnavailableReason;
  state: ClaudeCodePlanConnectionState;
}

export type ClaudeCodePlanModel = AccountModel;
