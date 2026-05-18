/**
 * ServiceNowDirectClient - Direct Postgres queries for ServiceNow-style demo data
 *
 * Queries local tables populated with demo records so that chat questions
 * like "show open P1 incidents" or "list change requests" return real data
 * without relying on a live ServiceNow API / MCP tool.
 *
 * Tables:
 *   public.incidents          (46 rows)  – incident tickets
 *   public.change_requests    (3 rows)   – change management tickets
 *   public.cmdb_items         (5 rows)   – configuration items
 *   public.cmdb_summary       (1 row)    – CMDB health snapshot
 *   public.snow_users         (10 rows)  – ServiceNow user directory
 *
 * Naming normalization
 * --------------------
 * All string comparisons use LOWER() / ILIKE so callers never need to
 * match exact case.  CI names, user names, priorities, and statuses are
 * normalised via helper functions before being passed into SQL.
 *
 * Logging contract
 * ----------------
 * Every naturalLanguageQuery() call appends structured lines to the
 * returned `log` array so the caller can see:
 *   [Intent]  which intent was detected
 *   [Table]   which table(s) were queried, and why
 *   [NoRows]  why a query returned 0 rows (with exact filter values)
 */

import { PostgresBaseClient } from "./PostgresBaseClient";

// ─── Return types ─────────────────────────────────────────────────────────────

export interface IncidentRow {
  incident_id: number;
  title: string;
  description: string;
  priority: string;
  status: string;
  assigned_to_name: string;
  ci_name: string;
  ci_type: string;
  created_at: string;
  resolved_at: string | null;
  age_days: number;
}

export interface ChangeRequestRow {
  change_id: number;
  title: string;
  status: string;
  requested_by_name: string;
  ci_name: string;
  ci_type: string;
  created_at: string;
  implemented_at: string | null;
  lead_time_days: number | null;
}

export interface CMDBItemRow {
  ci_id: number;
  name: string;
  type: string;
  status: string;
  open_incidents: number;
  pending_changes: number;
}

/** Structured response returned by naturalLanguageQuery() */
export interface DirectQueryResult {
  format: "table" | "summary" | "no_data";
  headers?: string[];
  rows?: Record<string, string | number | null>[];
  summary?: string;
  row_count: number;
  /** Structured log: intent detected, table queried, no-rows reason */
  log: string[];
}

// ─── Normalisation helpers ────────────────────────────────────────────────────

/** Map common user-facing priority terms to the canonical DB values */
const PRIORITY_ALIASES: Record<string, string> = {
  p1: "P1", critical: "P1", sev1: "P1", "severity 1": "P1", "severity one": "P1",
  p2: "P2", high: "P2", sev2: "P2", "severity 2": "P2", major: "P2",
  p3: "P3", medium: "P3", moderate: "P3", sev3: "P3", "severity 3": "P3",
  p4: "P4", low: "P4", sev4: "P4", "severity 4": "P4", minor: "P4",
  p5: "P5", informational: "P5", sev5: "P5",
};

/** Extract canonical priority values mentioned in free text */
function normalizePriority(text: string): string[] {
  const lower = text.toLowerCase();
  const found = new Set<string>();
  // Longest-match first to avoid "p1" matching inside "p10"
  const sortedKeys = Object.keys(PRIORITY_ALIASES).sort((a, b) => b.length - a.length);
  for (const alias of sortedKeys) {
    const re = new RegExp(`\\b${alias.replace(/\s+/g, "\\s+")}\\b`, "i");
    if (re.test(lower)) found.add(PRIORITY_ALIASES[alias]!);
  }
  return [...found];
}

/** Extract status values mentioned in free text */
function normalizeStatus(text: string): string[] {
  const lower = text.toLowerCase();
  const found: string[] = [];
  if (/\b(open|new|active|unresolved)\b/.test(lower)) found.push("Open");
  if (/\b(resolved|closed|done|fixed|completed|finished)\b/.test(lower)) found.push("Resolved");
  if (/\b(in.?progress|working|wip|ongoing)\b/.test(lower)) found.push("In Progress");
  if (/\bapproved\b/.test(lower)) found.push("Approved");
  if (/\b(pending|waiting|queued)\b/.test(lower)) found.push("Pending");
  if (/\bimplemented\b/.test(lower)) found.push("Implemented");
  return found;
}

