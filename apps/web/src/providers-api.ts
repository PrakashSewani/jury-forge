// The provider API's calls as query hooks. A change refreshes the list.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api.ts';
import type { AddForm, ModelView, ProviderView, RefreshSummary } from './providers-model.ts';
import { addBody } from './providers-model.ts';

export const useProviders = () =>
  useQuery({
    queryKey: ['providers'],
    retry: false,
    queryFn: async () => (await api<{ providers: ProviderView[] }>('/api/v1/providers')).providers,
  });

export const useProvider = (id: string) =>
  useQuery({
    queryKey: ['providers', id],
    retry: false,
    queryFn: () => api<ProviderView>(`/api/v1/providers/${encodeURIComponent(id)}`),
  });

export const useModels = (id: string) =>
  useQuery({
    queryKey: ['providers', id, 'models'],
    retry: false,
    queryFn: async () =>
      (await api<{ models: ModelView[] }>(`/api/v1/providers/${encodeURIComponent(id)}/models`))
        .models,
  });

/** What the last check or refresh of a provider found, kept so any part of the page can show it. */
export const useRefreshSummary = (id: string) =>
  useQuery<RefreshSummary | null>({
    queryKey: ['refresh-summary', id],
    enabled: false,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => null,
  }).data ?? null;

export function useProviderActions() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['providers'] });
  const path = (id: string, tail = '') => `/api/v1/providers/${encodeURIComponent(id)}${tail}`;
  return {
    add: useMutation({
      mutationFn: (form: AddForm) =>
        api<ProviderView>('/api/v1/providers', { method: 'POST', body: addBody(form) }),
      onSuccess: refresh,
    }),
    verify: useMutation({
      mutationFn: (id: string) =>
        api<{ provider: ProviderView; refresh: RefreshSummary }>(path(id, '/verify'), {
          method: 'POST',
          body: {},
        }),
      onSuccess: (data, id) => {
        client.setQueryData(['refresh-summary', id], data.refresh);
        return refresh();
      },
    }),
    refresh: useMutation({
      mutationFn: (id: string) =>
        api<{ provider: ProviderView; refresh: RefreshSummary }>(path(id, '/refresh'), {
          method: 'POST',
          body: {},
        }),
      onSuccess: (data, id) => {
        client.setQueryData(['refresh-summary', id], data.refresh);
        return refresh();
      },
    }),
    patch: useMutation({
      mutationFn: ({
        id,
        change,
      }: {
        id: string;
        change: { name?: string; api_key?: string; status?: 'active' | 'disabled' };
      }) => api<ProviderView>(path(id), { method: 'PATCH', body: change }),
      onSuccess: refresh,
    }),
    remove: useMutation({
      mutationFn: (id: string) =>
        api<{ deleted: true; affected_reviewers: { slug: string; name: string }[] }>(path(id), {
          method: 'DELETE',
          body: {},
        }),
      onSuccess: refresh,
    }),
  };
}
