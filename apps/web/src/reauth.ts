// A sensitive change (adding a provider, replacing or removing a key) needs a fresh sign-in with GitHub from the last
// few minutes. This asks for the round trip and goes there; GitHub sends the owner back to the app afterwards.

import { api } from './api.ts';

export async function confirmWithGitHub(): Promise<void> {
  const { authorize_url: url } = await api<{ authorize_url: string }>('/api/auth/reauth', {
    method: 'POST',
    body: {},
  });
  // The server only returns a GitHub authorize URL; anything else is not followed.
  if (!/^https:\/\/github\.com\//.test(url)) throw new Error('unexpected redirect');
  window.location.assign(url);
}
