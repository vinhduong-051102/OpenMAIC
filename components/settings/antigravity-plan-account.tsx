'use client';

import { useState } from 'react';
import { ExternalLink, Loader2, RefreshCw, TerminalSquare } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { callAntigravityPlan, useAntigravityPlanStatus } from '@/lib/antigravity-plan/client';
import {
  ANTIGRAVITY_PLAN_API,
  ANTIGRAVITY_USAGE_SETTINGS_URL,
  type AntigravityPlanModel,
  type AntigravityPlanStatus,
} from '@/lib/antigravity-plan/shared';
import { useI18n } from '@/lib/hooks/use-i18n';
import { modelSettingsClient } from '@/lib/model-settings/client';

import type { ProviderFields } from './server-settings';

const k = 'settings.antigravityPlan';

function stateKey(status: AntigravityPlanStatus | null): string | undefined {
  if (!status) return undefined;
  if (!status.available)
    return status.reason === 'disabled'
      ? `${k}.unavailableDisabled`
      : `${k}.unavailableNotPersonal`;
  if (status.state === 'connected') return `${k}.connected`;
  return status.state === 'cli-missing' ? `${k}.cliMissing` : `${k}.signedOut`;
}

/**
 * The Antigravity provider's account, in place of a key and an endpoint: the
 * CLI signed in on the server's machine. Signing in happens in that CLI, so
 * this only reports the state, checks again, and saves the models.
 */
export function AntigravityPlanAccount({
  save,
}: {
  save?: (fields: ProviderFields) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const { status, statusFailed, loadStatus } = useAntigravityPlanStatus(true);
  const [busy, setBusy] = useState<'check' | 'models' | null>(null);
  const [error, setError] = useState('');
  const connected = status?.available === true && status.state === 'connected';

  const check = async () => {
    setError('');
    setBusy('check');
    await loadStatus(true);
    setBusy(null);
  };

  /** Save the models on a workspace provider; a deployed one only re-reads the settings. */
  const syncModels = async (refresh: boolean) => {
    setError('');
    setBusy('models');
    const answer = await callAntigravityPlan<{ models: AntigravityPlanModel[] }>(
      refresh ? `${ANTIGRAVITY_PLAN_API.models}?refresh=1` : ANTIGRAVITY_PLAN_API.models,
    );
    if (!answer.ok) {
      setBusy(null);
      await loadStatus(true);
      setError(
        answer.messageKey
          ? t(answer.messageKey, { defaultValue: answer.error })
          : (answer.error ?? t(`${k}.requestFailed`)),
      );
      return;
    }
    if (save) {
      const { models } = answer.data;
      const windows = Object.fromEntries(
        models.flatMap((model) => (model.contextWindow ? [[model.id, model.contextWindow]] : [])),
      );
      await save({
        models: models.length ? models.map((model) => model.id) : null,
        modelContextWindows: Object.keys(windows).length ? windows : null,
      });
    } else {
      await modelSettingsClient.load({ fresh: true });
    }
    setBusy(null);
  };

  const key = stateKey(status);
  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs leading-5 text-muted-foreground">{t(`${k}.hint`)}</p>
      <div className="flex items-start gap-2 rounded-lg border bg-background p-3">
        <TerminalSquare className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <p className="min-w-0 leading-5" role="status">
          {status === null && !statusFailed ? (
            <Loader2 className="size-4 animate-spin" aria-label="…" />
          ) : key ? (
            t(key)
          ) : (
            t(`${k}.requestFailed`)
          )}
        </p>
      </div>
      {connected && (
        <div className="space-y-1 text-xs leading-5 text-muted-foreground">
          <p>{t(`${k}.noticeBody`)}</p>
          <p>{t(`${k}.limitations`)}</p>
        </div>
      )}
      {error && (
        <p className="text-xs leading-5 text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {connected ? (
          <Button size="sm" disabled={busy !== null} onClick={() => void syncModels(true)}>
            {busy === 'models' ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <RefreshCw className="size-3.5" aria-hidden />
            )}
            {t(save ? `${k}.useModels` : `${k}.refreshModels`)}
          </Button>
        ) : (
          status?.available !== false && (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={check}>
              {busy === 'check' ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
              ) : (
                <RefreshCw className="size-3.5" aria-hidden />
              )}
              {t(`${k}.checkAgain`)}
            </Button>
          )
        )}
        <Button size="sm" variant="ghost" asChild>
          <a href={ANTIGRAVITY_USAGE_SETTINGS_URL} target="_blank" rel="noreferrer">
            {t(`${k}.manageUsage`)}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </Button>
      </div>
    </div>
  );
}
