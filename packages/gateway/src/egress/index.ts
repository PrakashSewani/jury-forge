export {
  type AddressClass,
  classifyAddress,
  isLocalAllowed,
  isNonPublic,
  isPublicAddress,
} from './address.ts';
export {
  createGuardedLookup,
  type GuardedLookup,
  type GuardedLookupOptions,
  type Resolve,
  resolveGuarded,
  resolveWithSystem,
} from './guarded-lookup.ts';
export {
  checkAddresses,
  EgressRefusal,
  type EgressRule,
  type HostedRule,
  type InstanceSelf,
  type LocalPin,
  type LocalRule,
  parseTarget,
  pinLocalOrigin,
  type RefusalReason,
  ruleFor,
} from './policy.ts';
export {
  createEgress,
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  type Egress,
  type EgressInit,
  type EgressOptions,
  type EgressResponse,
  EgressTransportError,
  MAX_REDIRECTS,
  type TransportFailure,
} from './request.ts';
