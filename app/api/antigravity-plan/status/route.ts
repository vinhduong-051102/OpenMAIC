import type { AntigravityPlanStatus } from '@/lib/antigravity-plan/shared';
import { antigravityPlanAvailability } from '@/lib/server/antigravity-plan/availability';
import { antigravityState } from '@/lib/server/antigravity-plan/cli';
import { antigravityPlanRoute } from '@/lib/server/antigravity-plan/route';

export const runtime = 'nodejs';

/**
 * GET /api/antigravity-plan/status — whether the provider is offered, and
 * whether the Antigravity CLI on this machine is signed in. Nothing about the
 * signed-in account is read or returned.
 */
export function GET(request: Request) {
  return antigravityPlanRoute(request, async () => {
    const availability = antigravityPlanAvailability();
    const refresh = new URL(request.url).searchParams.get('refresh') === '1';
    const status: AntigravityPlanStatus = availability.available
      ? { available: true, state: (await antigravityState({ refresh })).state }
      : { available: false, reason: availability.reason, state: 'cli-missing' };
    return Response.json({ success: true, status });
  });
}
