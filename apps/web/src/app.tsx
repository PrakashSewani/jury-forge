// The app: the auth guard in front of the router (a signed-out visitor sees the sign-in page and nothing else).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useParams,
} from '@tanstack/react-router';
import { useMemo } from 'react';
import { Shell } from './layout.tsx';
import { NotFound, Overview } from './pages/pages.tsx';
import { ProviderDetail } from './pages/provider-detail.tsx';
import { Providers } from './pages/providers.tsx';
import { Reviewer } from './pages/reviewer.tsx';
import { SessionDetail } from './pages/session-detail.tsx';
import { Sessions } from './pages/sessions.tsx';
import { Settings } from './pages/settings.tsx';
import { Setup } from './pages/setup.tsx';
import { SignIn } from './pages/sign-in.tsx';
import { type SessionUser, useSessionState } from './session.ts';
import { ErrorState, Loading } from './ui.tsx';

function ProviderRoute() {
  const { id } = useParams({ strict: false });
  return <ProviderDetail id={id ?? ''} />;
}

function SessionRoute({ login }: { login: string }) {
  const { id } = useParams({ strict: false });
  return <SessionDetail id={id ?? ''} login={login} />;
}

function buildRouter(user: SessionUser) {
  const root = createRootRoute({
    component: () => <Shell user={user} />,
    notFoundComponent: NotFound,
  });
  const routes = [
    createRoute({
      getParentRoute: () => root,
      path: '/',
      component: () => <Overview user={user} />,
    }),
    createRoute({ getParentRoute: () => root, path: '/sessions', component: Sessions }),
    createRoute({
      getParentRoute: () => root,
      path: '/sessions/$id',
      component: () => <SessionRoute login={user.login} />,
    }),
    createRoute({ getParentRoute: () => root, path: '/setup', component: Setup }),
    createRoute({ getParentRoute: () => root, path: '/providers', component: Providers }),
    createRoute({
      getParentRoute: () => root,
      path: '/providers/$id',
      component: ProviderRoute,
    }),
    createRoute({ getParentRoute: () => root, path: '/reviewer', component: Reviewer }),
    createRoute({ getParentRoute: () => root, path: '/settings', component: Settings }),
  ];
  return createRouter({ routeTree: root.addChildren(routes), basepath: '/app' });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof buildRouter>;
  }
}

function SignedIn({ login, name }: SessionUser) {
  const router = useMemo(() => buildRouter({ login, name }), [login, name]);
  return <RouterProvider router={router} />;
}

function Guarded() {
  const session = useSessionState();
  if (session.state === 'loading') {
    return (
      <main id="main" className="grid min-h-screen place-items-center p-6">
        <Loading label="Checking your session" />
      </main>
    );
  }
  if (session.state === 'error') {
    return (
      <main id="main" className="mx-auto grid min-h-screen max-w-md content-center p-6">
        <ErrorState error={session.error} onRetry={session.retry} />
      </main>
    );
  }
  if (session.state === 'signed_out') return <SignIn />;
  return <SignedIn {...session.user} />;
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false } },
});

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <Guarded />
    </QueryClientProvider>
  );
}
