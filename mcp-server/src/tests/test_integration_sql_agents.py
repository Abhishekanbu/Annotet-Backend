#!/usr/bin/env python3
"""
Integration Tests for SQL Agents - End-to-End Flows
=====================================================

Tests real database connectivity and query execution for:
    - Snyk SQL Agent
    - Datadog SQL Agent

These tests require:
    - Active database connection (PostgreSQL)
    - Environment variables set (DB_PASSWORD)

Run with:
    pytest src/tests/test_integration_sql_agents.py -v
    pytest src/tests/test_integration_sql_agents.py -v -k "snyk"
    pytest src/tests/test_integration_sql_agents.py -v -k "datadog"

Skip integration tests:
    pytest src/tests/test_integration_sql_agents.py -v -m "not integration"
"""

import os
import sys
import pytest
import time
from typing import Dict, List, Optional
from unittest.mock import patch, MagicMock

# Add parent directory to path for imports
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from helper_methods import truncate

# Check if we have database credentials (SECURITY FIX: No hardcoded password)
DB_PASSWORD = os.getenv('DB_PASSWORD')
HAS_DB_CREDENTIALS = bool(DB_PASSWORD)

# Mark all tests in this module as integration tests
pytestmark = pytest.mark.integration


# ============================================================================
# Fixtures
# ============================================================================

@pytest.fixture(scope="module")
def db_config():
    """Database configuration for integration tests"""
    return {
        'host': os.getenv('DB_HOST', ''),
        'port': int(os.getenv('DB_PORT', '5432')),
        'database': os.getenv('DB_NAME', 'data-ingestion'),
        'user': os.getenv('DB_USER', 'svc_annot_dev'),
        'password': DB_PASSWORD,
        'sslmode': 'prefer' if os.getenv('DB_SSL', 'true').lower() == 'false' else 'require',
    }


@pytest.fixture(scope="module")
def snyk_agent(db_config):
    """Create Snyk SQL Agent for integration tests"""
    if not HAS_DB_CREDENTIALS:
        pytest.skip("DB_PASSWORD not set - skipping integration tests")

    try:
        from api.snyk_sql_agent import SnykSQLAgent
        agent = SnykSQLAgent(
            db_host=db_config['host'],
            db_port=db_config['port'],
            db_name=db_config['database'],
            db_user=db_config['user'],
            db_password=db_config['password'],
            provider='openai',  # Use mock for tests
            use_pool=False  # Don't use pool for isolated tests
        )
        return agent
    except Exception as e:
        pytest.skip(f"Could not create Snyk agent: {e}")


@pytest.fixture(scope="module")
def datadog_agent(db_config):
    """Create Datadog SQL Agent for integration tests"""
    if not HAS_DB_CREDENTIALS:
        pytest.skip("DB_PASSWORD not set - skipping integration tests")

    try:
        from api.datadog_sql_agent import DatadogSQLAgent
        agent = DatadogSQLAgent(
            db_host=db_config['host'],
            db_port=db_config['port'],
            db_name=db_config['database'],
            db_user=db_config['user'],
            db_password=db_config['password'],
            provider='openai',  # Use mock for tests
            use_pool=False  # Don't use pool for isolated tests
        )
        return agent
    except Exception as e:
        pytest.skip(f"Could not create Datadog agent: {e}")


# ============================================================================
# Snyk Integration Tests
# ============================================================================

