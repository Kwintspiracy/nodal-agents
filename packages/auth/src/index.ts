// @nodal-agents/auth — pluggable AuthProvider abstraction.
// Three implementations: local-trust (default), local-auth (better-auth),
// bearer-token (LAN mode).

export type { AuthSession, AuthProvider } from './types.ts';
export { AuthError, NoEntityError } from './types.ts';
export type { AuthErrorCode, NoEntityErrorCode } from './types.ts';

// AnyDrizzleDb is owned by @nodal-agents/db; re-export for convenience.
export type { AnyDrizzleDb } from '@nodal-agents/db';

export {
  LocalTrustProvider,
  seedLocalUser,
  LOCAL_USER_ID,
  LOCAL_ENTITY_ID,
} from './providers/local-trust.ts';

export {
  LocalAuthProvider,
  createLocalAuthProvider,
  isGoogleConfigured,
  ClaimError,
} from './providers/local-auth.ts';
export type { LocalAuthProviderOptions, AuthSetupState } from './providers/local-auth.ts';

export { BearerTokenProvider } from './providers/bearer-token.ts';
export type { BearerTokenProviderOptions } from './providers/bearer-token.ts';

export { requireAuth, requireAuthWithEntity } from './helpers.ts';

// Loopback or RFC1918 origin (better-auth's trusted origins in local-auth).
export { isPrivateOrigin } from './lib/private-origin.ts';

// Request admission: the one decision both servers apply to every request
// (Host, Origin with its proof, the caller's proof, body type).
export { admitRequest, bodyTypesFor, hasRequestBody } from './lib/request-origin.ts';
export type {
  AdmissionRefusal,
  BodyRoute,
  RequestFacts,
  RequestProof,
} from './lib/request-origin.ts';

// Constant-time comparison of a presented secret.
export { constantTimeEqual } from './lib/constant-time.ts';

// The dashboard's way in with no password: a launch link, then a cookie, both
// derived from the install's secret.
export {
  DASHBOARD_COOKIE_MAX_AGE_S,
  LAUNCH_PARAM,
  LAUNCH_TTL_MS,
  dashboardCookieName,
  launchUrl,
  mintDashboardCookie,
  mintLaunchToken,
  verifyDashboardCookie,
  verifyLaunchToken,
} from './lib/launch-link.ts';
export type { LaunchRefusal, LaunchVerdict } from './lib/launch-link.ts';
export {
  FileLaunchLedger,
  LAUNCH_CLAIM_GRACE_MS,
  MemoryLaunchLedger,
  launchClaimName,
} from './lib/launch-ledger.ts';
export type { LaunchLedger } from './lib/launch-ledger.ts';

// Re-export the Next.js handler helper so apps/web can call it without
// importing better-auth directly (apps/web doesn't list better-auth as a dep).
export { toNextJsHandler } from 'better-auth/next-js';
