import { clientCache } from "../clientCache";
import { getAccount } from "../db/accounts";
import { getSetting } from "../db/settings";
import { GraphClient } from "./client";

const clients = clientCache(async (accountId) => {
  const account = await getAccount(accountId);
  if (!account?.access_token || !account.refresh_token) throw new Error("This Outlook account has no sign-in.");
  const clientId = account.oauth_client_id || (await getSetting("microsoft_client_id"));
  if (!clientId) throw new Error("Add the Microsoft client ID in Settings first.");
  return new GraphClient(accountId, clientId, account.access_token, account.refresh_token, account.token_expires_at ?? 0);
});

/** The account's Outlook session, from the tokens stored at sign-in. */
export const getGraphClient = clients.get;

/** Ends the account's session (it was removed, or signed in again). */
export const removeGraphClient = clients.remove;