class TestSnykIntegration:
    """Integration tests for Snyk SQL Agent"""

    def test_database_connection(self, db_config):
        """Test basic database connectivity"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        try:
            conn = psycopg2.connect(
                host=db_config['host'],
                port=db_config['port'],
                database=db_config['database'],
                user=db_config['user'],
                password=db_config['password'],
                sslmode=db_config.get('sslmode', 'require'),
                cursor_factory=RealDictCursor,
                connect_timeout=10
            )
            with conn.cursor() as cur:
                cur.execute("SELECT 1 AS test")
                result = cur.fetchone()
                assert result['test'] == 1
            conn.close()
        except Exception as e:
            pytest.fail(f"Database connection failed: {e}")

    def test_snyk_table_exists(self, db_config):
        """Test that code_vulnerabilities table exists"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT COUNT(*) AS cnt
                FROM information_schema.tables
                WHERE table_schema = 'public'
                  AND table_name = 'code_vulnerabilities'
            """)
            result = cur.fetchone()
            assert result['cnt'] == 1, "code_vulnerabilities table not found"
        conn.close()

    def test_snyk_data_exists(self, db_config):
        """Test that Snyk data exists in the table"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT COUNT(*) AS cnt
                FROM public.code_vulnerabilities
                WHERE source = 'SNYK'
            """)
            result = cur.fetchone()
            assert result['cnt'] > 0, "No Snyk data found in code_vulnerabilities"
            print(f"\n✅ Found {result['cnt']} Snyk vulnerabilities")
        conn.close()

    def test_snyk_severity_distribution(self, db_config):
        """Test Snyk severity distribution query"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT severity, COUNT(*) AS count
                FROM public.code_vulnerabilities
                WHERE source = 'SNYK' AND status = 'OPEN'
                GROUP BY severity
                ORDER BY CASE severity
                    WHEN 'CRITICAL' THEN 1
                    WHEN 'HIGH' THEN 2
                    WHEN 'MEDIUM' THEN 3
                    WHEN 'LOW' THEN 4
                END
            """)
            results = cur.fetchall()
            assert len(results) > 0, "No severity data found"

            # Print severity distribution
            print("\n📊 Snyk Severity Distribution:")
            for row in results:
                print(f"  {row['severity']}: {row['count']}")
        conn.close()

    def test_snyk_top_vulnerable_packages(self, db_config):
        """Test top vulnerable packages query"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT package_name,
                       COUNT(*) AS vulnerability_count,
                       COUNT(*) FILTER (WHERE severity = 'CRITICAL') AS critical_count,
                       COUNT(*) FILTER (WHERE severity = 'HIGH') AS high_count,
                       MAX(ROUND(cvss_score::numeric, 2)) AS max_cvss_score
                FROM public.code_vulnerabilities
                WHERE source = 'SNYK' AND status = 'OPEN'
                GROUP BY package_name
                ORDER BY vulnerability_count DESC
                LIMIT 5
            """)
            results = cur.fetchall()
            assert len(results) > 0, "No package data found"

            # Print top packages
            print("\n📦 Top 5 Vulnerable Packages:")
            for row in results:
                print(f"  {row['package_name']}: {row['vulnerability_count']} vulns "
                      f"(C:{row['critical_count']}, H:{row['high_count']}, max CVSS:{row['max_cvss_score']})")
        conn.close()

    def test_snyk_cve_query(self, db_config):
        """Test CVE extraction query with unnest"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT unnest(cve_ids) AS cve_id,
                       COUNT(*) AS vulnerability_count,
                       MAX(severity) AS max_severity,
                       MAX(ROUND(cvss_score::numeric, 2)) AS max_cvss_score
                FROM public.code_vulnerabilities
                WHERE source = 'SNYK' AND status = 'OPEN'
                  AND cve_ids IS NOT NULL
                  AND array_length(cve_ids, 1) > 0
                GROUP BY cve_id
                ORDER BY max_cvss_score DESC
                LIMIT 5
            """)
            results = cur.fetchall()

            # Print top CVEs
            print("\n🔒 Top 5 CVEs by CVSS Score:")
            for row in results:
                print(f"  {row['cve_id']}: CVSS {row['max_cvss_score']} ({row['max_severity']})")
        conn.close()

    def test_snyk_fixable_vulnerabilities(self, db_config):
        """Test fixable vulnerabilities query"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT app_identifier, COUNT(*) AS vulnerability_count
                FROM public.code_vulnerabilities
                WHERE source = 'SNYK' AND status = 'OPEN'
                  AND is_fixable = true
                  AND severity IN ('CRITICAL', 'HIGH', 'MEDIUM')
                GROUP BY app_identifier
                ORDER BY vulnerability_count DESC NULLS LAST
                LIMIT 5
            """)
            results = cur.fetchall()

            # Print fixable by project
            print("\n🔧 Top 5 Projects with Fixable Vulnerabilities:")
            for row in results:
                # Shorten app_identifier for display
                app_id = row['app_identifier']
                if len(app_id) > 50:
                    app_id = app_id[:25] + "..." + app_id[-20:]
                print(f"  {app_id}: {row['vulnerability_count']} fixable")
        conn.close()


# ============================================================================
# Datadog Integration Tests
# ============================================================================

class TestDatadogIntegration:
    """Integration tests for Datadog SQL Agent"""

    def test_datadog_table_exists(self, db_config):
        """Test that application_performance_metrics table exists"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT COUNT(*) AS cnt
                FROM information_schema.tables
                WHERE table_schema = 'public'
                  AND table_name = 'application_performance_metrics'
            """)
            result = cur.fetchone()
            assert result['cnt'] == 1, "application_performance_metrics table not found"
        conn.close()

    def test_datadog_data_exists(self, db_config):
        """Test that Datadog data exists"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT COUNT(*) AS cnt
                FROM public.application_performance_metrics
                WHERE source = 'DATADOG'
            """)
            result = cur.fetchone()
            assert result['cnt'] > 0, "No Datadog data found"
            print(f"\n✅ Found {result['cnt']} Datadog performance metrics")
        conn.close()

    def test_datadog_rum_apm_distribution(self, db_config):
        """Test RUM vs APM metric type distribution"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT metric_type, COUNT(*) AS count
                FROM public.application_performance_metrics
                WHERE source = 'DATADOG'
                GROUP BY metric_type
                ORDER BY count DESC
            """)
            results = cur.fetchall()

            print("\n📊 Datadog Metric Type Distribution:")
            for row in results:
                print(f"  {row['metric_type']}: {row['count']}")
        conn.close()

    def test_datadog_latency_query(self, db_config):
        """Test latency metrics query - uses value_ms with percentile column"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            # Table uses value_ms with percentile column, not separate p50/p95/p99 columns
            cur.execute("""
                SELECT
                    apm.app_identifier,
                    apm.metric_type,
                    apm.percentile,
                    ROUND(AVG(apm.value_ms)::numeric, 2) AS avg_latency_ms
                FROM public.application_performance_metrics apm
                WHERE apm.source = 'DATADOG'
                  AND apm.value_ms IS NOT NULL
                  AND apm.metric_type = 'service_latency'
                GROUP BY apm.app_identifier, apm.metric_type, apm.percentile
                ORDER BY avg_latency_ms DESC NULLS LAST
                LIMIT 5
            """)
            results = cur.fetchall()

            print("\n⏱️ Top 5 Slowest Services (by latency):")
            for row in results:
                app_id = row['app_identifier']
                if len(app_id) > 40:
                    app_id = app_id[:20] + "..." + app_id[-15:]
                percentile = row['percentile'] or 'N/A'
                print(f"  {app_id} ({row['metric_type']}, {percentile}): {row['avg_latency_ms']}ms")
        conn.close()

    def test_datadog_application_mappings(self, db_config):
        """Test application_mappings table exists and has data"""
        import psycopg2
        from psycopg2.extras import RealDictCursor

        conn = psycopg2.connect(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            sslmode=db_config.get('sslmode', 'require'),
            cursor_factory=RealDictCursor,
            connect_timeout=10
        )
        with conn.cursor() as cur:
            cur.execute("""
                SELECT COUNT(*) AS cnt
                FROM public.application_mappings
            """)
            result = cur.fetchone()
            print(f"\n📋 Application mappings: {result['cnt']} entries")
        conn.close()


