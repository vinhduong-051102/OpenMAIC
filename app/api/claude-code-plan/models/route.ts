import { claudeCodePlanAvailabilityError } from '@/lib/server/claude-code-plan/availability';
import { listClaudeCodePlanModels } from '@/lib/server/claude-code-plan/model';
import { claudeCodePlanRoute } from '@/lib/server/claude-code-plan/route';

export const runtime = 'nodejs';

/** GET /api/claude-code-plan/models — the models the signed-in Claude Code CLI offers. */
export function GET(request: Request) {
  return claudeCodePlanRoute(request, async () => {
    const problem = claudeCodePlanAvailabilityError();
    if (problem) throw problem;
    const refresh = new URL(request.url).searchParams.get('refresh') === '1';
    return Response.json({ success: true, models: await listClaudeCodePlanModels({ refresh }) });
  });
}
