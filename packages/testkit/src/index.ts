// Test-only helpers. Production code must never import this package (.dependency-cruiser.cjs).
export { containerRuntimeAvailable, requireContainerRuntime } from './container-runtime.ts';
export {
  type FakeFailure,
  type FakeGithubApi,
  type FakePull,
  type FakeRequest,
  startFakeGithubApi,
} from './fake-github-api.ts';
export * as githubPayloads from './github-payloads.ts';
export { POSTGRES_IMAGE, startPostgres } from './postgres.ts';
export { chat, messages, type Reply } from './provider-replies.ts';
export {
  DEFAULT_STUB_MODELS,
  generateValue,
  type StubOptions,
  type StubProvider,
  type StubReply,
  type StubRequest,
  type StubRule,
  startStubProvider,
} from './stub-provider.ts';
