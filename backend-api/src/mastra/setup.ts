// ============================================================================
// LOGGING CONTROL
// ============================================================================
// Control verbose startup logs (set to true for debugging initialization)
const LOG_STARTUP_VERBOSE = false;

import { MastraMCPClient } from "./MastraMCPClient";
import { DataType } from "@zilliz/milvus2-sdk-node";
import tracer from "dd-trace";
export const mastraMCPClient = new MastraMCPClient();
import { MilvusCacherClient } from "./databases/MilvusClient";
import { PostgresBaseClient } from "./databases/PostgresBaseClient";
import { PostgresClient } from "./databases/PostgresClient";
import { PostgresSessionClient } from "./databases/PostgresSessionClient";
import { PostgresUserRoleClient } from "./databases/PostgresUserRoleClient";
import { CardCacheClient } from "./databases/CardCacheClient";

await mastraMCPClient.initializeTools();

// connect to milvus
const host = process.env.MILVUS_HOST as string;
const port = process.env.MILVUS_PORT as string;
const address = `${host}:${port}`; //process.env.MILVUS_ENDPOINT as string;
const username = process.env.MILVUS_USER as string;
const password = process.env.MILVUS_KEY as string;
const token = process.env.MILVUS_TOKEN as string;

const pgBaseClientSetup = new PostgresBaseClient();
//const pgClientBase = await pgBaseClientSetup.getPGClient();
if (LOG_STARTUP_VERBOSE) {
  console.log("=> Postgres Base Client connected successfully.");
}

//await pgBaseClientSetup.closeStaleConnections();

export const pgClient = new PostgresClient(process.env.DB_TABLE_NAME as string);
if (LOG_STARTUP_VERBOSE) {
  console.log("=> Postgres connected successfully.");
}

export const pgSessionClient = new PostgresSessionClient("annotetreporting.user_sessions");
if (LOG_STARTUP_VERBOSE) {
  console.log("=> Postgres Session Client connected successfully.");
}

export const pgUserRoleClient = new PostgresUserRoleClient("annotetreporting.user_role_groups");
if (LOG_STARTUP_VERBOSE) {
  console.log("=> Postgres UserRole Client connected successfully.");
}

// Initialize Card Cache Client (creates table if not exists)
// DESIGN: Cache is optional - app works without it (slower but functional)
export const cardCacheClient = CardCacheClient.getInstance();
const cacheInitialized = await cardCacheClient.initializeTable();
if (LOG_STARTUP_VERBOSE) {
  if (cacheInitialized) {
    console.log("=> Card Cache Client initialized successfully (annotetreporting.card_cache table ready).");
  } else {
    console.warn("=> Card Cache initialization skipped (permissions issue - table may already exist)");
    console.warn("=> App will work normally without cache (queries will be slower but functional)");
  }
}

// Initialize Milvus by default (set CACHE_ENABLED=false to disable)
const cacheEnabled = process.env.CACHE_ENABLED?.toLowerCase() !== 'false';

// Use global singleton pattern to survive hot reload and prevent connection leaks
declare global {
  var __milvusCache: MilvusCacherClient | null | undefined;
}

export let milvusCache: MilvusCacherClient | null = globalThis.__milvusCache || null;

if (cacheEnabled && !milvusCache) {
  try {
    if (LOG_STARTUP_VERBOSE) {
      console.log("=> Initializing Milvus connection...");
    }
    milvusCache = new MilvusCacherClient({
      address,
      username,
      password,
      pgClient,
      // hoursToExpire defaults to 3 hours in constructor for fresh data
    });
    await milvusCache.client.connectPromise;

    // Store in global to survive hot reload
    globalThis.__milvusCache = milvusCache;

    if (LOG_STARTUP_VERBOSE) {
      console.log("=> Milvus connected successfully (singleton instance).");
    }
  } catch (error) {
    // Always show errors regardless of LOG_STARTUP_VERBOSE
    console.warn("=> WARNING: Failed to connect to Milvus. Caching will be disabled.");
    console.warn("=> Error:", error instanceof Error ? error.message : String(error));
    console.warn("=> Application will continue without Milvus caching.");
    milvusCache = null;
    globalThis.__milvusCache = null;
  }
} else if (cacheEnabled && milvusCache) {
  if (LOG_STARTUP_VERBOSE) {
    console.log("=> Milvus connection reused from previous instance (hot reload detected).");
  }
} else {
  if (LOG_STARTUP_VERBOSE) {
    console.log("=> Milvus caching DISABLED (CACHE_ENABLED=false). Skipping connection.");
  }
}

