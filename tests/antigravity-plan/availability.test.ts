import { afterEach, expect, it, vi } from 'vitest';
import { configureOwnerAuthentication, singleUserAuthMethod } from '@/lib/server/identity';
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';
import {
  antigravityPlanAvailability,
  antigravityPlanAvailabilityError,
} from '@/lib/server/antigravity-plan/availability';

afterEach(() => {
  resetOwnerAuthenticationForTests();
  vi.unstubAllEnvs();
});

it('stays off unless the operator turns it on', () => {
  vi.stubEnv('OPENMAIC_ANTIGRAVITY_PLAN_ENABLED', '');
  vi.stubEnv('OWNER_SINGLE_USER', 'true');
  configureOwnerAuthentication({ methods: [singleUserAuthMethod()] });
  expect(antigravityPlanAvailability()).toEqual({ available: false, reason: 'disabled' });
  expect(antigravityPlanAvailabilityError()?.messageKey).toBe(
    'settings.antigravityPlan.unavailableDisabled',
  );
});

it('is offered when a host registers only its personal owner', () => {
  vi.stubEnv('OPENMAIC_ANTIGRAVITY_PLAN_ENABLED', 'true');
  vi.stubEnv('OWNER_SINGLE_USER', 'true');
  configureOwnerAuthentication({ methods: [singleUserAuthMethod()] });
  expect(antigravityPlanAvailability()).toEqual({ available: true });
  expect(antigravityPlanAvailabilityError()).toBeUndefined();
});

it('is withheld when the host can authenticate additional owners', () => {
  vi.stubEnv('OPENMAIC_ANTIGRAVITY_PLAN_ENABLED', 'true');
  vi.stubEnv('OWNER_SINGLE_USER', 'true');
  configureOwnerAuthentication({
    methods: [
      { name: 'host-session', authenticate: async () => ({ status: 'not-applicable' }) },
      singleUserAuthMethod(),
    ],
  });
  expect(antigravityPlanAvailability()).toEqual({
    available: false,
    reason: 'not-personal-installation',
  });
  expect(antigravityPlanAvailabilityError()?.statusCode).toBe(403);
});
