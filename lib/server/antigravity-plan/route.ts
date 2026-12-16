/** HTTP for the Gemini (Antigravity sign-in) routes (`app/api/antigravity-plan/*`). */
import 'server-only';

import en from '@/lib/i18n/locales/en-US.json';
import { createLogger } from '@/lib/logger';
import { apiError, providerActionResponse } from '@/lib/server/api-response';
import { isPersonalInstallationOwner } from '@/lib/server/identity';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

const log = createLogger('Antigravity Plan');

/**
 * Run a settings request: same-origin, for the owner of a personal
 * installation, never cached. A failure the owner can act on answers with
 * its fixed, translatable message.
 */
export function antigravityPlanRoute(
  request: Request,
  handle: () => Promise<Response>,
): Promise<Response> {
  return withRequestOwner(request, async (principal, headers) => {
    headers.set('cache-control', 'no-store');
    const respond = (response: Response) => {
      headers.forEach((value, key) => response.headers.set(key, value));
      return response;
    };
    const site = request.headers.get('sec-fetch-site');
    if (site && site !== 'same-origin') {
      return respond(apiError('INVALID_REQUEST', 403, 'Cross-origin requests are refused.'));
    }
    if (!isPersonalInstallationOwner(principal)) {
      return respond(
        apiError(
          'PROVIDER_DISABLED',
          403,
          en.settings.antigravityPlan.unavailableNotPersonal,
          undefined,
          'unavailable',
        ),
      );
    }
    try {
      return respond(await handle());
    } catch (error) {
      const action = providerActionResponse(error);
      if (action) return respond(action);
      log.error('Antigravity plan route failed:', error);
      return respond(apiError('INTERNAL_ERROR', 500, 'The request could not be completed.'));
    }
  });
}