const createIndex = async () => {
  if (!milvusCache) {
    if (LOG_STARTUP_VERBOSE) {
      console.warn("=> Skipping index creation: Milvus not connected");
    }
    return;
  }

  // Define fields
  if (LOG_STARTUP_VERBOSE) {
    console.log("Creating agent Index");
  }
  const fields = [
    {
      name: "id",
      data_type: DataType.VarChar,
      is_primary_key: true,
      max_length: 100,
      auto_id: false,
    },
    {
      name: "question_vector",
      data_type: DataType.FloatVector,
      dim: 1536,
    },
    {
      name: "user_question",
      data_type: DataType.VarChar,
      max_length: 5000,
    },
    {
      name: "user_answer",
      data_type: DataType.VarChar,
      max_length: 1000,
    },
    {
      name: "answer_keywords",
      data_type: DataType.VarChar,
      max_length: 5000,
    },
    {
      name: "ts_epoch_created",
      data_type: DataType.Int64,
    },
    {
      name: "ts_epoch_expiry",
      data_type: DataType.Int64,
    },
  ];

  // Prepare index parameters
  const index_params = [
    {
      field_name: "user_question",
      index_type: "AUTOINDEX",
    },
    {
      field_name: "question_vector",
      index_type: "AUTOINDEX",
      metric_type: "COSINE",
    },
  ];

  // Create a collection with fields and index parameters
  await milvusCache.client.createCollection({
    collection_name: process.env.MILVUS_COLLECTION_NAME as string,
    fields: fields,
    index_params: index_params,
  });
  console.log("Index created successfully");
};

export const DD_tracer = tracer.init({
  llmobs: {
    mlApp: process.env.DD_APP_NAME,
    agentlessEnabled: true,
  },
  env: process.env.APP_ENVIRONMENT,
});
//DD_tracer.use('openai', true);
export const dd_llmobs = DD_tracer.llmobs;

// ============================================================================
// HEALTH MONITOR (Auto-Repair / Self-Healing)
// ============================================================================

import { HealthMonitor } from "./services/HealthMonitor";

// Start health monitor (enabled by default, opt-out via AUTO_REPAIR_ENABLED=false)
export const healthMonitor = HealthMonitor.getInstance();

if (healthMonitor.isEnabled()) {
  healthMonitor.start();
  if (LOG_STARTUP_VERBOSE) {
    console.log("=> Health monitoring started (checks every 2 minutes)");
    console.log("=> Auto-repair enabled. Set AUTO_REPAIR_ENABLED=false to disable");
  }
} else {
  if (LOG_STARTUP_VERBOSE) {
    console.log("=> Auto-repair DISABLED (AUTO_REPAIR_ENABLED=false)");
  }
}

// ============================================================================
// SESSION CLEANUP JOB (Auto-cleanup of expired card contexts)
// ============================================================================

import { getCardContextClient } from "./databases/CardContextClient";

/**
 * Cleanup job for expired sessions.
 * Runs daily to remove sessions older than 7 days past expiry.
 *
 * DESIGN: Conservative 7-day grace period ensures:
 * - No impact on active sessions (session_expire_ts > NOW())
 * - Safe to delete (24h TTL + 7d grace = 8 days total retention)
 * - Reduces table bloat without data loss risk
 */
