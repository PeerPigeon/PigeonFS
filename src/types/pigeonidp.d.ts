// What PigeonFS uses of PigeonIdP (plain JavaScript, no type declarations): moving accounts over.
declare module 'pigeonidp/records' {
  export function verifyAccountRecord(record: unknown): Promise<boolean>
}

declare module 'pigeonidp/accounts' {
  export interface AccountRoom {
    retrieve(space: string, key: string, options?: { timeoutMs?: number }): Promise<{ value: unknown } | null>
    put(space: string, key: string, value: unknown, options?: { waitForServers?: boolean }): Promise<unknown>
    close?(): Promise<void>
  }
  export function createAccountStore(options: { open: (room: string, options: { owner?: string; signingKeys?: { pub: string; priv: string } | null }) => Promise<AccountRoom>; timeoutMs?: number }): {
    find(namespace: string, alias: string, options?: { waitMs?: number }): Promise<unknown>
    publish(record: unknown, keys?: { pub: string; priv: string } | null): Promise<'ok' | 'taken'>
    close(): Promise<void>
  }
}