# ============================================================================
# SQL Validator Integration Tests
# ============================================================================

class TestValidatorIntegration:
    """Integration tests for SQL validators against real queries"""

    def test_snyk_validator_accepts_real_queries(self):
        """Test Snyk validator accepts realistic queries"""
        from api.base_sql_agent.validator import SnykSQLValidator
        validator = SnykSQLValidator()

        real_queries = [
            # Severity distribution
            """SELECT severity, COUNT(*) AS count
               FROM public.code_vulnerabilities
               WHERE source = 'SNYK' AND status = 'OPEN'
               GROUP BY severity LIMIT 100""",

            # Top packages
            """SELECT package_name, COUNT(*) AS vulnerability_count
               FROM public.code_vulnerabilities
               WHERE source = 'SNYK' AND status = 'OPEN'
               GROUP BY package_name
               ORDER BY vulnerability_count DESC LIMIT 10""",

            # CVE unnest
            """SELECT unnest(cve_ids) AS cve_id, COUNT(*) AS cnt
               FROM public.code_vulnerabilities
               WHERE source = 'SNYK' AND cve_ids IS NOT NULL
               GROUP BY cve_id LIMIT 50""",

            # ANY operator
            """SELECT * FROM public.code_vulnerabilities
               WHERE source = 'SNYK' AND 'CVE-2021-44228' = ANY(cve_ids)
               LIMIT 100""",
        ]

        for sql in real_queries:
            is_valid, error = validator.validate(sql)
            assert is_valid, f"Valid query rejected: {error}\nSQL: {truncate(sql)}"

    def test_datadog_validator_accepts_real_queries(self):
        """Test Datadog validator accepts realistic queries"""
        from api.base_sql_agent.validator import DatadogSQLValidator
        validator = DatadogSQLValidator()

        real_queries = [
            # Simple select
            """SELECT app_identifier, metric_type, p95_latency_ms
               FROM public.application_performance_metrics
               WHERE source = 'DATADOG' LIMIT 100""",

            # JOIN query
            """SELECT apm.app_identifier, am.application_name, apm.p95_latency_ms
               FROM public.application_performance_metrics apm
               LEFT JOIN public.application_mappings am
                 ON apm.app_identifier = am.identifier
               WHERE apm.source = 'DATADOG' LIMIT 100""",

            # UNION ALL (RUM + APM)
            """SELECT app_identifier, metric_type, p95_latency_ms
               FROM public.application_performance_metrics
               WHERE source = 'DATADOG' AND metric_type = 'RUM'
               UNION ALL
               SELECT app_identifier, metric_type, p95_latency_ms
               FROM public.application_performance_metrics
               WHERE source = 'DATADOG' AND metric_type = 'APM'
               LIMIT 100""",
        ]

        for sql in real_queries:
            is_valid, error = validator.validate(sql)
            assert is_valid, f"Valid query rejected: {error}\nSQL: {truncate(sql)}"


