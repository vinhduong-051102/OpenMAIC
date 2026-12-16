import type { ClaudeCodePlanStatus } from '@/lib/claude-code-plan/shared';
import { claudeCodePlanAvailability } from '@/lib/server/claude-code-plan/availability';
import { claudeCodeState } from '@/lib/server/claude-code-plan/cli';
import { claudeCodePlanRoute } from '@/lib/server/claude-code-plan/route';

export const runtime = 'nodejs';

/**
 * GET /api/claude-code-plan/status — whether the provider is offered, and
 * whether the Claude Code CLI on this machine is signed in. Nothing about the
 * signed-in account is read or returned.
 */
export function GET(request: Request) {
  return claudeCodePlanRoute(request, async () => {
    const availability = claudeCodePlanAvailability();
    const refresh = new URL(request.url).searchParams.get('refresh') === '1';
    const status: ClaudeCodePlanStatus = availability.available
      ? { available: true, state: await claudeCodeState({ refresh }) }
      : { available: false, reason: availability.reason, state: 'cli-missing' };
    return Response.json({ success: true, status });
  });
}
