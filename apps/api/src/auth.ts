import { apiKey } from "@better-auth/api-key";
import type { OutboundClient } from "@media-ref/core";
import type { Db } from "@media-ref/db";
import { betterAuth } from "better-auth";
import { releaseAccountData } from "./account-deletion.ts";
import { buildOAuthAuthOptions, type OAuthConfig } from "./oauth.ts";

export const AUTH_BASE_PATH = "/api/auth";
export const DEFAULT_API_BASE_URL = "https://api.mediaref.org";
export const DEFAULT_WEBSITE_URL = "https://mediaref.org";
export const DEFAULT_EMAIL_FROM = "noreply@mediaref.org";

// Better Auth keeps the OAuth state row in `verification` for 10 minutes but signs the
// `state` cookie with only a 5-minute Max-Age, so a user who lingers on the provider's
// consent page for 5-10 minutes comes back with the row present and the cookie gone,
// and the callback fails with "State not persisted correctly". Align the cookie with
// the row so both checks expire together; the cookie check itself stays on.
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

// Deleting an account without the password needs a session signed in within this window.
export const FRESH_SESSION_SECONDS = 15 * 60;

export interface AuthConfig {
  baseUrl?: string;
  authSecret?: string;
  cookieDomain?: string;
  emailFrom?: string;
  trustedOrigins?: string[];
  oauth?: OAuthConfig;
}

export interface AuthDeps {
  dbWrite: Db;
  outbound: OutboundClient;
  config: AuthConfig;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  role: string;
}

export interface AuthenticatedSession {
  session: {
    id: string;
    userId: string;
    token: string;
    expiresAt: Date;
  };
  user: AuthenticatedUser;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeCookieDomain(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function stripLeadingDot(domain: string): string {
  return domain.startsWith(".") ? domain.slice(1) : domain;
}

export function resolveTrustedOrigins(config: AuthConfig): string[] {
  const origins = new Set<string>();

  const baseUrl = config.baseUrl ?? DEFAULT_API_BASE_URL;
  try {
    origins.add(new URL(baseUrl).origin);
  } catch {
    // Let Better Auth validate malformed baseURL if provided.
  }

  const cookieDomain = normalizeCookieDomain(config.cookieDomain);
  if (cookieDomain) {
    const rootDomain = stripLeadingDot(cookieDomain);
    origins.add(`https://${rootDomain}`);
  }

  for (const origin of config.trustedOrigins ?? []) {
    const trimmed = origin.trim();
    if (trimmed.length > 0) {
      origins.add(trimmed);
    }
  }

  return [...origins];
}

export function isAllowedCorsOrigin(origin: string, config: AuthConfig): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  for (const trusted of resolveTrustedOrigins(config)) {
    if (trusted === origin) {
      return true;
    }

    const wildcardMatch = trusted.match(/^(https?):\/\/\*\.(.+)$/);
    if (wildcardMatch) {
      const [, scheme, suffix] = wildcardMatch;
      if (parsed.protocol === `${scheme}:` && parsed.host.endsWith(`.${suffix}`)) {
        return true;
      }
    }
  }

  return false;
}

export function createAuth(deps: AuthDeps) {
  const baseURL = deps.config.baseUrl ?? DEFAULT_API_BASE_URL;
  const cookieDomain = normalizeCookieDomain(deps.config.cookieDomain);
  const emailFrom = deps.config.emailFrom ?? DEFAULT_EMAIL_FROM;
  const trustedOrigins = resolveTrustedOrigins(deps.config);
  const oauthOptions = buildOAuthAuthOptions(deps.config.oauth, deps.outbound);

  return betterAuth({
    baseURL,
    basePath: AUTH_BASE_PATH,
    secret: deps.config.authSecret,
    database: {
      db: deps.dbWrite,
      type: "postgres",
    },
    disabledPaths: ["/api-key/create"],
    trustedOrigins,
    socialProviders: oauthOptions.socialProviders,
    account: {
      accountLinking: oauthOptions.accountLinking,
    },
    plugins: [
      apiKey({
        defaultPrefix: "mref_",
        startingCharactersConfig: {
          shouldStore: true,
          charactersLength: 11,
        },
        maximumNameLength: 64,
        rateLimit: {
          enabled: false,
        },
        enableSessionForAPIKeys: false,
        permissions: {
          defaultPermissions: {
            media: ["read", "report"],
          },
        },
        keyExpiration: {
          defaultExpiresIn: null,
          minExpiresIn: 0,
          maxExpiresIn: 365,
        },
      }),
      ...oauthOptions.plugins,
    ],
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      async sendVerificationEmail({ user, url }) {
        await deps.outbound.sendEmail({
          to: user.email,
          from: emailFrom,
          subject: "Verify your media-ref email address",
          text: `Verify your media-ref email address by opening this link:\n\n${url}\n`,
          html: `<p>Verify your media-ref email address by clicking the link below:</p><p><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
        });
      },
    },
    session: {
      freshAge: FRESH_SESSION_SECONDS,
    },
    user: {
      deleteUser: {
        enabled: true,
        beforeDelete: (user) => releaseAccountData(deps.dbWrite, user.id),
      },
      additionalFields: {
        role: {
          type: "string",
          required: false,
          defaultValue: "user",
          input: false,
        },
      },
    },
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      database: {
        validateSchema: false,
      },
      cookies: {
        state: {
          attributes: { maxAge: OAUTH_STATE_TTL_SECONDS },
        },
      },
      ...(cookieDomain
        ? {
            crossSubDomainCookies: {
              enabled: true,
              domain: cookieDomain,
            },
          }
        : {}),
    },
  });
}

export type AuthInstance = ReturnType<typeof createAuth>;

export async function getAuthenticatedSession(
  auth: AuthInstance,
  headers: Headers,
): Promise<AuthenticatedSession | null> {
  const result = await auth.api.getSession({ headers });
  if (!result) {
    return null;
  }

  const rawRole = result.user.role;
  const role = typeof rawRole === "string" && rawRole.length > 0 ? rawRole : "user";

  return {
    session: {
      id: result.session.id,
      userId: result.session.userId,
      token: result.session.token,
      expiresAt:
        result.session.expiresAt instanceof Date
          ? result.session.expiresAt
          : new Date(result.session.expiresAt),
    },
    user: {
      id: result.user.id,
      email: result.user.email,
      name: result.user.name,
      emailVerified: Boolean(result.user.emailVerified),
      role,
    },
  };
}