# ============================================================================
# Connection Pool Integration Tests
# ============================================================================

class TestPoolIntegration:
    """Integration tests for connection pool with real database"""

    def test_pool_multiple_queries(self, db_config):
        """Test pool handles multiple concurrent queries"""
        from api.db_pool import DatabasePool, DatabasePoolConfig

        # Reset any existing pool
        DatabasePool.reset_instance()

        config = DatabasePoolConfig(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            min_connections=2,
            max_connections=5
        )

        pool = DatabasePool.get_instance(config)

        # Execute multiple queries
        queries = [
            "SELECT COUNT(*) FROM public.code_vulnerabilities WHERE source = 'SNYK'",
            "SELECT COUNT(*) FROM public.application_performance_metrics WHERE source = 'DATADOG'",
            "SELECT 1 AS test",
        ]

        results = []
        for sql in queries:
            result, runtime = pool.execute_query(sql)
            results.append((result, runtime))
            print(f"\n⏱️ Query executed in {runtime:.2f}ms")

        assert len(results) == 3

        # Cleanup
        DatabasePool.reset_instance()

    def test_pool_connection_reuse(self, db_config):
        """Test that pool reuses connections efficiently"""
        from api.db_pool import DatabasePool, DatabasePoolConfig

        DatabasePool.reset_instance()

        config = DatabasePoolConfig(
            host=db_config['host'],
            port=db_config['port'],
            database=db_config['database'],
            user=db_config['user'],
            password=db_config['password'],
            min_connections=1,
            max_connections=3
        )

        pool = DatabasePool.get_instance(config)

        # Run same query multiple times - should reuse connections
        runtimes = []
        for i in range(5):
            _, runtime = pool.execute_query("SELECT 1")
            runtimes.append(runtime)

        # First query might be slower (connection init), subsequent should be faster
        print(f"\n⏱️ Query runtimes: {[f'{r:.2f}ms' for r in runtimes]}")

        # Average of last 3 should be reasonable
        avg_runtime = sum(runtimes[-3:]) / 3
        assert avg_runtime < 1000, f"Average runtime too slow: {avg_runtime}ms"

        DatabasePool.reset_instance()


# ============================================================================
# Run Tests
# ============================================================================

if __name__ == '__main__':
    pytest.main([__file__, '-v', '-s'])
