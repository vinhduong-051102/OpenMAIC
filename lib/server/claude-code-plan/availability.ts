import type { ClaudeCodePlanUnavailableReason } from '@/lib/claude-code-plan/shared';
import en from '@/lib/i18n/locales/en-US.json';
import { createLogger } from '@/lib/logger';
import { isPersonalInstallation } from '@/lib/server/identity';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';

const log = createLogger('Claude Code Plan');

export type ClaudeCodePlanAvailability =
  | { available: true }
  | { available: false; reason: ClaudeCodePlanUnavailableReason };

/** The operator's switch, read on the server at runtime. Off unless set. */
function isEnabled(): boolean {
  const value = process.env.OPENMAIC_CLAUDE_CODE_PLAN_ENABLED;
  return value === 'true' || value === '1';
}

/**
 * The CLI spends the plan of whoever signed it in on this machine, so the
 * provider is offered only when the operator turned it on and the
 * installation is a personal one (single-user sign-in as the sole method).
 * Routes still check that the caller is that installation's owner.
 */
export function claudeCodePlanAvailability(): ClaudeCodePlanAvailability {
  if (!isEnabled()) return { available: false, reason: 'disabled' };
  if (!isPersonalInstallation({ soleMethod: true }))
    return { available: false, reason: 'not-personal-installation' };
  return { available: true };
}

/** Model settings and resolution share the account panel's localized explanation. */
export function claudeCodePlanAvailabilityError(): ProviderActionRequiredError | undefined {
  const availability = claudeCodePlanAvailability();
  if (availability.available) return undefined;
  const key = availability.reason === 'disabled' ? 'unavailableDisabled' : 'unavailableNotPersonal';
  return new ProviderActionRequiredError(en.settings.claudeCodePlan[key], {
    statusCode: 403,
    reason: 'unavailable',
    messageKey: `settings.claudeCodePlan.${key}`,
  });
}

/** Startup check: explain why a requested provider stays off. */
export function warnAboutClaudeCodePlanConfiguration(): void {
  const availability = claudeCodePlanAvailability();
  if (availability.available) {
    log.warn(
      'Claude Code plan usage is enabled for this personal installation. Model requests run through the Claude Code CLI signed in on this machine, so anyone with access to this installation, including anyone you share its ACCESS_CODE with, can spend that Claude plan.',
    );
  } else if (availability.reason === 'not-personal-installation') {
    log.warn(
      'OPENMAIC_CLAUDE_CODE_PLAN_ENABLED is set, but this installation is not a personal one, so the Claude Code plan provider stays off. It is available with single-user sign-in only.',
    );
  }
}
