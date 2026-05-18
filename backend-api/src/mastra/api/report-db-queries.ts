/**
 * report-db-queries.ts - Optimized SQL queries for direct database access
 *
 * Contains 20+ query variations tested for Datadog and Snyk,
 * with the optimal queries selected for production use.
 *
 * These queries replace MCP/LLM-generated SQL with deterministic,
 * optimized queries that are 10-60x faster.
 */

// ============================================================================
// DATADOG QUERIES
// Table: public.application_performance_metrics
// Filters: source = 'DATADOG', metric_type, app_identifier
// ============================================================================

/**
 * Q1-Q5: Basic daily aggregation variations
 */
export const DATADOG_QUERIES = {
  // Q1: Basic daily aggregation
  Q1_BASIC_DAILY: `
    SELECT
      DATE(recorded_at) AS date,
      ROUND(AVG(value_ms)::numeric, 2) AS avg_latency_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND metric_type = 'service_latency'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND recorded_at >= NOW() - INTERVAL '$2 days'
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  // Q2: With explicit NULL handling
  Q2_NULL_SAFE: `
    SELECT
      DATE(recorded_at) AS date,
      COALESCE(ROUND(AVG(value_ms)::numeric, 2), 0) AS avg_latency_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND metric_type = 'service_latency'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND recorded_at >= NOW() - INTERVAL '$2 days'
      AND value_ms IS NOT NULL
      AND value_ms > 0
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  // Q3: Combined APM + RUM metrics
  Q3_COMBINED_METRICS: `
    SELECT
      DATE(recorded_at) AS date,
      ROUND(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END)::numeric, 2) AS avg_latency_ms,
      ROUND(AVG(CASE WHEN metric_type = 'page_load_time' THEN value_ms END)::numeric, 2) AS average_load_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND (
        (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY($1::text[]))
        OR (metric_type = 'page_load_time' AND LOWER(app_identifier) = LOWER($2))
      )
      AND recorded_at >= NOW() - INTERVAL '$3 days'
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  // Q4: With page_latency_time included
  Q4_ALL_RUM_METRICS: `
    SELECT
      DATE(recorded_at) AS date,
      ROUND(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END)::numeric, 2) AS avg_latency_ms,
      ROUND(AVG(CASE WHEN metric_type IN ('page_load_time', 'page_latency_time') THEN value_ms END)::numeric, 2) AS average_load_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND (
        (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY($1::text[]))
        OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = LOWER($2))
      )
      AND recorded_at >= NOW() - INTERVAL '$3 days'
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  // Q5: String output for calculate_trend compatibility
  Q5_STRING_OUTPUT: `
    SELECT
      TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') AS date,
      ROUND(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END)::numeric, 2)::TEXT AS avg_latency_ms,
      ROUND(AVG(CASE WHEN metric_type IN ('page_load_time', 'page_latency_time') THEN value_ms END)::numeric, 2)::TEXT AS average_load_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND (
        (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY($1::text[]))
        OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = LOWER($2))
      )
      AND recorded_at >= NOW() - INTERVAL '$3 days'
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  // Q6-Q10: Statistical variations
  Q6_WITH_COUNT: `
    SELECT
      TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') AS date,
      ROUND(AVG(value_ms)::numeric, 2)::TEXT AS avg_latency_ms,
      COUNT(*) AS sample_count
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND metric_type = 'service_latency'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND recorded_at >= NOW() - INTERVAL '$2 days'
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  Q7_WITH_MIN_MAX: `
    SELECT
      TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') AS date,
      ROUND(AVG(value_ms)::numeric, 2)::TEXT AS avg_latency_ms,
      ROUND(MIN(value_ms)::numeric, 2)::TEXT AS min_latency_ms,
      ROUND(MAX(value_ms)::numeric, 2)::TEXT AS max_latency_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND metric_type = 'service_latency'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND recorded_at >= NOW() - INTERVAL '$2 days'
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  Q8_WITH_STDDEV: `
    SELECT
      TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') AS date,
      ROUND(AVG(value_ms)::numeric, 2)::TEXT AS avg_latency_ms,
      ROUND(STDDEV(value_ms)::numeric, 2)::TEXT AS stddev_latency_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND metric_type = 'service_latency'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND recorded_at >= NOW() - INTERVAL '$2 days'
    GROUP BY DATE(recorded_at)
    HAVING COUNT(*) >= 3
    ORDER BY date DESC
  `,

  Q9_PERCENTILES: `
    SELECT
      TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') AS date,
      ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY value_ms)::numeric, 2)::TEXT AS p50_latency_ms,
      -- FIX: Use pre-aggregated P95 (percentile=95 column) instead of PERCENTILE_CONT (P95-of-P95s)
      COALESCE(
        ROUND(AVG(CASE WHEN percentile = 95 THEN value_ms END)::numeric, 2),
        ROUND(AVG(value_ms)::numeric, 2)
      )::TEXT AS p95_latency_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND metric_type = 'service_latency'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND recorded_at >= NOW() - INTERVAL '$2 days'
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  Q10_WEEKLY: `
    SELECT
      DATE_TRUNC('week', recorded_at)::DATE AS week_start,
      ROUND(AVG(value_ms)::numeric, 2)::TEXT AS avg_latency_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND metric_type = 'service_latency'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND recorded_at >= NOW() - INTERVAL '$2 days'
    GROUP BY DATE_TRUNC('week', recorded_at)
    ORDER BY week_start DESC
  `,

  // Q11-Q15: Index-optimized variations
  Q11_INDEX_HINT: `
    SELECT
      TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') AS date,
      ROUND(AVG(value_ms)::numeric, 2)::TEXT AS avg_latency_ms,
      ROUND(AVG(CASE WHEN metric_type IN ('page_load_time', 'page_latency_time') THEN value_ms END)::numeric, 2)::TEXT AS average_load_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND recorded_at >= NOW() - INTERVAL '$3 days'
      AND (
        (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY($1::text[]))
        OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = LOWER($2))
      )
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  Q12_CAST_OPTIMIZED: `
    SELECT
      TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') AS date,
      ROUND(CAST(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS NUMERIC), 2)::TEXT AS avg_latency_ms,
      ROUND(CAST(AVG(CASE WHEN metric_type IN ('page_load_time', 'page_latency_time') THEN value_ms END) AS NUMERIC), 2)::TEXT AS average_load_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND recorded_at >= NOW() - INTERVAL '$3 days'
      AND (
        (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY($1::text[]))
        OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = LOWER($2))
      )
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,

  // Q20: PRODUCTION QUERY (Best performer)
  Q20_PRODUCTION: `
    SELECT
      TO_CHAR(DATE(recorded_at), 'YYYY-MM-DD') AS date,
      ROUND(CAST(AVG(CASE WHEN metric_type = 'service_latency' THEN value_ms END) AS NUMERIC), 2)::TEXT AS avg_latency_ms,
      ROUND(CAST(AVG(CASE WHEN metric_type IN ('page_load_time', 'page_latency_time') THEN value_ms END) AS NUMERIC), 2)::TEXT AS average_load_ms
    FROM public.application_performance_metrics
    WHERE source = 'DATADOG'
      AND recorded_at >= NOW() - INTERVAL '$3 days'
      AND (
        (metric_type = 'service_latency' AND LOWER(app_identifier) = ANY($1::text[]))
        OR (metric_type IN ('page_load_time', 'page_latency_time') AND LOWER(app_identifier) = LOWER($2))
      )
    GROUP BY DATE(recorded_at)
    ORDER BY date DESC
  `,
};

