import type { GeminiCliPlanStatus } from '@/lib/gemini-cli-plan/shared';
import { geminiCliPlanAvailability } from '@/lib/server/gemini-cli-plan/availability';
import { geminiCliState } from '@/lib/server/gemini-cli-plan/cli';
import { geminiCliPlanRoute } from '@/lib/server/gemini-cli-plan/route';

export const runtime = 'nodejs';

/**
 * GET /api/gemini-cli-plan/status — whether the provider is offered, and
 * whether the Gemini CLI on this machine is signed in. Nothing about the
 * signed-in account is read or returned.
 */
export function GET(request: Request) {
  return geminiCliPlanRoute(request, async () => {
    const availability = geminiCliPlanAvailability();
    const refresh = new URL(request.url).searchParams.get('refresh') === '1';
    const status: GeminiCliPlanStatus = availability.available
      ? { available: true, state: await geminiCliState({ refresh }) }
      : { available: false, reason: availability.reason, state: 'cli-missing' };
    return Response.json({ success: true, status });
  });
}
