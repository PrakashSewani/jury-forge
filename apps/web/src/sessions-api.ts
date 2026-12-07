import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api.ts';
import type { SessionDetailJson, SessionListItem } from './sessions-model.ts';

export interface SessionFilters {
  state: string;
  repo: string;
}

export const useSessionList = (filters: SessionFilters) =>
  useInfiniteQuery({
    queryKey: ['sessions', filters],
    retry: false,
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      if (filters.state !== '') params.set('state', filters.state);
      if (filters.repo !== '') params.set('repo', filters.repo);
      if (pageParam !== '') params.set('cursor', pageParam);
      const query = params.toString();
      return api<{ sessions: SessionListItem[]; next_cursor: string | null }>(
        `/api/v1/sessions${query === '' ? '' : `?${query}`}`,
      );
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

export const useSessionDetail = (id: string) =>
  useQuery({
    queryKey: ['session', id],
    retry: false,
    queryFn: () => api<SessionDetailJson>(`/api/v1/sessions/${encodeURIComponent(id)}`),
  });

export function useVerdict(sessionId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ findingId, verdict }: { findingId: string; verdict: string }) =>
      api(`/api/v1/findings/${encodeURIComponent(findingId)}/feedback`, {
        method: 'POST',
        body: { verdict },
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['session', sessionId] }),
  });
}
