import { antigravityPlanAvailabilityError } from '@/lib/server/antigravity-plan/availability';
import { listAntigravityPlanModels } from '@/lib/server/antigravity-plan/model';
import { antigravityPlanRoute } from '@/lib/server/antigravity-plan/route';

export const runtime = 'nodejs';

/** GET /api/antigravity-plan/models — the models the signed-in Antigravity CLI offers (read from it, not a fixed list). */
export function GET(request: Request) {
  return antigravityPlanRoute(request, async () => {
    const problem = antigravityPlanAvailabilityError();
    if (problem) throw problem;
    const refresh = new URL(request.url).searchParams.get('refresh') === '1';
    return Response.json({ success: true, models: await listAntigravityPlanModels({ refresh }) });
  });
}