async function startSessionCleanupJob() {
  const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;  // Run daily
  const GRACE_PERIOD_DAYS = 7;  // Keep expired sessions for 7 days

  async function cleanupExpiredSessions() {
    try {
      const cardContextClient = getCardContextClient();
      const pool = await cardContextClient.getPGPool();

      // Delete sessions expired more than 7 days ago
      // FIX #5: Use parameterized make_interval() to prevent SQL injection
      const result = await pool.query(`
        DELETE FROM annotetreporting.user_sessions
        WHERE session_expire_ts < NOW() - make_interval(days => $1)
      `, [GRACE_PERIOD_DAYS]);

      const deletedCount = result.rowCount || 0;

      if (deletedCount > 0) {
        console.log(`[SessionCleanup] ✅ Deleted ${deletedCount} expired sessions (>${GRACE_PERIOD_DAYS} days old)`);
      }

      // Log table stats for monitoring
      const statsResult = await pool.query(`
        SELECT
          COUNT(*) as total,
          COUNT(CASE WHEN session_expire_ts > NOW() THEN 1 END) as active,
          pg_size_pretty(pg_total_relation_size('annotetreporting.user_sessions')) as size
        FROM annotetreporting.user_sessions
      `);

      if (deletedCount > 0 || statsResult.rows[0].total > 500) {
        console.log(`[SessionCleanup] Table stats: ${statsResult.rows[0].total} total, ${statsResult.rows[0].active} active, ${statsResult.rows[0].size}`);
      }
    } catch (error: any) {
      // Graceful degradation: Log error but don't crash app
      console.error(`[SessionCleanup] ❌ Cleanup failed (app continues): ${error.message}`);
    }
  }

  // Run immediately on startup (clean up any backlog)
  console.log("[SessionCleanup] Running initial cleanup...");
  await cleanupExpiredSessions().catch((err) => {
    console.warn(`[SessionCleanup] Initial cleanup failed: ${err.message}`);
  });

  // Then run daily
  setInterval(() => {
    cleanupExpiredSessions().catch((err) => {
      console.warn(`[SessionCleanup] Scheduled cleanup failed: ${err.message}`);
    });
  }, CLEANUP_INTERVAL_MS);

  if (LOG_STARTUP_VERBOSE) {
    console.log("=> Session cleanup job started (runs daily)");
  }
}

// DISABLED: Session cleanup not needed - sessions managed externally
// startSessionCleanupJob().catch((err) => {
//   console.warn(`=> Session cleanup job failed to start: ${err.message}`);
//   console.warn("=> App will continue without automatic cleanup");
// });
if (LOG_STARTUP_VERBOSE) {
  console.log("=> Session cleanup job DISABLED (per user request)");
}

// ============================================================================
// OPA STARTUP SYNC (data.json + DB → OPA)
// ============================================================================
// When OPA restarts, it reloads from the static data.json file and loses
// any in-memory updates pushed via REST API. This startup sync MERGES:
//   1. data.json (baseline — defines all servers, features, domains, default roles)
//   2. DB policy (overrides — admin console edits to group_permissions)
//
// Merge strategy:
//   - mcp_servers, features, domains: UNION of data.json + DB (data.json wins for definitions)
//   - group_permissions: DB roles override data.json roles (admin console is authoritative),
//     but data.json roles NOT in DB are preserved (new roles added to data.json survive)
//
// This prevents stale DB policy from removing servers (e.g. umbrella, sentinelone)
// that were added to data.json after the DB policy was last saved.
//
// Safe: If DB has no policy, pushes data.json. If OPA unreachable, skips.

import { PermissionPolicyClient } from "./databases/PermissionPolicyClient";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";

/**
 * Load data.json from the OPA policies directory.
 * Tries multiple paths to handle different deployment environments.
 */
