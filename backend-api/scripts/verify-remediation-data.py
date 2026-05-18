#!/usr/bin/env python3
"""
Verification script for Remediation Progress Data
Checks the data discrepancy between "last month" and "current" counts
"""

import os
import sys

# Try to load dotenv
# Manual .env loading (handles special characters properly)
env_path = os.path.join(os.path.dirname(__file__), '..', '.env')
if os.path.exists(env_path):
    with open(env_path) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                key, value = line.split('=', 1)
                # Remove surrounding quotes if present
                value = value.strip()
                if (value.startswith('"') and value.endswith('"')) or \
                   (value.startswith("'") and value.endswith("'")):
                    value = value[1:-1]
                # Handle escaped characters (e.g., \$ -> $)
                value = value.replace('\\$', '$')
                os.environ[key] = value
    print(f"Loaded env from {env_path}")

try:
    import psycopg2
except ImportError:
    print("Installing psycopg2-binary...")
    os.system(f"{sys.executable} -m pip install psycopg2-binary -q")
    import psycopg2

def main():
    # Database connection - uses DATA_DB credentials (same as VulnerabilityMetricsClient)
    user = os.environ.get('VULN_DB_USER') or os.environ.get('DATA_DB_USER')
    password = os.environ.get('VULN_DB_PASSWORD') or os.environ.get('DATA_DB_PASSWORD')

    print(f"Connecting as user: {user}")

    conn = psycopg2.connect(
        host=os.environ.get('DB_HOST'),
        port=os.environ.get('DB_PORT', 5432),
        database=os.environ.get('DB_NAME'),
        user=user,
        password=password,
        sslmode='prefer'
    )
    cur = conn.cursor()

    print('\n' + '=' * 50)
    print('REMEDIATION DATA VERIFICATION')
    print('=' * 50 + '\n')

    # Query 1: Current count for Linux/OS/AWS
    print('1. CURRENT COUNT (Linux/OS/AWS - Active vulnerabilities today):')
    cur.execute("""
        SELECT COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND status IN ('Active', 'New', 'Re-Opened')
          AND LOWER(server_type) LIKE '%linux%'
          AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
          AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    """)
    result = cur.fetchone()
    print(f'   Current active: {result[0]}\n')

    # Query 2: "Last month" count using the CURRENT query logic
    print('2. LAST MONTH COUNT (using current query logic):')
    cur.execute("""
        SELECT COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND (status IN ('Active', 'New', 'Re-Opened') OR (status = 'Fixed' AND updated_at >= CURRENT_DATE - INTERVAL '30 days'))
          AND created_at < CURRENT_DATE - INTERVAL '30 days'
          AND LOWER(server_type) LIKE '%linux%'
          AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
          AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    """)
    result = cur.fetchone()
    print(f'   Last month (current logic): {result[0]}\n')

    # Query 3: Check status distribution
    print('3. STATUS DISTRIBUTION for Linux/OS/AWS:')
    cur.execute("""
        SELECT status, COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND LOWER(server_type) LIKE '%linux%'
          AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
          AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
        GROUP BY status
        ORDER BY count DESC
    """)
    results = cur.fetchall()
    print('   Status          | Count')
    print('   ----------------|--------')
    for row in results:
        print(f'   {row[0]:<15} | {row[1]}')
    print('')

    # Query 4: Check recent status changes (Fixed in last 30 days)
    print('4. RECENTLY FIXED (Linux/OS/AWS - Fixed in last 30 days):')
    cur.execute("""
        SELECT COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND status = 'Fixed'
          AND updated_at >= CURRENT_DATE - INTERVAL '30 days'
          AND LOWER(server_type) LIKE '%linux%'
          AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
          AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    """)
    result = cur.fetchone()
    print(f'   Recently fixed: {result[0]}\n')

    # Query 5: Check if there's deleted data
    print('5. DELETED RECORDS (Linux/OS/AWS - soft deleted):')
    cur.execute("""
        SELECT COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NOT NULL
          AND LOWER(server_type) LIKE '%linux%'
          AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
          AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    """)
    result = cur.fetchone()
    print(f'   Soft deleted: {result[0]}\n')

    # Query 6: Check total ever created
    print('6. TOTAL RECORDS EVER (Linux/OS/AWS - including deleted):')
    cur.execute("""
        SELECT COUNT(*) as count
        FROM vulnerability_findings
        WHERE LOWER(server_type) LIKE '%linux%'
          AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
          AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    """)
    result = cur.fetchone()
    print(f'   Total ever: {result[0]}\n')

    # Query 7: Check creation dates distribution
    print('7. CREATION DATE DISTRIBUTION (Linux/OS/AWS - non-deleted only):')
    cur.execute("""
        SELECT
          CASE
            WHEN created_at >= CURRENT_DATE - INTERVAL '30 days' THEN 'Last 30 days'
            WHEN created_at >= CURRENT_DATE - INTERVAL '60 days' THEN '30-60 days ago'
            WHEN created_at >= CURRENT_DATE - INTERVAL '90 days' THEN '60-90 days ago'
            ELSE 'Older than 90 days'
          END as period,
          COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND LOWER(server_type) LIKE '%linux%'
          AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
          AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
        GROUP BY 1
        ORDER BY MIN(created_at) DESC
    """)
    results = cur.fetchall()
    print('   Period               | Count')
    print('   ---------------------|--------')
    for row in results:
        print(f'   {row[0]:<20} | {row[1]}')
    print('')

    # Query 8: Breakdown for correct "last month" calculation
    print('8. CORRECT "LAST MONTH" BREAKDOWN:')
    cur.execute("""
        SELECT
          SUM(CASE WHEN status IN ('Active', 'New', 'Re-Opened') AND created_at < CURRENT_DATE - INTERVAL '30 days' THEN 1 ELSE 0 END) as still_active_old,
          SUM(CASE WHEN status = 'Fixed' AND updated_at >= CURRENT_DATE - INTERVAL '30 days' THEN 1 ELSE 0 END) as recently_fixed,
          SUM(CASE WHEN status NOT IN ('Active', 'New', 'Re-Opened', 'Fixed') AND updated_at >= CURRENT_DATE - INTERVAL '30 days' THEN 1 ELSE 0 END) as recently_other_status
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND LOWER(server_type) LIKE '%linux%'
          AND (LOWER(vulnerability_type) LIKE '%os%' AND LOWER(vulnerability_type) NOT LIKE '%non%os%')
          AND LOWER(COALESCE(details->>'hosted_at', '')) LIKE '%aws%'
    """)
    row = cur.fetchone()
    still_active_old = row[0] or 0
    recently_fixed = row[1] or 0
    recently_other = row[2] or 0

    print(f'   Still active (created >30 days ago): {still_active_old}')
    print(f'   Recently fixed (last 30 days): {recently_fixed}')
    print(f'   Recently changed to other status: {recently_other}')
    print(f'   ESTIMATED "Last Month" total: {still_active_old + recently_fixed + recently_other}')

    print('\n' + '=' * 50)
    print('VERIFICATION COMPLETE')
    print('=' * 50 + '\n')

    cur.close()
    conn.close()

if __name__ == '__main__':
    main()
