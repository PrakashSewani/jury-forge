import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api.ts';
import type { Binding, ReviewerResponse, TryResultJson } from './reviewer-model.ts';
import { tryFinished } from './reviewer-model.ts';

export const useReviewer = () =>
  useQuery({
    queryKey: ['reviewer'],
    retry: false,
    queryFn: () => api<ReviewerResponse>('/api/v1/reviewer'),
  });

export function useSaveReviewer() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { provider_model_id: string; instructions: string }) =>
      api<{ changed: boolean }>('/api/v1/reviewer', { method: 'PUT', body }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['reviewer'] }),
  });
}

interface ProbeHistory {
  binding: Record<string, Binding>;
}

/** The capability check of one model: ready or not, per route. Polled while a check runs. */
export const useModelBinding = (providerId: string | null, modelId: string | null) =>
  useQuery({
    queryKey: ['model-binding', providerId, modelId],
    enabled: providerId !== null && modelId !== null,
    retry: false,
    refetchInterval: (query) =>
      Object.values(query.state.data ?? {}).some((b) => b.reason === 'probe_running')
        ? 2000
        : false,
    queryFn: async () =>
      (
        await api<ProbeHistory>(
          `/api/v1/providers/${encodeURIComponent(providerId ?? '')}/models/${encodeURIComponent(modelId ?? '')}/probes`,
        )
      ).binding,
  });

export function useRunCheck(providerId: string, modelId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api(
        `/api/v1/providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(modelId)}/probe`,
        {
          method: 'POST',
          body: { confirm: true },
        },
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ['model-binding', providerId, modelId] }),
  });
}

export function useStartTry() {
  return useMutation({
    mutationFn: (body: { repo: string; pr: number }) =>
      api<{ turn_id: string; session_id: string }>('/api/v1/reviewer/try', {
        method: 'POST',
        body,
      }),
  });
}

/** A dry run's result, polled until it finishes. */
export const useTryResult = (turnId: string | null) =>
  useQuery({
    queryKey: ['try', turnId],
    enabled: turnId !== null,
    retry: false,
    refetchInterval: (query) =>
      query.state.data !== undefined && tryFinished(query.state.data.status) ? false : 1500,
    queryFn: () => api<TryResultJson>(`/api/v1/reviewer/try/${encodeURIComponent(turnId ?? '')}`),
  });

export interface SettingsJson {
  artefact_days: number;
  version: number | null;
  updated_at: string | null;
  updated_by: string | null;
  limits: { min_artefact_days: number; max_artefact_days: number };
}

export const useSettings = () =>
  useQuery({
    queryKey: ['settings'],
    retry: false,
    queryFn: () => api<SettingsJson>('/api/v1/settings'),
  });

export function useSaveSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (artefactDays: number) =>
      api<{ changed: boolean; settings: SettingsJson }>('/api/v1/settings', {
        method: 'PUT',
        body: { artefact_days: artefactDays },
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['settings'] }),
  });
}
