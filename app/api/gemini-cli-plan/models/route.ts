import { geminiCliPlanAvailabilityError } from '@/lib/server/gemini-cli-plan/availability';
import { listGeminiCliPlanModels } from '@/lib/server/gemini-cli-plan/model';
import { geminiCliPlanRoute } from '@/lib/server/gemini-cli-plan/route';

export const runtime = 'nodejs';

/** GET /api/gemini-cli-plan/models — the models the signed-in Gemini CLI offers. */
export function GET(request: Request) {
  return geminiCliPlanRoute(request, async () => {
    const problem = geminiCliPlanAvailabilityError();
    if (problem) throw problem;
    const refresh = new URL(request.url).searchParams.get('refresh') === '1';
    return Response.json({ success: true, models: await listGeminiCliPlanModels({ refresh }) });
  });
}
