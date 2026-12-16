import type { AntigravityPlanUnavailableReason } from '@/lib/antigravity-plan/shared';
import en from '@/lib/i18n/locales/en-US.json';
import { createLogger } from '@/lib/logger';
import { isPersonalInstallation } from '@/lib/server/identity';
import { ProviderActionRequiredError } from '@/lib/server/provider-action';

const log = createLogger('Antigravity Plan');

export type AntigravityPlanAvailability =
  | { available: true }
  | { available: false; reason: AntigravityPlanUnavailableReason };

/** The operator's switch, read on the server at runtime. Off unless set. */
function isEnabled(): boolean {
  const value = process.env.OPENMAIC_ANTIGRAVITY_PLAN_ENABLED;
  return value === 'true' || value === '1';
}

/**
 * The CLI spends the plan of whoever signed it in on this machine, so the
 * provider is offered only when the operator turned it on and the
 * installation is a personal one (single-user sign-in as the sole method).
 * Routes still check that the caller is that installation's owner.
 */
export function antigravityPlanAvailability(): AntigravityPlanAvailability {
  if (!isEnabled()) return { available: false, reason: 'disabled' };
  if (!isPersonalInstallation({ soleMethod: true }))
    return { available: false, reason: 'not-personal-installation' };
  return { available: true };
}

/** Model settings and resolution share the account panel's localized explanation. */
export function antigravityPlanAvailabilityError(): ProviderActionRequiredError | undefined {
  const availability = antigravityPlanAvailability();
  if (availability.available) return undefined;
  const key = availability.reason === 'disabled' ? 'unavailableDisabled' : 'unavailableNotPersonal';
  return new ProviderActionRequiredError(en.settings.antigravityPlan[key], {
    statusCode: 403,
    reason: 'unavailable',
    messageKey: `settings.antigravityPlan.${key}`,
  });
}

/** Startup check: explain why a requested provider stays off. */
export function warnAboutAntigravityPlanConfiguration(): void {
  const availability = antigravityPlanAvailability();
  if (availability.available) {
    log.warn(
      'Gemini (Antigravity sign-in) usage is enabled for this personal installation. Model requests run through the Antigravity CLI (agy) signed in on this machine, so anyone with access to this installation, including anyone you share its ACCESS_CODE with, can spend the plan of that Google account.',
    );
  } else if (availability.reason === 'not-personal-installation') {
    log.warn(
      'OPENMAIC_ANTIGRAVITY_PLAN_ENABLED is set, but this installation is not a personal one, so the Gemini (Antigravity sign-in) provider stays off. It is available with single-user sign-in only.',
    );
  }
}
