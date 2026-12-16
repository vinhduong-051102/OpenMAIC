import type { AccountModel } from '@/lib/model-settings/account-models';

/**
 * Gemini (Antigravity sign-in) provider (preview): model requests go through
 * the Antigravity CLI (`agy`) that is already signed in with a Google account
 * on the server's machine, over its Agent Client Protocol server
 * (`agy acp`), so the account's plan is used instead of an API key. The
 * server side lives in `lib/server/antigravity-plan`. OpenMAIC never reads,
 * stores or sends the CLI's sign-in: the CLI keeps it and uses it itself.
 *
 * The models are the ones the CLI offers the signed-in account, read from
 * it; nothing is listed in code. Google offers no official way for other
 * apps to use a Google plan through Antigravity (see the docs page).
 */

/** The provider's registry id (`lib/ai/providers.ts`). */
export const ANTIGRAVITY_PLAN_PROVIDER_ID = 'antigravity-plan';

/** Where the account owner manages the Google plan. */
export const ANTIGRAVITY_USAGE_SETTINGS_URL = 'https://one.google.com/';

export const ANTIGRAVITY_PLAN_API = {
  status: '/api/antigravity-plan/status',
  models: '/api/antigravity-plan/models',
} as const;

/** Why the provider cannot be offered here. */
export type AntigravityPlanUnavailableReason = 'disabled' | 'not-personal-installation';

/**
 * - `connected`: the CLI is installed, signed in, and opened a session.
 * - `signed-out`: the CLI is installed but not signed in (run `agy` there and sign in with Google).
 * - `cli-missing`: the CLI was not found or did not answer.
 */
export type AntigravityPlanConnectionState = 'connected' | 'signed-out' | 'cli-missing';

export interface AntigravityPlanStatus {
  available: boolean;
  reason?: AntigravityPlanUnavailableReason;
  state: AntigravityPlanConnectionState;
}

export type AntigravityPlanModel = AccountModel;