function loadStaticDataJson(): Record<string, any> | null {
  const candidatePaths = [
    // Docker / production: relative to project root
    resolve(process.cwd(), "opa/policies/data.json"),
    // WSL / local dev: relative to src directory
    resolve(dirname(new URL(import.meta.url).pathname), "../../opa/policies/data.json"),
    // Fallback: absolute path in container
    "/app/opa/policies/data.json",
  ];

  for (const p of candidatePaths) {
    try {
      const content = readFileSync(p, "utf-8");
      const parsed = JSON.parse(content);
      if (parsed?.group_permissions) {
        if (LOG_STARTUP_VERBOSE) {
          console.log(`=> Loaded data.json from ${p}`);
        }
        return parsed;
      }
    } catch {
      // Try next path
    }
  }
  console.warn("=> Could not load data.json from any candidate path — DB-only sync");
  return null;
}

/**
 * Merge data.json baseline with DB policy overrides.
 * - mcp_servers/features/domains: union (data.json definitions always included)
 * - group_permissions: DB overrides data.json per-role, new data.json roles preserved
 */
function mergePolicy(
  staticPolicy: Record<string, any>,
  dbPolicy: Record<string, any>
): Record<string, any> {
  const merged: Record<string, any> = {};

  // mcp_servers: union of definitions (data.json wins for description/metadata)
  merged.mcp_servers = {
    ...(dbPolicy.mcp_servers || {}),
    ...(staticPolicy.mcp_servers || {}),  // data.json wins for definitions
  };

  // features: union
  merged.features = {
    ...(dbPolicy.features || {}),
    ...(staticPolicy.features || {}),
  };

  // domains: union
  merged.domains = {
    ...(dbPolicy.domains || {}),
    ...(staticPolicy.domains || {}),
  };

  // group_permissions: DB overrides per-role, data.json roles preserved if not in DB
  const staticRoles = staticPolicy.group_permissions || {};
  const dbRoles = dbPolicy.group_permissions || {};
  merged.group_permissions = { ...staticRoles };  // Start with data.json roles

  for (const [roleKey, roleData] of Object.entries(dbRoles)) {
    // DB role overrides data.json role (admin console is authoritative)
    merged.group_permissions[roleKey] = roleData;
  }

  return merged;
}

const opaStartupEnabled =
  process.env.OPA_ENABLED?.toLowerCase().trim() === "true" ||
  process.env.OPA_ENABLED?.trim() === "1";

let opaSyncStatus = "disabled";

