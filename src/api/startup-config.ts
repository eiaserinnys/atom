import { cardCheckDays } from "../services/card-freshness.js";
import { getDashboardAdminPassword, oidcRequiredKeys, oidcEnabled, passwordLoginEnabled, resolveAuthMode } from "./auth-mode.js";

export type StartupEnvironment = Record<string, string | undefined>;

export type StartupFailureReason =
  | "oauth_and_bypass"
  | "password_and_bypass"
  | "no_login_method"
  | "invalid_card_check_days"
  | "missing_keys";

/** One reason the next start would refuse: the console sentence, the kind of reason, and the key names involved (never values). */
export type StartupFailure = {
  reason: StartupFailureReason;
  keys: string[];
  message: string;
};

export type StartupConfigInspection = {
  errors: string[];
  failures: StartupFailure[];
  warning: string | undefined;
};

export type StartupConfigSource = { envFile: string; envFileFound: boolean };

export function noLoginMethodMessage({ envFile, envFileFound }: StartupConfigSource): string {
  return [
    "No login method is configured, so the server will not start.",
    "Run `npm run setup` to choose the administrator password, or provide DASHBOARD_ADMIN_PASSWORD (or an OAuth provider) in the env file or as an environment variable.",
    "AUTH_BYPASS=1 is for development on this computer only.",
    `Env file read: ${envFile}${envFileFound ? "" : " (not found)"}`,
  ].join("\n");
}

export function inspectStartupConfig(env: StartupEnvironment, source: StartupConfigSource): StartupConfigInspection {
  const providerRequirements = [
    {
      clientId: "GOOGLE_CLIENT_ID",
      required: ["GOOGLE_CLIENT_SECRET", "GOOGLE_CALLBACK_URL"],
    },
    {
      clientId: "SLACK_CLIENT_ID",
      required: ["SLACK_CLIENT_SECRET", "SLACK_CALLBACK_URL"],
    },
    { clientId: "OIDC_CLIENT_ID", required: [...oidcRequiredKeys] },
  ].filter(({ clientId }) => clientId === "OIDC_CLIENT_ID" ? oidcRequiredKeys.some(key => Boolean(env[key]?.trim())) : Boolean(env[clientId]));

  const hasOAuthProvider = providerRequirements.length > 0;
  const bypassConfigured = env["AUTH_BYPASS"] === "1";
  const failures: StartupFailure[] = [];
  try {
    cardCheckDays(env);
  } catch (error) {
    failures.push({ reason: "invalid_card_check_days", keys: ["CARD_CHECK_DAYS"], message: (error as Error).message });
  }

  if (hasOAuthProvider && bypassConfigured) {
    failures.push({
      reason: "oauth_and_bypass",
      keys: ["AUTH_BYPASS", ...providerRequirements.map(({ clientId }) => clientId)],
      message: "AUTH_BYPASS=1 cannot be combined with an OAuth provider.",
    });
  }

  const passwordConfigured = Boolean(getDashboardAdminPassword(env));
  if (passwordConfigured && bypassConfigured) {
    failures.push({
      reason: "password_and_bypass",
      keys: ["AUTH_BYPASS", "DASHBOARD_ADMIN_PASSWORD"],
      message: "AUTH_BYPASS=1 cannot be combined with DASHBOARD_ADMIN_PASSWORD.",
    });
  }
  const mode = resolveAuthMode(env);
  if (mode === undefined) {
    failures.push({ reason: "no_login_method", keys: [], message: noLoginMethodMessage(source) });
  }
  if (mode === "password" && !env["JWT_SECRET"]?.trim()) {
    failures.push({ reason: "missing_keys", keys: ["JWT_SECRET"], message: "Missing required environment variables: JWT_SECRET" });
  }

  if (hasOAuthProvider) {
    const required = [
      "JWT_SECRET",
      ...(!oidcEnabled(env) || env["GOOGLE_CLIENT_ID"] || env["SLACK_CLIENT_ID"] ? ["FRONTEND_URL"] : []),
      ...providerRequirements.flatMap(({ required: providerRequired }) => providerRequired),
    ];
    const missing = required.filter((name) => !env[name]?.trim());
    if (missing.length > 0) {
      failures.push({ reason: "missing_keys", keys: missing, message: "Missing required environment variables: " + missing.join(", ") });
    }
  }

  return {
    errors: failures.map(({ message }) => message),
    failures,
    warning: mode === "oauth" && passwordConfigured && !passwordLoginEnabled(env)
      ? "DASHBOARD_ADMIN_PASSWORD is ignored because an OAuth provider is configured."
      : undefined,
  };
}
