import { GmailClient } from "./client";
import { clientCache } from "../clientCache";
import { startOAuthFlow } from "./auth";
import { getAccount, updateAccountAllTokens } from "../db/accounts";
import { getSetting, getSecureSetting } from "../db/settings";
import { getCurrentUnixTimestamp } from "@/utils/timestamp";
import { normalizeEmail } from "@/utils/emailUtils";

const clients = clientCache(async (accountId) => {
  const account = await getAccount(accountId);
  if (!account) throw new Error(`Account ${accountId} not found`);
  if (!account.access_token || !account.refresh_token) {
    throw new Error(`Account ${accountId} has no tokens`);
  }
  return new GmailClient(accountId, await getClientId(), {
    accessToken: account.access_token,
    refreshToken: account.refresh_token,
    expiresAt: account.token_expires_at ?? 0,
  }, await getClientSecret());
});

/** The account's Gmail session, from the tokens stored at sign-in. */
export const getGmailClient = clients.get;

/** Ends the account's session (it was removed, or signed in again). */
export const removeClient = clients.remove;

/**
 * Get the Google OAuth client ID from settings.
 */
export async function getClientId(): Promise<string> {
  const clientId = await getSetting("google_client_id");
  if (!clientId) {
    throw new Error("Google Client ID not configured. Go to Settings to set it up.");
  }
  return clientId;
}

/**
 * Get the Google OAuth client secret from settings (optional, for Web app clients).
 */
export async function getClientSecret(): Promise<string | undefined> {
  const clientSecret = await getSecureSetting("google_client_secret");
  return clientSecret ?? undefined;
}

/**
 * Re-authorize an existing account to obtain new tokens (e.g., after scope changes).
 * Preserves all local data: only replaces tokens.
 */
export async function reauthorizeAccount(
  accountId: string,
  expectedEmail: string,
): Promise<void> {
  const account = await getAccount(accountId);
  if (!account) throw new Error(`Account ${accountId} not found`);

  const clientId = await getClientId();
  const clientSecret = await getClientSecret();

  const { tokens, userInfo } = await startOAuthFlow(clientId, clientSecret);

  if (normalizeEmail(userInfo.email) !== normalizeEmail(expectedEmail)) {
    throw new Error(
      `Signed in as ${userInfo.email}, but expected ${expectedEmail}. Please sign in with the correct account.`,
    );
  }

  if (!tokens.refresh_token) {
    throw new Error(
      "Google did not return a refresh token. Please revoke app access at https://myaccount.google.com/permissions and try again.",
    );
  }

  const expiresAt = getCurrentUnixTimestamp() + tokens.expires_in;
  await updateAccountAllTokens(accountId, tokens.access_token, tokens.refresh_token, expiresAt);
  removeClient(accountId);
}
