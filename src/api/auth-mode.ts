export type AuthMode = 'oauth' | 'password' | 'bypass';

export function getDashboardAdminPassword(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env['DASHBOARD_ADMIN_PASSWORD']?.trim() || undefined;
}

export function googleOrSlackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env['GOOGLE_CLIENT_ID'] || env['SLACK_CLIENT_ID']);
}

/** undefined when no login method is configured; the server refuses to start in that case. */
export function resolveAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode | undefined {
  if (googleOrSlackEnabled(env) || oidcEnabled(env)) return 'oauth';
  if (getDashboardAdminPassword(env)) return 'password';
  if (env['AUTH_BYPASS'] === '1') return 'bypass';
  return undefined;
}

export function isAuthBypassEnabled(): boolean {
  return resolveAuthMode() === 'bypass';
}

export const oidcRequiredKeys = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_CALLBACK_URL'] as const;

export function oidcEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return oidcRequiredKeys.every(key => Boolean(env[key]?.trim()));
}

export function passwordLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(getDashboardAdminPassword(env)) && !googleOrSlackEnabled(env);
}
