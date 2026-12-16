import { afterEach, expect, it, vi } from 'vitest';
import { configureOwnerAuthentication, singleUserAuthMethod } from '@/lib/server/identity';
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';
import {
  geminiCliPlanAvailability,
  geminiCliPlanAvailabilityError,
} from '@/lib/server/gemini-cli-plan/availability';

afterEach(() => {
  resetOwnerAuthenticationForTests();
  vi.unstubAllEnvs();
});

it('stays off unless the operator turns it on', () => {
  vi.stubEnv('OPENMAIC_GEMINI_CLI_PLAN_ENABLED', '');
  vi.stubEnv('OWNER_SINGLE_USER', 'true');
  configureOwnerAuthentication({ methods: [singleUserAuthMethod()] });
  expect(geminiCliPlanAvailability()).toEqual({ available: false, reason: 'disabled' });
  expect(geminiCliPlanAvailabilityError()?.messageKey).toBe(
    'settings.geminiCliPlan.unavailableDisabled',
  );
});

it('is offered when a host registers only its personal owner', () => {
  vi.stubEnv('OPENMAIC_GEMINI_CLI_PLAN_ENABLED', 'true');
  vi.stubEnv('OWNER_SINGLE_USER', 'true');
  configureOwnerAuthentication({ methods: [singleUserAuthMethod()] });
  expect(geminiCliPlanAvailability()).toEqual({ available: true });
  expect(geminiCliPlanAvailabilityError()).toBeUndefined();
});

it('is withheld when the host can authenticate additional owners', () => {
  vi.stubEnv('OPENMAIC_GEMINI_CLI_PLAN_ENABLED', 'true');
  vi.stubEnv('OWNER_SINGLE_USER', 'true');
  configureOwnerAuthentication({
    methods: [
      { name: 'host-session', authenticate: async () => ({ status: 'not-applicable' }) },
      singleUserAuthMethod(),
    ],
  });
  expect(geminiCliPlanAvailability()).toEqual({
    available: false,
    reason: 'not-personal-installation',
  });
  expect(geminiCliPlanAvailabilityError()?.statusCode).toBe(403);
});
