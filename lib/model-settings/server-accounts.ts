/**
 * The browser side of `lib/server/model-config/server-adapters.ts`: providers
 * whose account the server signs in to, and whether that account is connected
 * now. Settings and model pickers ask here, so they stay provider neutral;
 * this is the one place that knows which account client serves which entry.
 */
import { useCallback } from 'react';

import { getProvider } from '@/lib/ai/providers';
import { useChatGPTPlanStatus } from '@/lib/chatgpt-plan/client';
import { CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import { useClaudeCodePlanStatus } from '@/lib/claude-code-plan/client';
import { CLAUDE_CODE_PLAN_PROVIDER_ID } from '@/lib/claude-code-plan/shared';
import { useGeminiCliPlanStatus } from '@/lib/gemini-cli-plan/client';
import { GEMINI_CLI_PLAN_PROVIDER_ID } from '@/lib/gemini-cli-plan/shared';
import { useAntigravityPlanStatus } from '@/lib/antigravity-plan/client';
import { ANTIGRAVITY_PLAN_PROVIDER_ID } from '@/lib/antigravity-plan/shared';
import type { ProviderId } from '@/lib/types/provider';

import type { ModelSettingsView } from './client';
import { newProviderId } from './edit';
import { planProvider, type ServiceEntry } from './services';

/** The personal accounts Token Plan can list, in their order there. */
export const PERSONAL_ACCOUNT_REGISTRY_IDS: readonly string[] = [
  CHATGPT_PLAN_PROVIDER_ID,
  CLAUDE_CODE_PLAN_PROVIDER_ID,
  GEMINI_CLI_PLAN_PROVIDER_ID,
  ANTIGRAVITY_PLAN_PROVIDER_ID,
];

function personalAccount(
  view: ModelSettingsView,
  chatEditable: boolean,
  registryId: string,
): ServiceEntry | undefined {
  const provider = planProvider(view, registryId);
  const preset = view.presets.find((entry) => entry.id === registryId);
  // A deployed account is manageable by its personal owner even with keys off or slots locked.
  // Otherwise the server must offer this preset and the workspace must be able to use it.
  if (
    !provider?.accountModelsUrl &&
    (provider?.source === 'deployment' || !view.allowUserKeys || !preset || !chatEditable)
  )
    return undefined;
  return {
    id: provider?.id ?? newProviderId(view, registryId),
    registryId,
    state: provider?.source ?? 'available',
    provider,
    preset,
  };
}

/** The installation's personal accounts, including providers declared under another name. */
export function personalAccountPlans(
  view: ModelSettingsView,
  chatEditable: boolean,
): ServiceEntry[] {
  return PERSONAL_ACCOUNT_REGISTRY_IDS.flatMap((registryId) => {
    const entry = personalAccount(view, chatEditable, registryId);
    return entry ? [entry] : [];
  });
}

/** Whether the server signs in to an account for this registry entry instead of using a key. */
export function isServerAccount(registryId: string | undefined): boolean {
  return (
    registryId !== undefined && getProvider(registryId as ProviderId)?.serverAdapter !== undefined
  );
}

/**
 * The connection state of the accounts the owner can manage. An old provider
 * on a deployment that no longer offers the account needs no status request.
 */
export function useServerAccountConnection(
  registryIds: readonly string[],
): (registryId: string | undefined) => boolean {
  const chatgpt = useChatGPTPlanStatus(registryIds.includes(CHATGPT_PLAN_PROVIDER_ID));
  const claude = useClaudeCodePlanStatus(registryIds.includes(CLAUDE_CODE_PLAN_PROVIDER_ID));
  const chatgptConnected =
    chatgpt.status?.available === true && chatgpt.status.state === 'connected';
  const gemini = useGeminiCliPlanStatus(registryIds.includes(GEMINI_CLI_PLAN_PROVIDER_ID));
  const claudeConnected = claude.status?.available === true && claude.status.state === 'connected';
  const geminiConnected = gemini.status?.available === true && gemini.status.state === 'connected';
  const antigravity = useAntigravityPlanStatus(registryIds.includes(ANTIGRAVITY_PLAN_PROVIDER_ID));
  const antigravityConnected =
    antigravity.status?.available === true && antigravity.status.state === 'connected';
  return useCallback(
    (registryId) =>
      (registryId === CHATGPT_PLAN_PROVIDER_ID && chatgptConnected) ||
      (registryId === CLAUDE_CODE_PLAN_PROVIDER_ID && claudeConnected) ||
      (registryId === GEMINI_CLI_PLAN_PROVIDER_ID && geminiConnected) ||
      (registryId === ANTIGRAVITY_PLAN_PROVIDER_ID && antigravityConnected),
    [chatgptConnected, claudeConnected, geminiConnected, antigravityConnected],
  );
}
