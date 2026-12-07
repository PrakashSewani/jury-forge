// Who is signed in: GET /api/auth/session. A 401 is an answer ("signed out"), not an error.

import { useQuery } from '@tanstack/react-query';
import { ApiError, api, setCsrf } from './api.ts';

export interface SessionUser {
  login: string;
  name: string | null;
}
export type SessionState =
  | { state: 'loading' }
  | { state: 'signed_out' }
  | { state: 'signed_in'; user: SessionUser }
  | { state: 'error'; error: ApiError; retry: () => void };

interface SessionBody {
  user: { login: string; name: string | null };
  csrf?: string;
}

export function useSessionState(): SessionState {
  const query = useQuery({
    queryKey: ['session'],
    retry: false,
    staleTime: 30_000,
    queryFn: async (): Promise<SessionBody | null> => {
      try {
        const body = await api<SessionBody>('/api/auth/session');
        setCsrf(body.csrf ?? null);
        return body;
      } catch (error) {
        if (error instanceof ApiError && error.problem.status === 401) {
          setCsrf(null);
          return null;
        }
        throw error;
      }
    },
  });
  if (query.isPending) return { state: 'loading' };
  if (query.isError) {
    const error =
      query.error instanceof ApiError ? query.error : new ApiError({ status: 0, code: 'network' });
    return { state: 'error', error, retry: () => void query.refetch() };
  }
  if (query.data === null) return { state: 'signed_out' };
  return { state: 'signed_in', user: { login: query.data.user.login, name: query.data.user.name } };
}
