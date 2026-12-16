import { afterEach, expect, it, vi } from 'vitest';
import { configureOwnerAuthentication, singleUserAuthMethod } from '@/lib/server/identity';
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';
import {
  claudeCodePlanAvailability,
  claudeCodePlanAvailabilityError,
} from '@/lib/server/claude-code-plan/availability';

afterEach(() => {
  resetOwnerAuthenticationForTests();
  vi.unstubAllEnvs();
});

it('stays off unless the operator turns it on', () => {
  vi.stubEnv('OPENMAIC_CLAUDE_CODE_PLAN_ENABLED', '');
  vi.stubEnv('OWNER_SINGLE_USER', 'true');
  configureOwnerAuthentication({ methods: [singleUserAuthMethod()] });
  expect(claudeCodePlanAvailability()).toEqual({ available: false, reason: 'disabled' });
  expect(claudeCodePlanAvailabilityError()?.messageKey).toBe(
    'settings.claudeCodePlan.unavailableDisabled',
  );
});

it('is offered when a host registers only its personal owner', () => {
  vi.stubEnv('OPENMAIC_CLAUDE_CODE_PLAN_ENABLED', 'true');
  vi.stubEnv('OWNER_SINGLE_USER', 'true');
  configureOwnerAuthentication({ methods: [singleUserAuthMethod()] });
  expect(claudeCodePlanAvailability()).toEqual({ available: true });
  expect(claudeCodePlanAvailabilityError()).toBeUndefined();
});

it('is withheld when the host can authenticate additional owners', () => {
  vi.stubEnv('OPENMAIC_CLAUDE_CODE_PLAN_ENABLED', 'true');
  vi.stubEnv('OWNER_SINGLE_USER', 'true');
  configureOwnerAuthentication({
    methods: [
      { name: 'host-session', authenticate: async () => ({ status: 'not-applicable' }) },
      singleUserAuthMethod(),
    ],
  });
  expect(claudeCodePlanAvailability()).toEqual({
    available: false,
    reason: 'not-personal-installation',
  });
  expect(claudeCodePlanAvailabilityError()?.statusCode).toBe(403);
});
