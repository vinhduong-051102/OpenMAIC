'use client';

import { useSyncExternalStore } from 'react';
import { ANTIGRAVITY_PLAN_API, type AntigravityPlanStatus } from './shared';

type Answer<T> =
  | { ok: true; data: T }
  | { ok: false; reason?: string; error?: string; messageKey?: string };

export async function callAntigravityPlan<T>(path: string): Promise<Answer<T>> {
  try {
    const response = await fetch(path, { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    return response.ok && data.success
      ? { ok: true, data: data as T }
      : {
          ok: false,
          reason: data.reason,
          error: data.error,
          messageKey: data.errorCode === 'PROVIDER_ACTION_REQUIRED' ? data.messageKey : undefined,
        };
  } catch {
    return { ok: false };
  }
}

const empty = { status: null, statusFailed: false };
let snapshot: { status: AntigravityPlanStatus | null; statusFailed: boolean } = empty;
const listeners = new Set<() => void>();
let loading: Promise<AntigravityPlanStatus | null> | undefined;

function loadStatus(refresh = false) {
  const request = callAntigravityPlan<{ status: AntigravityPlanStatus }>(
    refresh ? `${ANTIGRAVITY_PLAN_API.status}?refresh=1` : ANTIGRAVITY_PLAN_API.status,
  ).then((answer) => {
    const status = answer.ok ? answer.data.status : null;
    if (loading === request) {
      snapshot = { status, statusFailed: !answer.ok };
      loading = undefined;
      listeners.forEach((listener) => listener());
    }
    return status;
  });
  loading = request;
  return request;
}

const onFocus = () => void loadStatus();

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!loading) void loadStatus();
  if (listeners.size === 1) window.addEventListener('focus', onFocus);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener('focus', onFocus);
      loading = undefined;
      snapshot = empty;
    }
  };
}

const getSnapshot = () => snapshot;
const getEmpty = () => empty;
const skip = () => () => {};

/** Settings and model pickers share one status read and one focus listener. */
export function useAntigravityPlanStatus(offered: boolean) {
  const state = useSyncExternalStore(
    offered ? subscribe : skip,
    offered ? getSnapshot : getEmpty,
    getEmpty,
  );
  return { ...state, loadStatus };
}
