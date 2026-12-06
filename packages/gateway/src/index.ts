// Provider gateway, catalog, egress, redaction (technical-approach §4).
// M1.3: the egress module, the one outbound HTTP path (WP 1-18); provider onboarding: the per-kind
// `/models` parsers, the key check, and the bundled registry (WP 1-19).
export * from './egress/index.ts';
export * from './providers/index.ts';