/** Normalise a free-text CI reference to a pattern safe for ILIKE */
function normalizeCI(text: string): string | null {
  const lower = text.toLowerCase();
  // Named CI patterns
  const m =
    lower.match(/\b(ec2[-\w]*)\b/i) ||
    lower.match(/\b(rds[-\w]*)\b/i) ||
    lower.match(/\b(eks[-\w]*)\b/i) ||
    lower.match(/\b(alb[-\w]*)\b/i);
  if (m) return m[0].toUpperCase();
  // Generic type references
  if (/\bec2\b/.test(lower)) return "EC2";
  if (/\brds\b/.test(lower)) return "RDS";
  if (/\beks\b/.test(lower)) return "EKS";
  return null;
}

// ─── Client ───────────────────────────────────────────────────────────────────

export class ServiceNowDirectClient extends PostgresBaseClient {
  constructor() {
    super({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT ?? "5432"),
      user: process.env.DATA_DB_USER ?? process.env.DB_USER,
      password: process.env.DATA_DB_PASSWORD ?? process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    });
  }

  // ─── Incidents ─────────────────────────────────────────────────────────────

  async getIncidents(opts: {
    priorities?: string[];
    statuses?: string[];
    ciPattern?: string;
    assignedToPattern?: string;
    limit?: number;
  } = {}): Promise<IncidentRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const conds: string[] = [];
      const params: unknown[] = [];
      let i = 1;

      if (opts.priorities?.length) {
        conds.push(`i.priority = ANY($${i++})`);
        params.push(opts.priorities);
      }
      if (opts.statuses?.length) {
        conds.push(`i.status = ANY($${i++})`);
        params.push(opts.statuses);
      }
      if (opts.ciPattern) {
        conds.push(`LOWER(c.name) LIKE $${i++}`);
        params.push(`%${opts.ciPattern.toLowerCase()}%`);
      }
      if (opts.assignedToPattern) {
        conds.push(`LOWER(u.name) LIKE $${i++}`);
        params.push(`%${opts.assignedToPattern.toLowerCase()}%`);
      }

      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const lim = `LIMIT ${Math.min(opts.limit ?? 100, 200)}`;

      const sql = `
        SELECT
          i.incident_id,
          i.title,
          i.description,
          i.priority,
          i.status,
          COALESCE(u.name, 'Unassigned')  AS assigned_to_name,
          COALESCE(c.name, 'Unknown CI')  AS ci_name,
          COALESCE(c.type, 'Unknown')     AS ci_type,
          TO_CHAR(i.created_at,  'YYYY-MM-DD') AS created_at,
          TO_CHAR(i.resolved_at, 'YYYY-MM-DD') AS resolved_at,
          EXTRACT(DAY FROM NOW() - i.created_at)::int AS age_days
        FROM  public.incidents   i
        LEFT JOIN public.snow_users  u ON u.user_id = i.assigned_to
        LEFT JOIN public.cmdb_items  c ON c.ci_id   = i.ci_id
        ${where}
        ORDER BY
          CASE i.priority
            WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 WHEN 'P3' THEN 3
            WHEN 'P4' THEN 4 WHEN 'P5' THEN 5 ELSE 9 END,
          i.created_at DESC
        ${lim}
      `;
      const res = await client.query(sql, params);
      return res.rows as IncidentRow[];
    } finally {
      client.release();
    }
  }

  async getIncidentSummary(): Promise<Record<string, unknown>> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const sql = `
        SELECT
          COUNT(*)::int                                          AS total,
          COUNT(*) FILTER (WHERE status = 'Open')::int          AS open_count,
          COUNT(*) FILTER (WHERE status = 'Resolved')::int      AS resolved_count,
          COUNT(*) FILTER (WHERE priority = 'P1')::int          AS p1_count,
          COUNT(*) FILTER (WHERE priority = 'P2')::int          AS p2_count,
          COUNT(*) FILTER (WHERE priority = 'P3')::int          AS p3_count,
          COUNT(*) FILTER (WHERE resolved_at IS NULL)::int      AS unresolved_count,
          ROUND(AVG(
            EXTRACT(DAY FROM COALESCE(resolved_at, NOW()) - created_at)
          )::numeric, 1)                                         AS avg_age_days
        FROM public.incidents
      `;
      const res = await client.query(sql);
      return res.rows[0] ?? {};
    } finally {
      client.release();
    }
  }

  async getIncidentsByAssignee(): Promise<Record<string, unknown>[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const sql = `
        SELECT
          COALESCE(u.name, 'Unassigned')                            AS assignee,
          COALESCE(u.department, 'N/A')                             AS department,
          COUNT(*)::int                                             AS total,
          COUNT(*) FILTER (WHERE i.status = 'Open')::int           AS open_count,
          COUNT(*) FILTER (WHERE i.priority = 'P1')::int           AS p1_count,
          COUNT(*) FILTER (WHERE i.priority = 'P2')::int           AS p2_count
        FROM public.incidents i
        LEFT JOIN public.snow_users u ON u.user_id = i.assigned_to
        GROUP BY u.name, u.department
        ORDER BY total DESC
      `;
      const res = await client.query(sql);
      return res.rows;
    } finally {
      client.release();
    }
  }

  async getLongestOpenIncidents(limit = 10): Promise<Record<string, unknown>[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const sql = `
        SELECT
          i.incident_id,
          i.title,
          i.priority,
          i.status,
          COALESCE(u.name, 'Unassigned')  AS assigned_to_name,
          COALESCE(c.name, 'Unknown CI')  AS ci_name,
          TO_CHAR(i.created_at, 'YYYY-MM-DD') AS created_at,
          EXTRACT(DAY FROM NOW() - i.created_at)::int AS age_days
        FROM  public.incidents   i
        LEFT JOIN public.snow_users  u ON u.user_id = i.assigned_to
        LEFT JOIN public.cmdb_items  c ON c.ci_id   = i.ci_id
        WHERE i.resolved_at IS NULL
        ORDER BY i.created_at ASC
        LIMIT $1
      `;
      const res = await client.query(sql, [limit]);
      return res.rows;
    } finally {
      client.release();
    }
  }

  // ─── Change requests ───────────────────────────────────────────────────────

  async getChangeRequests(opts: {
    statuses?: string[];
    ciPattern?: string;
  } = {}): Promise<ChangeRequestRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const conds: string[] = [];
      const params: unknown[] = [];
      let i = 1;

      if (opts.statuses?.length) {
        conds.push(`cr.status = ANY($${i++})`);
        params.push(opts.statuses);
      }
      if (opts.ciPattern) {
        conds.push(`LOWER(c.name) LIKE $${i++}`);
        params.push(`%${opts.ciPattern.toLowerCase()}%`);
      }

      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const sql = `
        SELECT
          cr.change_id,
          cr.title,
          cr.status,
          COALESCE(u.name, 'Unknown')     AS requested_by_name,
          COALESCE(c.name, 'Unknown CI')  AS ci_name,
          COALESCE(c.type, 'Unknown')     AS ci_type,
          TO_CHAR(cr.created_at,     'YYYY-MM-DD') AS created_at,
          TO_CHAR(cr.implemented_at, 'YYYY-MM-DD') AS implemented_at,
          CASE WHEN cr.implemented_at IS NOT NULL
               THEN EXTRACT(DAY FROM cr.implemented_at - cr.created_at)::int
               ELSE NULL
          END AS lead_time_days
        FROM  public.change_requests cr
        LEFT JOIN public.snow_users  u ON u.user_id = cr.requested_by
        LEFT JOIN public.cmdb_items  c ON c.ci_id   = cr.ci_id
        ${where}
        ORDER BY cr.created_at DESC
      `;
      const res = await client.query(sql, params);
      return res.rows as ChangeRequestRow[];
    } finally {
      client.release();
    }
  }

  // ─── CMDB ──────────────────────────────────────────────────────────────────

  async getCMDBItems(opts: { statuses?: string[]; typePattern?: string } = {}): Promise<CMDBItemRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const conds: string[] = [];
      const params: unknown[] = [];
      let i = 1;

      if (opts.statuses?.length) {
        conds.push(`c.status = ANY($${i++})`);
        params.push(opts.statuses);
      }
      if (opts.typePattern) {
        conds.push(`LOWER(c.type) LIKE $${i++}`);
        params.push(`%${opts.typePattern.toLowerCase()}%`);
      }

      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const sql = `
        SELECT
          c.ci_id,
          c.name,
          c.type,
          c.status,
          COUNT(i.incident_id)  FILTER (WHERE i.status  != 'Resolved')::int    AS open_incidents,
          COUNT(cr.change_id)   FILTER (WHERE cr.status != 'Implemented')::int AS pending_changes
        FROM  public.cmdb_items c
        LEFT JOIN public.incidents       i  ON i.ci_id  = c.ci_id
        LEFT JOIN public.change_requests cr ON cr.ci_id = c.ci_id
        ${where}
        GROUP BY c.ci_id, c.name, c.type, c.status
        ORDER BY open_incidents DESC, c.name
      `;
      const res = await client.query(sql, params);
      return res.rows as CMDBItemRow[];
    } finally {
      client.release();
    }
  }

  async getCMDBSummary(): Promise<Record<string, unknown>> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const res = await client.query(
        "SELECT * FROM public.cmdb_summary ORDER BY generated_at DESC LIMIT 1"
      );
      return res.rows[0] ?? {};
    } finally {
      client.release();
    }
  }

  // ─── Users ─────────────────────────────────────────────────────────────────

  async getUsers(opts: { deptPattern?: string; namePattern?: string } = {}): Promise<Record<string, unknown>[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const conds: string[] = [];
      const params: unknown[] = [];
      let i = 1;

      if (opts.deptPattern) {
        conds.push(`LOWER(u.department) LIKE $${i++}`);
        params.push(`%${opts.deptPattern.toLowerCase()}%`);
      }
      if (opts.namePattern) {
        conds.push(`LOWER(u.name) LIKE $${i++}`);
        params.push(`%${opts.namePattern.toLowerCase()}%`);
      }

      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const sql = `
        SELECT
          u.user_id,
          u.name,
          u.department,
          COUNT(i.incident_id)  FILTER (WHERE i.status  != 'Resolved')::int AS open_incidents,
          COUNT(cr.change_id)::int                                            AS total_changes
        FROM  public.snow_users u
        LEFT JOIN public.incidents       i  ON i.assigned_to  = u.user_id
        LEFT JOIN public.change_requests cr ON cr.requested_by = u.user_id
        ${where}
        GROUP BY u.user_id, u.name, u.department
        ORDER BY open_incidents DESC, u.name
      `;
      const res = await client.query(sql, params);
      return res.rows;
    } finally {
      client.release();
    }
  }

  // ─── Natural-language dispatch ─────────────────────────────────────────────

  /**
   * Parse the intent from a free-text question, execute the right query, and
   * return a DirectQueryResult with a structured log so callers can observe
   * which intent was detected, which table was queried, and why.
   *
   * If zero rows match, the result has format="no_data" and a human-readable
   * summary explaining the filters that were applied.
   */
  async naturalLanguageQuery(question: string): Promise<DirectQueryResult> {
    const q = question.toLowerCase();
    const log: string[] = [];

    // ── Normalise intent signals from question text ──────────────────────
    const priorities  = normalizePriority(q);
    const statuses    = normalizeStatus(q);
    const ciPattern   = normalizeCI(q);
    log.push(
      `[Intent] raw="${question.substring(0, 80)}" | priorities=${JSON.stringify(priorities)} | statuses=${JSON.stringify(statuses)} | ci=${ciPattern ?? "none"}`
    );

    // ── CMDB summary ─────────────────────────────────────────────────────
    if (/\b(cmdb\s*(summar|health|overview|stat|completeness|coverage)|cmdb\s*report)\b/.test(q)) {
      log.push("[Table] cmdb_summary — matched cmdb summary/health intent");
      const s = await this.getCMDBSummary();
      if (!s["id"]) {
        log.push("[NoRows] cmdb_summary table has no rows yet");
        return { format: "no_data", row_count: 0, summary: "No CMDB summary data found.", log };
      }
      return {
        format: "summary",
        row_count: 1,
        summary:
          `CMDB Summary (as of ${s["generated_at"]}): ` +
          `Total CIs: ${s["total_cis"]}, Active: ${s["total_active"]}, ` +
          `Inactive: ${s["total_inactive"]}, Decommissioned: ${s["total_decommissioned"]}. ` +
          `Data completeness — FQDN: ${s["pct_with_fqdn"]}%, Serial: ${s["pct_with_serial"]}%, ` +
          `IP: ${s["pct_with_ip"]}%.`,
        log,
      };
    }

    // ── CMDB items ───────────────────────────────────────────────────────
    if (/\b(cmdb\s*(item|asset|server|entit|record|ci\b|cis\b)|configuration\s*item|config\s*item)\b/.test(q)) {
      log.push("[Table] cmdb_items — matched CMDB item / CI intent");
      const typeMatch = q.match(/\b(server|database|router|switch|firewall|load.?balancer|appliance)\b/);
      const ciStatuses = statuses.filter((s) => ["Active", "Inactive"].includes(s));
      const rows = await this.getCMDBItems({
        statuses: ciStatuses.length ? ciStatuses : undefined,
        typePattern: typeMatch?.[0],
      });
      if (!rows.length) {
        log.push(`[NoRows] cmdb_items — no rows for statuses=${JSON.stringify(ciStatuses)} type=${typeMatch?.[0] ?? "any"}`);
        return { format: "no_data", row_count: 0, summary: "No matching CMDB items found.", log };
      }
      return {
        format: "table",
        headers: ["CI ID", "Name", "Type", "Status", "Open Incidents", "Pending Changes"],
        rows: rows.map((r) => ({
          "CI ID": r.ci_id,
          Name: r.name,
          Type: r.type,
          Status: r.status,
          "Open Incidents": r.open_incidents,
          "Pending Changes": r.pending_changes,
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── Change requests ──────────────────────────────────────────────────
    if (/\b(change\s*request|rfc|request\s*for\s*change|change\s*ticket|change\s*order|change\s*mgmt)\b/.test(q)) {
      log.push("[Table] change_requests — matched change request intent");
      const rows = await this.getChangeRequests({
        statuses: statuses.length ? statuses : undefined,
        ciPattern: ciPattern ?? undefined,
      });
      if (!rows.length) {
        log.push(`[NoRows] change_requests — no rows for statuses=${JSON.stringify(statuses)} ci=${ciPattern ?? "any"}`);
        return { format: "no_data", row_count: 0, summary: "No matching change requests found.", log };
      }
      return {
        format: "table",
        headers: ["ID", "Title", "Status", "Requested By", "CI", "Created", "Implemented", "Lead Time (days)"],
        rows: rows.map((r) => ({
          ID: r.change_id,
          Title: r.title,
          Status: r.status,
          "Requested By": r.requested_by_name,
          CI: r.ci_name,
          Created: r.created_at,
          Implemented: r.implemented_at ?? "Pending",
          "Lead Time (days)": r.lead_time_days ?? "N/A",
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── Incident assignee / workload / ownership ─────────────────────────
    if (/\b(assign|owner|workload|who.*(own|handle|manag|work)|most\s*(incident|ticket))\b/.test(q)) {
      log.push("[Table] incidents + snow_users — matched assignee/workload intent");
      const rows = await this.getIncidentsByAssignee();
      if (!rows.length) {
        log.push("[NoRows] incidents + snow_users — no assignment data");
        return { format: "no_data", row_count: 0, summary: "No incident assignment data found.", log };
      }
      return {
        format: "table",
        headers: ["Assignee", "Department", "Total", "Open", "P1", "P2"],
        rows: rows.map((r) => ({
          Assignee: r["assignee"],
          Department: r["department"],
          Total: r["total"],
          Open: r["open_count"],
          P1: r["p1_count"],
          P2: r["p2_count"],
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── Longest-open / oldest incidents ──────────────────────────────────
    if (/\b(longest|oldest|most\s*aged|stale|unresolved.*long|open.*long)\b/.test(q)) {
      log.push("[Table] incidents — matched longest-open intent");
      const rows = await this.getLongestOpenIncidents(10);
      if (!rows.length) {
        log.push("[NoRows] incidents — no unresolved incidents found");
        return { format: "no_data", row_count: 0, summary: "No long-open incidents found.", log };
      }
      return {
        format: "table",
        headers: ["ID", "Title", "Priority", "Assigned To", "CI", "Created", "Age (days)"],
        rows: rows.map((r) => ({
          ID: r["incident_id"],
          Title: r["title"],
          Priority: r["priority"],
          "Assigned To": r["assigned_to_name"],
          CI: r["ci_name"],
          Created: r["created_at"],
          "Age (days)": r["age_days"],
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── ServiceNow users / staff ──────────────────────────────────────────
    if (/\b(snow\s*user|servicenow\s*user|staff|personnel|team\s*member|department|who\s*(are|is)\s*(in|on|part))\b/.test(q)) {
      log.push("[Table] snow_users — matched user/department intent");
      const deptMatch = q.match(/\b(it\b|hr\b|finance|engineering|ops|operations|devops|security)\b/);
      const rows = await this.getUsers({ deptPattern: deptMatch?.[0] });
      if (!rows.length) {
        log.push(`[NoRows] snow_users — no rows for dept=${deptMatch?.[0] ?? "any"}`);
        return { format: "no_data", row_count: 0, summary: "No matching users found.", log };
      }
      return {
        format: "table",
        headers: ["Name", "Department", "Open Incidents", "Total Changes"],
        rows: rows.map((r) => ({
          Name: r["name"],
          Department: r["department"],
          "Open Incidents": r["open_incidents"],
          "Total Changes": r["total_changes"],
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── Incident count / summary ──────────────────────────────────────────
    if (/\b(how\s*many|count|total|summar|overview|stat(istic)?)\b/.test(q) && /\bincident/.test(q)) {
      log.push("[Table] incidents — matched incident count/summary intent");
      const s = await this.getIncidentSummary();
      return {
        format: "summary",
        row_count: 1,
        summary:
          `Incidents: ${s["total"]} total — ${s["open_count"]} open, ${s["resolved_count"]} resolved. ` +
          `By priority: P1=${s["p1_count"]}, P2=${s["p2_count"]}, P3=${s["p3_count"]}. ` +
          `Avg age: ${s["avg_age_days"]} days.`,
        log,
      };
    }

    // ── Default: incident list (with any detected filters) ───────────────
    log.push("[Table] incidents — default incident list intent");
    log.push(`[Reason] No specific sub-intent matched; applying filters: priorities=${JSON.stringify(priorities)} statuses=${JSON.stringify(statuses)}`);

    // If no status was mentioned default to Open so the response is useful
    const effectiveStatuses = statuses.length ? statuses : ["Open"];
    const rows = await this.getIncidents({
      priorities: priorities.length ? priorities : undefined,
      statuses: effectiveStatuses,
      ciPattern: ciPattern ?? undefined,
    });

    if (!rows.length) {
      const hint =
        priorities.length || statuses.length
          ? `No incidents found matching priority=${JSON.stringify(priorities)}, status=${JSON.stringify(effectiveStatuses)}. ` +
            `Try broadening your search (e.g. remove the priority filter).`
          : "No open incidents found in the database.";
      log.push(`[NoRows] ${hint}`);
      return { format: "no_data", row_count: 0, summary: hint, log };
    }

    return {
      format: "table",
      headers: ["ID", "Title", "Priority", "Status", "Assigned To", "CI", "Created", "Age (days)"],
      rows: rows.map((r) => ({
        ID: r.incident_id,
        Title: r.title,
        Priority: r.priority,
        Status: r.status,
        "Assigned To": r.assigned_to_name,
        CI: r.ci_name,
        Created: r.created_at,
        "Age (days)": r.age_days,
      })),
      row_count: rows.length,
      log,
    };
  }
}
