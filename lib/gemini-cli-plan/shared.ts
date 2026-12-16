import type { AccountModel } from '@/lib/model-settings/account-models';

/**
 * Gemini CLI plan provider (preview): model requests go through the Gemini
 * CLI that is already signed in with a Google account on the server's
 * machine, so the account's Gemini plan is used instead of an API key. The
 * server side lives in `lib/server/gemini-cli-plan`. OpenMAIC never reads,
 * stores or sends the CLI's sign-in: the CLI keeps it and uses it itself.
 *
 * Google offers no official way for other apps to use a Gemini plan, and it
 * may refuse requests from the CLI for some accounts (see the docs page).
 */

/** The provider's registry id (`lib/ai/providers.ts`). */
export const GEMINI_CLI_PLAN_PROVIDER_ID = 'gemini-cli-plan';

/** Where the account owner manages the Google plan. */
export const GEMINI_USAGE_SETTINGS_URL = 'https://one.google.com/';

export const GEMINI_CLI_PLAN_API = {
  status: '/api/gemini-cli-plan/status',
  models: '/api/gemini-cli-plan/models',
} as const;

/** Why the provider cannot be offered here. */
export type GeminiCliPlanUnavailableReason = 'disabled' | 'not-personal-installation';

/**
 * - `connected`: the CLI is installed and signed in with a Google account.
 * - `signed-out`: the CLI is installed but not signed in with Google (run `gemini`, choose "Sign in with Google").
 * - `cli-missing`: the CLI was not found or did not answer.
 */
export type GeminiCliPlanConnectionState = 'connected' | 'signed-out' | 'cli-missing';

export interface GeminiCliPlanStatus {
  available: boolean;
  reason?: GeminiCliPlanUnavailableReason;
  state: GeminiCliPlanConnectionState;
}

export type GeminiCliPlanModel = AccountModel;
