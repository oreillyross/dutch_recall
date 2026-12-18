import "server-only";
import { createAnthropic } from "@ai-sdk/anthropic";
import { oidcFederationProvider } from "@anthropic-ai/sdk/lib/credentials/oidc-federation";
import { TokenCache } from "@anthropic-ai/sdk/lib/credentials/token-cache";
import { OAUTH_API_BETA_HEADER } from "@anthropic-ai/sdk/lib/credentials/types";
import { getVercelOidcToken } from "@vercel/oidc";

const BASE_URL = "https://api.anthropic.com";

export class AnthropicAuthError extends Error {}

/** Workload Identity Federation is used when the rule and organization IDs are both set (production on Vercel). */
export const usesFederation = () =>
  Boolean(process.env.ANTHROPIC_FEDERATION_RULE_ID && process.env.ANTHROPIC_ORGANIZATION_ID);

let tokenCache: TokenCache | undefined;

/**
 * Exchanges this deployment's Vercel OIDC token for a short-lived Anthropic access token,
 * cached and refreshed before expiry. `skipCache` gives every exchange a fresh Vercel token,
 * because the issuer enforces single-use tokens.
 */
function federationTokens(): TokenCache {
  tokenCache ??= new TokenCache(
    oidcFederationProvider({
      identityTokenProvider: () => getVercelOidcToken({ audience: BASE_URL, skipCache: true }),
      federationRuleId: process.env.ANTHROPIC_FEDERATION_RULE_ID!,
      organizationId: process.env.ANTHROPIC_ORGANIZATION_ID!,
      serviceAccountId: process.env.ANTHROPIC_SERVICE_ACCOUNT_ID || undefined,
      baseURL: BASE_URL,
      fetch,
    }),
  );
  return tokenCache;
}

/** OAuth bearer tokens need this beta flag on each API request; appended so the AI SDK's own betas survive. */
const fetchWithOAuthBeta: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  const betas = headers.get("anthropic-beta")?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  if (!betas.includes(OAUTH_API_BETA_HEADER)) headers.set("anthropic-beta", [...betas, OAUTH_API_BETA_HEADER].join(","));
  return fetch(input, { ...init, headers });
};

/**
 * AI SDK Anthropic provider: federated (keyless) when the WIF env vars are set,
 * otherwise ANTHROPIC_API_KEY (local dev, previews).
 */
export function anthropicProvider() {
  if (usesFederation()) {
    const tokens = federationTokens();
    return createAnthropic({ authToken: () => tokens.getToken(), fetch: fetchWithOAuthBeta });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new AnthropicAuthError(
      "Set ANTHROPIC_API_KEY, or ANTHROPIC_FEDERATION_RULE_ID + ANTHROPIC_ORGANIZATION_ID for workload identity",
    );
  }
  return createAnthropic({ apiKey });
}