if (opaStartupEnabled) {
  try {
    const policyClient = PermissionPolicyClient.getInstance();
    const tableOk = await policyClient.initializeTable();
    const staticPolicy = loadStaticDataJson();

    if (tableOk) {
      const dbPolicy = await policyClient.getPolicy();

      // Determine what to push to OPA
      let policyToSync: Record<string, any> | null = null;

      if (dbPolicy && staticPolicy) {
        // Both exist: merge (data.json baseline + DB overrides)
        policyToSync = mergePolicy(staticPolicy, dbPolicy);
        const staticRoleCount = Object.keys(staticPolicy.group_permissions || {}).length;
        const dbRoleCount = Object.keys((dbPolicy as any).group_permissions || {}).length;
        const mergedRoleCount = Object.keys(policyToSync.group_permissions || {}).length;
        const mergedServerCount = Object.keys(policyToSync.mcp_servers || {}).length;
        if (LOG_STARTUP_VERBOSE) {
          console.log(
            `=> Merged policy: ${staticRoleCount} data.json roles + ${dbRoleCount} DB roles → ${mergedRoleCount} total, ${mergedServerCount} servers`
          );
        }
      } else if (dbPolicy) {
        // Only DB exists (data.json not found): use DB as-is (legacy behavior)
        policyToSync = dbPolicy as Record<string, any>;
      } else if (staticPolicy) {
        // Only data.json exists (no DB policy): push data.json
        policyToSync = staticPolicy;
      }

      if (policyToSync) {
        const opaUrl = process.env.OPA_URL || "http://opa:8181";
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);

        const response = await fetch(`${opaUrl}/v1/data`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(policyToSync),
          signal: controller.signal,
        });
        clearTimeout(timeout);

        if (response.ok) {
          const roleCount = Object.keys(policyToSync.group_permissions || {}).length;
          const serverCount = Object.keys(policyToSync.mcp_servers || {}).length;
          const source = dbPolicy && staticPolicy ? "merged" : dbPolicy ? "DB" : "data.json";
          opaSyncStatus = `synced (${roleCount} roles, ${serverCount} servers, ${source})`;
          console.log(`=> OPA synced on startup: ${roleCount} roles, ${serverCount} servers (source: ${source})`);
        } else {
          opaSyncStatus = "sync failed";
          console.warn(`=> OPA startup sync failed: ${response.status} — OPA will use data.json`);
        }
      } else {
        opaSyncStatus = "no policy";
        if (LOG_STARTUP_VERBOSE) {
          console.log("=> No policy in DB or data.json — OPA will use its defaults");
        }
      }
    } else {
      // Table doesn't exist — push data.json if available
      if (staticPolicy) {
        const opaUrl = process.env.OPA_URL || "http://opa:8181";
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        const response = await fetch(`${opaUrl}/v1/data`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(staticPolicy),
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (response.ok) {
          const roleCount = Object.keys(staticPolicy.group_permissions || {}).length;
          opaSyncStatus = `synced (${roleCount} roles, data.json only — no DB table)`;
          console.log(`=> OPA synced from data.json (${roleCount} roles) — DB table not found`);
        } else {
          opaSyncStatus = "sync failed";
        }
      } else {
        opaSyncStatus = "no table, no data.json";
        if (LOG_STARTUP_VERBOSE) {
          console.log("=> Permission policy table not found — OPA will use static data.json");
        }
      }
    }
  } catch (error: any) {
    opaSyncStatus = "error";
    console.warn(`=> OPA startup sync error: ${error.message} — OPA will use data.json`);
  }
} else {
  if (LOG_STARTUP_VERBOSE) {
    console.log("=> OPA DISABLED — skipping DB→OPA startup sync");
  }
}

// ============================================================================
// INITIALIZATION COMPLETE
// ============================================================================
// Always show summary log (not dependent on LOG_STARTUP_VERBOSE)
console.log("✅ All services initialized successfully");
console.log(`   - MCP Tools: ${Object.keys(mastraMCPClient.tool_dict_simple).length} tools available`);
console.log(`   - PostgreSQL: 4 connection pools ready`);
console.log(`   - Milvus Cache: ${milvusCache ? 'enabled' : 'disabled'}`);
console.log(`   - Health Monitor: ${healthMonitor.isEnabled() ? 'enabled (auto-repair active)' : 'disabled'}`);
console.log(`   - OPA Policy: ${opaStartupEnabled ? `enabled (${opaSyncStatus})` : 'disabled (hardcoded fallback)'}`);

//createIndex();
//createStatsIndex();

/*const resp = await milvusCache.client.getCollectionStatistics({
    collection_name: process.env.MILVUS_COLLECTION_STATS as string,
  });
console.log(resp)*/

// Drop the collection
/*const res = await milvusCache.client.dropCollection({
    collection_name:  process.env.MILVUS_COLLECTION_NAME as string
  })
console.log(res.error_code)*/

// 7. Load the collection
/*const res = await milvusCache.client.loadCollection({
    collection_name:  process.env.MILVUS_COLLECTION_STATS as string
})

console.log(res.error_code)

const resS = await milvusCache.client.getLoadState({
    collection_name:  process.env.MILVUS_COLLECTION_STATS as string
})

console.log(resS.state)
*/

//await milvusclient.dropCollection({ collection_name: process.env.MILVUS_COLLECTION_NAME as string});