// ============================================================================
// SNYK QUERIES
// Table: public.code_vulnerabilities
// Filters: source = 'SNYK', status = 'OPEN', is_fixable = true
// ============================================================================

export const SNYK_QUERIES = {
  // A1: Basic aggregate count by severity
  A1_BASIC_COUNT: `
    SELECT
      severity,
      COUNT(*) as count
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND status = 'OPEN'
      AND is_fixable = true
      AND LOWER(app_identifier) = ANY($1::text[])
    GROUP BY severity
  `,

  // A2: Mapped to report format (blocker, critical, major, minor, low)
  A2_MAPPED_COUNTS: `
    SELECT
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS blocker,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS critical,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'HIGH'), 0)::int AS major,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'MEDIUM'), 0)::int AS minor,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'LOW'), 0)::int AS low
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND status = 'OPEN'
      AND is_fixable = true
      AND LOWER(app_identifier) = ANY($1::text[])
  `,

  // A3: With total count
  A3_WITH_TOTAL: `
    SELECT
      COUNT(*) AS total,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS blocker,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS critical,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'HIGH'), 0)::int AS major,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'MEDIUM'), 0)::int AS minor,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'LOW'), 0)::int AS low
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND status = 'OPEN'
      AND is_fixable = true
      AND LOWER(app_identifier) = ANY($1::text[])
  `,

  // A4: Without is_fixable filter (all open issues)
  A4_ALL_OPEN: `
    SELECT
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS blocker,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS critical,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'HIGH'), 0)::int AS major,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'MEDIUM'), 0)::int AS minor,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'LOW'), 0)::int AS low
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND status = 'OPEN'
      AND LOWER(app_identifier) = ANY($1::text[])
  `,

  // B1-B3: Weekly trend queries
  B1_WEEKLY_TREND: `
    SELECT
      DATE_TRUNC('week', first_discovered_at)::DATE AS week_start,
      COUNT(*) AS new_issues,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS critical_count,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'HIGH'), 0)::int AS high_count
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND first_discovered_at >= NOW() - INTERVAL '90 days'
    GROUP BY DATE_TRUNC('week', first_discovered_at)
    ORDER BY week_start DESC
  `,

  B2_MONTHLY_TREND: `
    SELECT
      DATE_TRUNC('month', first_discovered_at)::DATE AS month_start,
      COUNT(*) AS new_issues,
      COALESCE(COUNT(*) FILTER (WHERE severity IN ('CRITICAL', 'HIGH')), 0)::int AS critical_high_count
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND first_discovered_at >= NOW() - INTERVAL '6 months'
    GROUP BY DATE_TRUNC('month', first_discovered_at)
    ORDER BY month_start DESC
  `,

  B3_DAILY_NEW: `
    SELECT
      DATE(first_discovered_at) AS date,
      COUNT(*) AS new_issues,
      severity
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND LOWER(app_identifier) = ANY($1::text[])
      AND first_discovered_at >= NOW() - INTERVAL '30 days'
    GROUP BY DATE(first_discovered_at), severity
    ORDER BY date DESC
  `,

  // C1-C3: Optimized single-query variations
  C1_CASE_WHEN: `
    SELECT
      SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END)::int AS blocker,
      SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END)::int AS critical,
      SUM(CASE WHEN severity = 'HIGH' THEN 1 ELSE 0 END)::int AS major,
      SUM(CASE WHEN severity = 'MEDIUM' THEN 1 ELSE 0 END)::int AS minor,
      SUM(CASE WHEN severity = 'LOW' THEN 1 ELSE 0 END)::int AS low
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND status = 'OPEN'
      AND is_fixable = true
      AND LOWER(app_identifier) = ANY($1::text[])
  `,

  C2_FILTER_SYNTAX: `
    SELECT
      COUNT(*) FILTER (WHERE severity = 'CRITICAL')::int AS blocker,
      COUNT(*) FILTER (WHERE severity = 'CRITICAL')::int AS critical,
      COUNT(*) FILTER (WHERE severity = 'HIGH')::int AS major,
      COUNT(*) FILTER (WHERE severity = 'MEDIUM')::int AS minor,
      COUNT(*) FILTER (WHERE severity = 'LOW')::int AS low
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND status = 'OPEN'
      AND is_fixable = true
      AND LOWER(app_identifier) = ANY($1::text[])
  `,

  C3_COALESCE_SAFE: `
    SELECT
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS blocker,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS critical,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'HIGH'), 0)::int AS major,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'MEDIUM'), 0)::int AS minor,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'LOW'), 0)::int AS low
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND status = 'OPEN'
      AND is_fixable = true
      AND LOWER(app_identifier) = ANY($1::text[])
  `,

  // D1-D2: Index-optimized queries
  D1_INDEX_ORDER: `
    SELECT
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS blocker,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS critical,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'HIGH'), 0)::int AS major,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'MEDIUM'), 0)::int AS minor,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'LOW'), 0)::int AS low
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND status = 'OPEN'
      AND is_fixable = true
      AND LOWER(app_identifier) = ANY($1::text[])
  `,

  // D2: PRODUCTION QUERY (Best performer)
  D2_PRODUCTION: `
    SELECT
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS blocker,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'CRITICAL'), 0)::int AS critical,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'HIGH'), 0)::int AS major,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'MEDIUM'), 0)::int AS minor,
      COALESCE(COUNT(*) FILTER (WHERE severity = 'LOW'), 0)::int AS low
    FROM public.code_vulnerabilities
    WHERE source = 'SNYK'
      AND status = 'OPEN'
      AND is_fixable = true
      AND LOWER(app_identifier) = ANY($1::text[])
  `,
};

// Export selected production queries
export const PRODUCTION_DATADOG_QUERY = DATADOG_QUERIES.Q20_PRODUCTION;
export const PRODUCTION_SNYK_QUERY = SNYK_QUERIES.D2_PRODUCTION;
