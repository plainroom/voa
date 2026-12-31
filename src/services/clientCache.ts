/** One client per account, built on first use: callers that ask together share it, and so its token refresh. */
export function clientCache<Client extends { close(): void }>(build: (accountId: string) => Promise<Client>) {
  const clients = new Map<string, Promise<Client>>();
  return {
    get(accountId: string): Promise<Client> {
      let client = clients.get(accountId);
      if (!client) {
        client = build(accountId);
        clients.set(accountId, client);
        client.catch(() => {
          if (clients.get(accountId) === client) clients.delete(accountId);
        });
      }
      return client;
    },
    /** Closes the account's client. The next `get` builds one from the tokens stored by then. */
    remove(accountId: string): void {
      const client = clients.get(accountId);
      clients.delete(accountId);
      client?.then(
        (c) => c.close(),
        () => {},
      );
    },
  };
}
