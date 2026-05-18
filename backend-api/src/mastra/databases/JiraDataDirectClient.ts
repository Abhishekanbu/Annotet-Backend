/**
 * JiraDataDirectClient - Direct Postgres queries for raw Jira demo data
 *
 * Queries local tables populated with demo records so that chat questions
 * like "show me Jira issues for Cloud Cost Optimizer" or "who are the
 * Jira users" return real data without calling a live Jira API / MCP tool.
 *
 * Tables:
 *   public.jira_issues    (88 rows)  – individual Jira tickets
 *   public.jira_projects  (6 rows)   – Jira project list
 *   public.jira_users     (12 rows)  – Jira user directory
 *   public.jira_teams     (6 rows)   – team names
 *   public.jira_comments  (4 rows)   – ticket comments
 *
 * Naming normalisation
 * --------------------
 * Project, user, and team lookups all use ILIKE / LOWER() so exact-case
 * matching is never required from the caller.  normalizeProjectName() also
 * tries common aliases (e.g. "CCO" → "Cloud Cost Optimizer").
 *
 * Logging contract
 * ----------------
 * Every naturalLanguageQuery() call appends structured log lines:
 *   [Intent]  which intent was detected
 *   [Table]   which table(s) were queried, and why
 *   [NoRows]  filters applied when 0 rows returned
 */

import { PostgresBaseClient } from "./PostgresBaseClient";

// ─── Return types ─────────────────────────────────────────────────────────────

export interface JiraIssueRow {
  issue_id: number;
  project_name: string;
  project_key: string;
  title: string;
  status: string;
  priority: string;
  assignee_name: string;
  assignee_role: string;
  created_at: string;
  updated_at: string;
  age_days: number;
  comment_count: number;
}

export interface JiraProjectRow {
  project_id: number;
  name: string;
  key: string;
  created_at: string;
  total_issues: number;
  open_issues: number;
  in_progress_issues: number;
  done_issues: number;
}

export interface JiraUserRow {
  user_id: number;
  name: string;
  email: string;
  role: string;
  total_issues: number;
  open_issues: number;
}

/** Structured response returned by naturalLanguageQuery() */
export interface JiraDirectQueryResult {
  format: "table" | "summary" | "no_data";
  headers?: string[];
  rows?: Record<string, string | number | null>[];
  summary?: string;
  row_count: number;
  /** Structured log: intent detected, table queried, no-rows reason */
  log: string[];
}

// ─── Normalisation helpers ────────────────────────────────────────────────────

/**
 * Map common project abbreviations / aliases to the project name stored in
 * the jira_projects table.  Extend this list as new demo projects are added.
 */
const PROJECT_ALIASES: Record<string, string> = {
  cco: "Cloud Cost Optimizer",
  "cloud cost": "Cloud Cost Optimizer",
  "cloud cost optimizer": "Cloud Cost Optimizer",
  devops: "DevOps Platform",
  "devops platform": "DevOps Platform",
  "infra ops": "Infra Ops",
  "infrastructure ops": "Infra Ops",
  "security ops": "Security Ops",
  "platform ops": "Platform Ops",
  // Common Jira team name aliases
  phoenix: "Phoenix Engineering",
  "phoenix engineering": "Phoenix Engineering",
};

/** Normalise a project name/abbreviation for ILIKE search */
function normalizeProjectName(text: string): string | null {
  const lower = text.toLowerCase().trim();
  if (PROJECT_ALIASES[lower]) return PROJECT_ALIASES[lower]!;
  // Return the original trimmed value so the caller can still try ILIKE
  return lower.length >= 2 ? lower : null;
}

/** Extract status values mentioned in free text */
function normalizeIssueStatus(text: string): string[] {
  const lower = text.toLowerCase();
  const found: string[] = [];
  if (/\b(open|new|created|unresolved)\b/.test(lower)) found.push("Open");
  if (/\b(in.?progress|wip|working|active|ongoing)\b/.test(lower)) found.push("In Progress");
  if (/\b(done|closed|resolved|complete|finished)\b/.test(lower)) found.push("Done");
  if (/\b(todo|to.?do|backlog)\b/.test(lower)) found.push("To Do");
  return found;
}

/** Extract priority values mentioned in free text */
function normalizeIssuePriority(text: string): string[] {
  const lower = text.toLowerCase();
  const found = new Set<string>();
  if (/\b(critical|p1|sev1|blocker)\b/.test(lower)) found.add("Critical");
  if (/\b(high|p2|major)\b/.test(lower)) found.add("High");
  if (/\b(medium|p3|moderate|normal)\b/.test(lower)) found.add("Medium");
  if (/\b(low|p4|minor|trivial)\b/.test(lower)) found.add("Low");
  return [...found];
}

