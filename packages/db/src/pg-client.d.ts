// pg-client.d.ts — the part of node-postgres (`pg`) that admin-session.ts uses.
// `pg` ships no types, and @types/pg is not a dependency of this repository:
// declaring the few members used keeps the lockfile free of a new package.

declare module 'pg' {
  interface ClientConfig {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
    connectionTimeoutMillis?: number;
  }
  interface Client {
    connect(): Promise<void>;
    query(text: string): Promise<{ rows: unknown[] }>;
    end(): Promise<void>;
    on(event: 'error', listener: (err: Error) => void): this;
  }
  const pg: { Client: new (config: ClientConfig) => Client };
  export default pg;
}
