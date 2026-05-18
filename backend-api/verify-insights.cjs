const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DATA_DB_USER || process.env.DB_USER,
  password: process.env.DATA_DB_PASSWORD || process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

async function verify() {
  const client = await pool.connect();
  try {
    console.log('=== VERIFYING VULNERABILITY INSIGHTS ===\n');
    console.log('This script matches the EXACT query logic from VulnerabilityRemediationInsightsClient.ts\n');

    // Define filters (same as service)
    const activeStatusFilter = `AND status IN ('Active', 'New', 'Re-Opened')`;
    const installStatusFilter = `AND install_status NOT IN ('Retired', 'Disposed')`;

    // =====================================================================
    // STEP 1: Find Highest Risk Class (same as service query)
    // =====================================================================
    console.log('1. FINDING HIGHEST RISK CLASS');
    const highestRiskClassResult = await client.query(`
      SELECT
        server_type as class,
        COUNT(*) as critical_count
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        ${activeStatusFilter}
        ${installStatusFilter}
        AND (
          LOWER(severity) LIKE '%critical%'
          OR LOWER(severity) LIKE '%5%'
        )
      GROUP BY server_type
      ORDER BY critical_count DESC
      LIMIT 5
    `);

    console.log('   Top 5 risk classes by critical count:');
    highestRiskClassResult.rows.forEach((r, i) => {
      console.log(`   ${i+1}. ${r.class}: ${r.critical_count} critical`);
    });

    const highestRiskClass = highestRiskClassResult.rows[0]?.class || 'Unknown';
    const totalCriticalInHighestClass = parseInt(highestRiskClassResult.rows[0]?.critical_count || 0);
    console.log(`\n   >>> HIGHEST RISK CLASS: "${highestRiskClass}" with ${totalCriticalInHighestClass} critical vulnerabilities\n`);

    // =====================================================================
    // STEP 2: Get Top 10 Asset Hotspots (WITHIN highest risk class)
    // This matches the assetHotspotsQuery in the service
    // =====================================================================
    console.log('2. TOP 10 ASSET HOTSPOTS (within highest risk class: ' + highestRiskClass + ')');
    const assetHotspotsResult = await client.query(`
      WITH asset_metrics AS (
        SELECT
          v.configuration_item as asset_hostname,
          v.server_type as server_class,
          COUNT(*) FILTER (WHERE LOWER(v.severity) LIKE '%critical%' OR LOWER(v.severity) LIKE '%5%') as total_critical_count,
          COUNT(*) FILTER (WHERE LOWER(v.severity) LIKE '%high%' OR LOWER(v.severity) LIKE '%4%') as total_high_count,
          COUNT(*) FILTER (
            WHERE (LOWER(v.severity) LIKE '%critical%' OR LOWER(v.severity) LIKE '%5%')
            AND EXTRACT(day FROM NOW() - v.first_found_at) > 90
          ) as critical_over_90_days,
          COUNT(*) FILTER (WHERE LOWER(v.vulnerability_type) LIKE '%os%') as os_type_vuln_count
        FROM vulnerability_findings v
        WHERE v.deleted_at IS NULL
          AND v.status IN ('Active', 'New', 'Re-Opened')
          AND v.install_status NOT IN ('Retired', 'Disposed')
          AND v.server_type = $1
        GROUP BY v.configuration_item, v.server_type
      )
      SELECT
        ROW_NUMBER() OVER (
          ORDER BY
            total_critical_count DESC,
            critical_over_90_days DESC,
            os_type_vuln_count DESC
        ) as rank,
        asset_hostname,
        server_class,
        total_critical_count,
        total_high_count,
        critical_over_90_days,
        os_type_vuln_count
      FROM asset_metrics
      WHERE total_critical_count > 0 OR total_high_count > 0
      ORDER BY
        total_critical_count DESC,
        critical_over_90_days DESC,
        os_type_vuln_count DESC
      LIMIT 10
    `, [highestRiskClass]);

    let totalCriticalInTop10 = 0;
    let totalOver90InTop10 = 0;
    console.log('\n   Rank | Asset | Critical | >90 Days');
    console.log('   -----|-------|----------|----------');
    assetHotspotsResult.rows.forEach((r) => {
      console.log(`   ${r.rank}    | ${r.asset_hostname.substring(0, 20).padEnd(20)} | ${String(r.total_critical_count).padStart(8)} | ${String(r.critical_over_90_days).padStart(8)}`);
      totalCriticalInTop10 += parseInt(r.total_critical_count);
      totalOver90InTop10 += parseInt(r.critical_over_90_days);
    });

    // =====================================================================
    // STEP 3: Calculate the metrics that appear in the insight
    // =====================================================================
    console.log('\n3. CALCULATED METRICS FOR INSIGHTS');
    console.log('   ----------------------------------');
    console.log(`   Total Critical in "${highestRiskClass}" class: ${totalCriticalInHighestClass}`);
    console.log(`   Critical in Top 10 Assets: ${totalCriticalInTop10}`);
    console.log(`   Critical >90 days in Top 10: ${totalOver90InTop10}`);

    const concentrationPct = ((totalCriticalInTop10 / totalCriticalInHighestClass) * 100).toFixed(1);
    const over90Pct = ((totalOver90InTop10 / totalCriticalInTop10) * 100).toFixed(1);

    console.log('\n   >>> INSIGHT VALUES:');
    console.log(`   >>> Risk Concentration: ${concentrationPct}% of Critical in Top 10 Assets`);
    console.log(`   >>> Aging Risk: ${over90Pct}% of these (${totalOver90InTop10} vulns) are >90 days old`);

    // =====================================================================
    // STEP 4: Verify overall statistics
    // =====================================================================
    console.log('\n4. OVERALL STATISTICS (for comparison)');
    const overallStats = await client.query(`
      SELECT
        COUNT(*) as total_active_vulnerabilities,
        COUNT(DISTINCT configuration_item) as total_affected_assets,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%critical%' OR LOWER(severity) LIKE '%5%') as critical_vulnerabilities,
        COUNT(*) FILTER (WHERE LOWER(severity) LIKE '%high%' OR LOWER(severity) LIKE '%4%') as high_vulnerabilities,
        COUNT(*) FILTER (WHERE EXTRACT(day FROM NOW() - first_found_at) > 90) as over_90_days_total
      FROM vulnerability_findings
      WHERE deleted_at IS NULL
        ${activeStatusFilter}
        ${installStatusFilter}
    `);

    const stats = overallStats.rows[0];
    console.log(`   Total Active Vulnerabilities: ${stats.total_active_vulnerabilities}`);
    console.log(`   Total Affected Assets: ${stats.total_affected_assets}`);
    console.log(`   Total Critical (all classes): ${stats.critical_vulnerabilities}`);
    console.log(`   Total High: ${stats.high_vulnerabilities}`);
    console.log(`   Total >90 days old: ${stats.over_90_days_total}`);

    console.log('\n=== VERIFICATION COMPLETE ===');
    console.log('\nSUMMARY:');
    console.log(`The insight "Risk Concentration: ${concentrationPct}% of Critical in 10 Assets" is calculated as:`);
    console.log(`  - Filter by highest risk class: "${highestRiskClass}"`);
    console.log(`  - ${totalCriticalInTop10} critical vulns in top 10 assets / ${totalCriticalInHighestClass} total critical in that class = ${concentrationPct}%`);
    console.log(`\nThe insight "Aging Risk: ${over90Pct}% (${totalOver90InTop10} vulns) >90 days" is calculated as:`);
    console.log(`  - ${totalOver90InTop10} critical vulns >90 days old in top 10 assets / ${totalCriticalInTop10} total critical in top 10 = ${over90Pct}%`);

  } finally {
    client.release();
    pool.end();
  }
}

verify().catch(e => console.error('Error:', e.message));