/**
 * Try to extract a project or team name from the question.
 * Looks for PROJECT_ALIASES keys, then falls back to a short phrase
 * following common prepositions.
 */
function extractProjectFromQuestion(text: string): string | null {
  const lower = text.toLowerCase();
  // Check known aliases longest-first
  const sortedKeys = Object.keys(PROJECT_ALIASES).sort((a, b) => b.length - a.length);
  for (const alias of sortedKeys) {
    if (lower.includes(alias)) return PROJECT_ALIASES[alias]!;
  }
  // Generic "in/for/on [Capitalised Thing]" extraction
  const m = text.match(/\b(?:in|for|on|from|of)\s+([A-Z][A-Za-z0-9 -]{2,40})/);
  if (m) return m[1]!.trim();
  return null;
}

// ─── Client ───────────────────────────────────────────────────────────────────

export class JiraDataDirectClient extends PostgresBaseClient {
  constructor() {
    super({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT ?? "5432"),
      user: process.env.DATA_DB_USER ?? process.env.DB_USER,
      password: process.env.DATA_DB_PASSWORD ?? process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    });
  }

  // ─── Issues ────────────────────────────────────────────────────────────────

  async getIssues(opts: {
    projectPattern?: string;
    statuses?: string[];
    priorities?: string[];
    assigneePattern?: string;
    limit?: number;
  } = {}): Promise<JiraIssueRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const conds: string[] = [];
      const params: unknown[] = [];
      let i = 1;

      if (opts.projectPattern) {
        conds.push(`(LOWER(p.name) LIKE $${i} OR LOWER(p.key) LIKE $${i})`);
        params.push(`%${opts.projectPattern.toLowerCase()}%`);
        i++;
      }
      if (opts.statuses?.length) {
        conds.push(`ji.status = ANY($${i++})`);
        params.push(opts.statuses);
      }
      if (opts.priorities?.length) {
        conds.push(`ji.priority = ANY($${i++})`);
        params.push(opts.priorities);
      }
      if (opts.assigneePattern) {
        conds.push(`LOWER(u.name) LIKE $${i++}`);
        params.push(`%${opts.assigneePattern.toLowerCase()}%`);
      }

      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const lim = `LIMIT ${Math.min(opts.limit ?? 50, 200)}`;

      const sql = `
        SELECT
          ji.issue_id,
          COALESCE(p.name, 'Unknown Project')  AS project_name,
          COALESCE(p.key,  'N/A')              AS project_key,
          ji.title,
          ji.status,
          ji.priority,
          COALESCE(u.name, 'Unassigned')       AS assignee_name,
          COALESCE(u.role, 'N/A')              AS assignee_role,
          TO_CHAR(ji.created_at, 'YYYY-MM-DD') AS created_at,
          TO_CHAR(ji.updated_at, 'YYYY-MM-DD') AS updated_at,
          EXTRACT(DAY FROM NOW() - ji.created_at)::int AS age_days,
          COUNT(jc.comment_id)::int            AS comment_count
        FROM  public.jira_issues ji
        LEFT JOIN public.jira_projects p  ON p.project_id  = ji.project_id
        LEFT JOIN public.jira_users    u  ON u.user_id     = ji.assignee_id
        LEFT JOIN public.jira_comments jc ON jc.issue_id   = ji.issue_id
        ${where}
        GROUP BY ji.issue_id, p.name, p.key, u.name, u.role
        ORDER BY
          CASE ji.priority
            WHEN 'Critical' THEN 1 WHEN 'High' THEN 2 WHEN 'Medium' THEN 3
            WHEN 'Low'      THEN 4 ELSE 5 END,
          ji.created_at DESC
        ${lim}
      `;
      const res = await client.query(sql, params);
      return res.rows as JiraIssueRow[];
    } finally {
      client.release();
    }
  }

  async getIssueSummaryByProject(): Promise<Record<string, unknown>[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const sql = `
        SELECT
          COALESCE(p.name, 'Unknown Project')       AS project_name,
          COALESCE(p.key,  'N/A')                   AS project_key,
          COUNT(ji.issue_id)::int                   AS total,
          COUNT(*) FILTER (WHERE ji.status = 'Open')::int         AS open_count,
          COUNT(*) FILTER (WHERE ji.status = 'In Progress')::int  AS in_progress_count,
          COUNT(*) FILTER (WHERE ji.status = 'Done')::int         AS done_count,
          COUNT(*) FILTER (WHERE ji.priority = 'Critical')::int   AS critical_count,
          COUNT(*) FILTER (WHERE ji.priority = 'High')::int       AS high_count
        FROM  public.jira_issues ji
        LEFT JOIN public.jira_projects p ON p.project_id = ji.project_id
        GROUP BY p.name, p.key
        ORDER BY total DESC
      `;
      const res = await client.query(sql);
      return res.rows;
    } finally {
      client.release();
    }
  }

  async getIssuesByAssignee(opts: { projectPattern?: string } = {}): Promise<Record<string, unknown>[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const conds: string[] = [];
      const params: unknown[] = [];
      let i = 1;

      if (opts.projectPattern) {
        conds.push(`(LOWER(p.name) LIKE $${i} OR LOWER(p.key) LIKE $${i})`);
        params.push(`%${opts.projectPattern.toLowerCase()}%`);
        i++;
      }

      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const sql = `
        SELECT
          COALESCE(u.name, 'Unassigned') AS assignee,
          COALESCE(u.role, 'N/A')        AS role,
          COUNT(ji.issue_id)::int        AS total,
          COUNT(*) FILTER (WHERE ji.status NOT IN ('Done','Closed','Resolved'))::int AS open_count,
          COUNT(*) FILTER (WHERE ji.priority = 'Critical')::int                      AS critical_count
        FROM  public.jira_issues ji
        LEFT JOIN public.jira_users    u ON u.user_id    = ji.assignee_id
        LEFT JOIN public.jira_projects p ON p.project_id = ji.project_id
        ${where}
        GROUP BY u.name, u.role
        ORDER BY open_count DESC, total DESC
      `;
      const res = await client.query(sql, params);
      return res.rows;
    } finally {
      client.release();
    }
  }

  // ─── Projects ──────────────────────────────────────────────────────────────

  async getProjects(namePattern?: string): Promise<JiraProjectRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const conds: string[] = [];
      const params: unknown[] = [];
      let i = 1;

      if (namePattern) {
        conds.push(`(LOWER(p.name) LIKE $${i} OR LOWER(p.key) LIKE $${i})`);
        params.push(`%${namePattern.toLowerCase()}%`);
        i++;
      }

      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const sql = `
        SELECT
          p.project_id,
          p.name,
          p.key,
          TO_CHAR(p.created_at, 'YYYY-MM-DD') AS created_at,
          COUNT(ji.issue_id)::int              AS total_issues,
          COUNT(*) FILTER (WHERE ji.status = 'Open')::int        AS open_issues,
          COUNT(*) FILTER (WHERE ji.status = 'In Progress')::int AS in_progress_issues,
          COUNT(*) FILTER (WHERE ji.status = 'Done')::int        AS done_issues
        FROM  public.jira_projects p
        LEFT JOIN public.jira_issues ji ON ji.project_id = p.project_id
        ${where}
        GROUP BY p.project_id, p.name, p.key, p.created_at
        ORDER BY total_issues DESC
      `;
      const res = await client.query(sql, params);
      return res.rows as JiraProjectRow[];
    } finally {
      client.release();
    }
  }

  // ─── Users ─────────────────────────────────────────────────────────────────

  async getUsers(opts: { rolePattern?: string; namePattern?: string } = {}): Promise<JiraUserRow[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const conds: string[] = [];
      const params: unknown[] = [];
      let i = 1;

      if (opts.rolePattern) {
        conds.push(`LOWER(u.role) LIKE $${i++}`);
        params.push(`%${opts.rolePattern.toLowerCase()}%`);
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
          u.email,
          u.role,
          COUNT(ji.issue_id)::int AS total_issues,
          COUNT(*) FILTER (WHERE ji.status NOT IN ('Done','Closed','Resolved'))::int AS open_issues
        FROM  public.jira_users u
        LEFT JOIN public.jira_issues ji ON ji.assignee_id = u.user_id
        ${where}
        GROUP BY u.user_id, u.name, u.email, u.role
        ORDER BY open_issues DESC, u.name
      `;
      const res = await client.query(sql, params);
      return res.rows as JiraUserRow[];
    } finally {
      client.release();
    }
  }

  // ─── Teams ─────────────────────────────────────────────────────────────────

  async getTeams(): Promise<Record<string, unknown>[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const res = await client.query("SELECT team_name FROM public.jira_teams ORDER BY team_name");
      return res.rows;
    } finally {
      client.release();
    }
  }

  // ─── Comments ──────────────────────────────────────────────────────────────

  async getComments(opts: { issueId?: number; issuePattern?: string } = {}): Promise<Record<string, unknown>[]> {
    await this.ensureConnection();
    const client = await this.pool.connect();
    try {
      const conds: string[] = [];
      const params: unknown[] = [];
      let i = 1;

      if (opts.issueId) {
        conds.push(`jc.issue_id = $${i++}`);
        params.push(opts.issueId);
      }
      if (opts.issuePattern) {
        conds.push(`LOWER(ji.title) LIKE $${i++}`);
        params.push(`%${opts.issuePattern.toLowerCase()}%`);
      }

      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const sql = `
        SELECT
          jc.comment_id,
          jc.issue_id,
          ji.title                                AS issue_title,
          COALESCE(u.name, 'Unknown')             AS author,
          jc.comment,
          TO_CHAR(jc.created_at, 'YYYY-MM-DD')   AS created_at
        FROM  public.jira_comments jc
        LEFT JOIN public.jira_issues ji ON ji.issue_id = jc.issue_id
        LEFT JOIN public.jira_users  u  ON u.user_id   = jc.user_id
        ${where}
        ORDER BY jc.created_at DESC
        LIMIT 50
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
   * return a JiraDirectQueryResult with structured logging so callers can see:
   *   [Intent]  which intent was detected
   *   [Table]   which table(s) were queried, and why
   *   [NoRows]  why a query returned 0 rows (with filter details)
   *
   * Returns format="no_data" with a human-readable hint instead of a blank
   * response when zero rows match.
   */
  async naturalLanguageQuery(question: string): Promise<JiraDirectQueryResult> {
    const q = question.toLowerCase();
    const log: string[] = [];

    // ── Normalise intent signals ─────────────────────────────────────────
    const statuses  = normalizeIssueStatus(q);
    const priorities = normalizeIssuePriority(q);
    const projectHint = extractProjectFromQuestion(question);
    const projectPattern = projectHint ? normalizeProjectName(projectHint) : null;

    log.push(
      `[Intent] raw="${question.substring(0, 80)}" | statuses=${JSON.stringify(statuses)} | priorities=${JSON.stringify(priorities)} | project=${projectPattern ?? "none"}`
    );

    // ── Jira teams ────────────────────────────────────────────────────────
    if (/\b(jira\s*team|team\s*list|team\s*name|which\s*team|all\s*team)\b/.test(q)) {
      log.push("[Table] jira_teams — matched team list intent");
      const rows = await this.getTeams();
      if (!rows.length) {
        log.push("[NoRows] jira_teams — no rows found");
        return { format: "no_data", row_count: 0, summary: "No Jira teams found.", log };
      }
      return {
        format: "table",
        headers: ["Team Name"],
        rows: rows.map((r) => ({ "Team Name": r["team_name"] })),
        row_count: rows.length,
        log,
      };
    }

    // ── Jira users / members ──────────────────────────────────────────────
    if (/\b(jira\s*user|jira\s*member|developer|dev\s*team|assignee\s*list|who\s*(is|are)\s*(a\s*)?jira)\b/.test(q)) {
      log.push("[Table] jira_users — matched user list intent");
      const roleMatch = q.match(/\b(developer|engineer|manager|qa|tester|lead|architect)\b/);
      const rows = await this.getUsers({ rolePattern: roleMatch?.[0] });
      if (!rows.length) {
        log.push(`[NoRows] jira_users — no users for role=${roleMatch?.[0] ?? "any"}`);
        return { format: "no_data", row_count: 0, summary: "No matching Jira users found.", log };
      }
      return {
        format: "table",
        headers: ["Name", "Email", "Role", "Total Issues", "Open Issues"],
        rows: rows.map((r) => ({
          Name: r.name,
          Email: r.email,
          Role: r.role,
          "Total Issues": r.total_issues,
          "Open Issues": r.open_issues,
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── Jira projects ─────────────────────────────────────────────────────
    if (/\b(jira\s*project|project\s*list|all\s*project|which\s*project|list\s*project)\b/.test(q)) {
      log.push("[Table] jira_projects — matched project list intent");
      const rows = await this.getProjects(projectPattern ?? undefined);
      if (!rows.length) {
        log.push(`[NoRows] jira_projects — no rows for pattern=${projectPattern ?? "any"}`);
        return { format: "no_data", row_count: 0, summary: "No matching Jira projects found.", log };
      }
      return {
        format: "table",
        headers: ["Project", "Key", "Created", "Total Issues", "Open", "In Progress", "Done"],
        rows: rows.map((r) => ({
          Project: r.name,
          Key: r.key,
          Created: r.created_at,
          "Total Issues": r.total_issues,
          Open: r.open_issues,
          "In Progress": r.in_progress_issues,
          Done: r.done_issues,
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── Issue summary by project ──────────────────────────────────────────
    if (
      /\b(issue\s*summary|issue\s*by\s*project|project\s*breakdown|project\s*stat|how\s*many.*project)\b/.test(q) ||
      (/\b(issue|ticket)\b/.test(q) && /\b(count|summar|breakdown|overview|group|by)\b/.test(q))
    ) {
      log.push("[Table] jira_issues + jira_projects — matched issue summary by project intent");
      const rows = await this.getIssueSummaryByProject();
      if (!rows.length) {
        log.push("[NoRows] jira_issues — no issues found");
        return { format: "no_data", row_count: 0, summary: "No Jira issues found.", log };
      }
      return {
        format: "table",
        headers: ["Project", "Key", "Total", "Open", "In Progress", "Done", "Critical", "High"],
        rows: rows.map((r) => ({
          Project: r["project_name"],
          Key: r["project_key"],
          Total: r["total"],
          Open: r["open_count"],
          "In Progress": r["in_progress_count"],
          Done: r["done_count"],
          Critical: r["critical_count"],
          High: r["high_count"],
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── Issues by assignee / workload ─────────────────────────────────────
    if (/\b(assignee|who\s*(has|owns|handle)|workload|most\s*(issue|ticket)|by\s*user|by\s*developer)\b/.test(q)) {
      log.push("[Table] jira_issues + jira_users — matched assignee/workload intent");
      const rows = await this.getIssuesByAssignee({ projectPattern: projectPattern ?? undefined });
      if (!rows.length) {
        log.push(`[NoRows] jira_issues — no assignee data for project=${projectPattern ?? "all"}`);
        return { format: "no_data", row_count: 0, summary: "No issue assignment data found.", log };
      }
      return {
        format: "table",
        headers: ["Assignee", "Role", "Total Issues", "Open Issues", "Critical"],
        rows: rows.map((r) => ({
          Assignee: r["assignee"],
          Role: r["role"],
          "Total Issues": r["total"],
          "Open Issues": r["open_count"],
          Critical: r["critical_count"],
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── Comments ──────────────────────────────────────────────────────────
    if (/\b(comment|discussion|note|remark)\b/.test(q)) {
      log.push("[Table] jira_comments — matched comment intent");
      const issueIdMatch = q.match(/\b#?(\d{4,})\b/);
      const rows = await this.getComments({
        issueId: issueIdMatch ? parseInt(issueIdMatch[1]!) : undefined,
      });
      if (!rows.length) {
        log.push(`[NoRows] jira_comments — no comments for issueId=${issueIdMatch?.[1] ?? "any"}`);
        return { format: "no_data", row_count: 0, summary: "No Jira comments found.", log };
      }
      return {
        format: "table",
        headers: ["Comment ID", "Issue", "Author", "Comment", "Created"],
        rows: rows.map((r) => ({
          "Comment ID": r["comment_id"],
          Issue: r["issue_title"],
          Author: r["author"],
          Comment: String(r["comment"]).substring(0, 120),
          Created: r["created_at"],
        })),
        row_count: rows.length,
        log,
      };
    }

    // ── Default: issue list with filters ─────────────────────────────────
    log.push("[Table] jira_issues — default issue list intent");
    log.push(`[Reason] No specific sub-intent; filters: project=${projectPattern ?? "all"} statuses=${JSON.stringify(statuses)} priorities=${JSON.stringify(priorities)}`);

    // Default to open/in-progress issues when no status was specified
    const effectiveStatuses = statuses.length ? statuses : ["Open", "In Progress"];
    const rows = await this.getIssues({
      projectPattern: projectPattern ?? undefined,
      statuses: effectiveStatuses,
      priorities: priorities.length ? priorities : undefined,
    });

    if (!rows.length) {
      const hint =
        projectPattern
          ? `No issues found in project matching "${projectPattern}" with statuses ${JSON.stringify(effectiveStatuses)}. ` +
            `Check the project name or try "list jira projects" to see available projects.`
          : `No issues found matching statuses=${JSON.stringify(effectiveStatuses)} and priorities=${JSON.stringify(priorities)}.`;
      log.push(`[NoRows] ${hint}`);
      return { format: "no_data", row_count: 0, summary: hint, log };
    }

    return {
      format: "table",
      headers: ["ID", "Project", "Title", "Priority", "Status", "Assignee", "Created", "Age (days)"],
      rows: rows.map((r) => ({
        ID: r.issue_id,
        Project: r.project_name,
        Title: r.title,
        Priority: r.priority,
        Status: r.status,
        Assignee: r.assignee_name,
        Created: r.created_at,
        "Age (days)": r.age_days,
      })),
      row_count: rows.length,
      log,
    };
  }
}
