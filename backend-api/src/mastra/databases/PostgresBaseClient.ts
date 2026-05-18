import { Pool, type PoolClient } from "pg";

interface PostgresConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: { rejectUnauthorized: boolean } | boolean;
}

export class PostgresBaseClient {
  protected pool: Pool;
  protected client: PoolClient | null;
  protected config: PostgresConfig;

  // Allowlist of valid table names to prevent SQL injection
  protected static readonly ALLOWED_TABLES = new Set([
    'annotetreporting.user_cache',
    'annotetreporting.user_sessions',
    'annotetreporting.user_role_groups',
    'annotetreporting.scorecard_configs',
    'annotetreporting.scorecard_config_history',
  ]);

  protected validateTableName(tableName: string): string {
    if (!PostgresBaseClient.ALLOWED_TABLES.has(tableName)) {
      throw new Error(`Invalid table name: ${tableName}`);
    }
    return tableName;
  }

  constructor(config?: PostgresConfig) {
    console.log("Initializing PostgreSQL connection pool...");

    // Determine SSL config from environment or config
    // DB_SSL not set (default) = SSL enabled for AWS RDS
    // DB_SSL=false = no SSL (explicit, for local dev)
    const sslEnv = process.env.DB_SSL?.toLowerCase();
    const sslConfig = config?.ssl !== undefined
      ? config.ssl
      : sslEnv === 'false'
        ? false  // Explicitly disabled
        : { rejectUnauthorized: false };  // Default: SSL on (AWS RDS)

    // Store config for reconnection
    this.config = {
      host: config?.host || process.env.DB_HOST,
      port: config?.port || Number(process.env.DB_PORT),
      user: config?.user || process.env.DB_USER,
      password: config?.password || process.env.DB_PASSWORD,
      database: config?.database || process.env.DB_NAME,
      ssl: sslConfig,
    };

    this.pool = new Pool(this.config);
    this.client = null;
  }

  async getPGPool() {
    await this.ensureConnection();
    return this.pool;
  }

  async connect() {
    // BUG FIX #3: Release old client FIRST (before any operations that might throw)
    // This prevents connection leaks if ensureConnection() fails
    if (this.client) {
      try {
        this.client.release();
        console.log("Released old database client");
      } catch (releaseError) {
        console.warn("Failed to release old client (already released?):", releaseError);
      }
      this.client = null;
    }

    try {
      await this.ensureConnection();
      this.client = await this.pool.connect();
      console.log("Connected to PostgreSQL database");
    } catch (error) {
      console.error("Error connecting to PostgreSQL database", error);
      throw error;
    }
  }

  async testConnection() {
    try {
      await this.ensureConnection();
      const client = await this.pool.connect();
      console.log("PostgreSQL connection test successful.");
      client.release();
    } catch (error) {
      console.error("PostgreSQL connection test failed.", error);
      throw error;
    }
  }

  async disconnect() {
    await this.pool.end();
    console.log("Disconnected from PostgreSQL database");
  }

  async reconnect() {
    // Create new pool FIRST (before closing old) to ensure we always have a valid pool
    const oldPool = this.pool;
    this.client = null;

    // Create new pool immediately
    this.pool = new Pool(this.config);

    // Then close old pool (swallow errors - it may already be broken)
    if (oldPool) {
      try {
        await oldPool.end();
      } catch (closeError) {
        console.warn("=> Old pool close failed (may already be broken):", closeError);
        // Continue - new pool is already created and active
      }
    }

    console.log("=> Reconnected to PostgreSQL database");
  }

  async ensureConnection() {
    let client: PoolClient | null = null;
    try {
      client = await this.pool.connect();
      await client.query('SELECT 1');
    } catch (error) {
      console.error("=> PostgreSQL connection check failed. Reconnecting...", error);
      await this.reconnect();
    } finally {
      // Always release client if we acquired one, even on error
      if (client) {
        client.release();
      }
    }
  }

  /**
   * Execute a query with automatic connection management
   * Ensures the client is always released back to the pool, even on error
   *
   * @param sql - SQL query string
   * @param params - Query parameters
   * @returns Query result
   */
  async safeQuery<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount: number }> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const result = await client.query(sql, params);
      return {
        rows: result.rows as T[],
        rowCount: result.rowCount ?? 0,
      };
    } finally {
      client.release();
    }
  }

  /**
   * Execute multiple queries in a transaction with automatic connection management
   * Ensures the client is always released and transaction is properly handled
   *
   * @param queries - Array of { sql, params } objects
   * @returns Array of query results
   */
  async safeTransaction<T = Record<string, unknown>>(
    queries: Array<{ sql: string; params?: unknown[] }>
  ): Promise<Array<{ rows: T[]; rowCount: number }>> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const results: Array<{ rows: T[]; rowCount: number }> = [];
      for (const { sql, params } of queries) {
        const result = await client.query(sql, params);
        results.push({
          rows: result.rows as T[],
          rowCount: result.rowCount ?? 0,
        });
      }
      await client.query('COMMIT');
      return results;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async closeStaleConnections(maxAgeSeconds: number = 86400): Promise<void> {
    await this.ensureConnection();
    const client = await this.pool.connect();

    try {
      // Find stale connections
      const result = await client.query(`
        SELECT pid, query_start, EXTRACT(epoch FROM (now() - state_change)) AS duration_sec, state_change , state, usename, client_addr
        FROM pg_stat_activity 
        WHERE state in ('idle', 'idle in transaction', 'idle in transaction (aborted)', 'disabled')
          AND datname = 'data-ingestion'
          AND pid != pg_backend_pid() -- Don't close current connection
          AND usename = current_user -- only current user name dont close for other users
          AND client_addr = inet_client_addr() -- only the current client address, dont close other clients
      `);

      console.log(`Found ${result.rows.length} stale connections`);
      console.log(result.rows);

      for (const row of result.rows) {
        console.log(
          `Closing stale connection PID ${row.pid}, running for ${row.duration_sec}s`,
        );

        if(row.duration_sec >= maxAgeSeconds){
          try {
            await client.query("SELECT pg_terminate_backend($1)", [row.pid]);
            console.log(`Successfully terminated connection PID ${row.pid}`);
          } catch (error) {
            console.error(
              `Failed to terminate connection PID ${row.pid}:`,
              error,
            );
          }
        }

        
      }
    } finally {
      client.release();
    }
  }
}
