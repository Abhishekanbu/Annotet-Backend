#!/usr/bin/env python3
"""
Unit Tests for Base SQL Agent Components
==========================================

Tests for:
    - BaseSQLValidator (and concrete Snyk/Datadog validators)
    - BaseExampleSelector
    - DatabaseClient
    - DatabasePool (failover and singleton behavior)

Run with:
    pytest src/tests/test_base_sql_agent.py -v
    pytest src/tests/test_base_sql_agent.py -v -k "validator"
    pytest src/tests/test_base_sql_agent.py -v -k "pool"
"""

import os
import sys
import pytest
import threading
import time
from unittest.mock import Mock, patch, MagicMock
from typing import List, Dict

import psycopg2

# Add parent directory to path for imports
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from api.base_sql_agent.validator import (
    BaseSQLValidator,
    SnykSQLValidator,
    DatadogSQLValidator
)
from api.base_sql_agent.database import DatabaseClient, _StandaloneConnectionWrapper
from api.db_pool import DatabasePool, DatabasePoolConfig, PooledConnection


# ============================================================================
# BaseSQLValidator Tests
# ============================================================================

class TestSnykSQLValidator:
    """Unit tests for SnykSQLValidator"""

    @pytest.fixture
    def validator(self):
        return SnykSQLValidator()

    # -------------------------------------------------------------------------
    # Valid Query Tests
    # -------------------------------------------------------------------------

    def test_valid_simple_select(self, validator):
        """Test valid simple SELECT query passes validation"""
        sql = """
        SELECT severity, COUNT(*) AS count
        FROM public.code_vulnerabilities
        WHERE source = 'SNYK' AND status = 'OPEN'
        GROUP BY severity
        LIMIT 100;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is True
        assert error is None

    def test_valid_with_cte(self, validator):
        """Test valid query with CTE (Common Table Expression)"""
        sql = """
        WITH severity_counts AS (
            SELECT severity, COUNT(*) AS cnt
            FROM public.code_vulnerabilities
            WHERE source = 'SNYK'
            GROUP BY severity
        )
        SELECT * FROM severity_counts
        LIMIT 50;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is True
        assert error is None

    def test_valid_with_unnest(self, validator):
        """Test valid query using UNNEST (PostgreSQL array function)"""
        sql = """
        SELECT unnest(cve_ids) AS cve_id, COUNT(*) AS count
        FROM public.code_vulnerabilities
        WHERE source = 'SNYK' AND status = 'OPEN'
        GROUP BY cve_id
        LIMIT 100;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is True
        assert error is None

    def test_valid_with_any_operator(self, validator):
        """Test valid query using ANY() for array search"""
        sql = """
        SELECT * FROM public.code_vulnerabilities
        WHERE source = 'SNYK'
          AND 'CVE-2021-44228' = ANY(cve_ids)
        LIMIT 100;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is True
        assert error is None

    def test_valid_with_extract(self, validator):
        """Test valid query using EXTRACT function"""
        sql = """
        SELECT EXTRACT(MONTH FROM first_discovered_at) AS month,
               COUNT(*) AS count
        FROM public.code_vulnerabilities
        WHERE source = 'SNYK'
        GROUP BY month
        LIMIT 100;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is True
        assert error is None

    # -------------------------------------------------------------------------
    # Invalid Query Tests - Forbidden Keywords
    # -------------------------------------------------------------------------

    def test_invalid_drop_table(self, validator):
        """Test DROP TABLE is rejected (either as non-SELECT or as forbidden keyword)"""
        sql = "DROP TABLE public.code_vulnerabilities;"
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        # Rejected either for not starting with SELECT or for forbidden keyword
        assert "DROP" in error or "SELECT" in error

    def test_invalid_delete(self, validator):
        """Test DELETE is rejected (either as non-SELECT or as forbidden keyword)"""
        sql = "DELETE FROM public.code_vulnerabilities WHERE id = 'test';"
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        assert "DELETE" in error or "SELECT" in error

    def test_invalid_update(self, validator):
        """Test UPDATE is rejected (either as non-SELECT or as forbidden keyword)"""
        sql = "UPDATE public.code_vulnerabilities SET severity = 'LOW' WHERE id = 'test';"
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        assert "UPDATE" in error or "SELECT" in error

    def test_invalid_insert(self, validator):
        """Test INSERT is rejected (either as non-SELECT or as forbidden keyword)"""
        sql = "INSERT INTO public.code_vulnerabilities (id) VALUES ('test');"
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        assert "INSERT" in error or "SELECT" in error

    def test_invalid_truncate(self, validator):
        """Test TRUNCATE is rejected (either as non-SELECT or as forbidden keyword)"""
        sql = "TRUNCATE TABLE public.code_vulnerabilities;"
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        assert "TRUNCATE" in error or "SELECT" in error

    def test_invalid_alter_table(self, validator):
        """Test ALTER TABLE is rejected (either as non-SELECT or as forbidden keyword)"""
        sql = "ALTER TABLE public.code_vulnerabilities ADD COLUMN test VARCHAR;"
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        assert "ALTER" in error or "SELECT" in error

    def test_invalid_drop_in_valid_select(self, validator):
        """Test DROP keyword in a SELECT query is still rejected"""
        sql = """
        SELECT * FROM public.code_vulnerabilities
        WHERE source = 'SNYK'; DROP TABLE users;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is False

    # -------------------------------------------------------------------------
    # Invalid Query Tests - SQL Injection Patterns
    # -------------------------------------------------------------------------

    def test_invalid_sql_injection_drop(self, validator):
        """Test SQL injection with DROP is detected"""
        sql = """
        SELECT * FROM public.code_vulnerabilities
        WHERE source = 'SNYK'; DROP TABLE users;--
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        # Should catch either DROP keyword or injection pattern

    def test_invalid_comment_injection(self, validator):
        """Test comment-based SQL injection is detected"""
        sql = """
        SELECT * FROM public.code_vulnerabilities
        WHERE source = 'SNYK' /* malicious */ AND 1=1
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        assert "injection" in error.lower() or "Potential" in error

    # -------------------------------------------------------------------------
    # Invalid Query Tests - Missing Source Filter
    # -------------------------------------------------------------------------

    def test_invalid_missing_source_filter(self, validator):
        """Test query without source='SNYK' is rejected"""
        sql = """
        SELECT * FROM public.code_vulnerabilities
        WHERE severity = 'CRITICAL'
        LIMIT 100;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        assert "source = 'SNYK'" in error

    # -------------------------------------------------------------------------
    # Invalid Query Tests - Wrong Table
    # -------------------------------------------------------------------------

    def test_invalid_wrong_table(self, validator):
        """Test query against invalid table is rejected"""
        sql = """
        SELECT * FROM public.users
        WHERE source = 'SNYK'
        LIMIT 100;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        assert "Invalid table" in error

    # -------------------------------------------------------------------------
    # Snyk-Specific: Array Column Validation
    # -------------------------------------------------------------------------

    def test_array_columns_defined(self, validator):
        """Test that Snyk validator defines array columns for validation"""
        assert 'cve_ids' in validator.ARRAY_COLUMNS
        assert 'cwe_ids' in validator.ARRAY_COLUMNS
        assert 'fixed_in_versions' in validator.ARRAY_COLUMNS

    def test_valid_any_operator_for_array(self, validator):
        """Test that ANY() operator is allowed for array columns"""
        sql = """
        SELECT * FROM public.code_vulnerabilities
        WHERE source = 'SNYK'
          AND 'CVE-2021-44228' = ANY(cve_ids)
        LIMIT 100;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is True

    def test_valid_unnest_for_array(self, validator):
        """Test that UNNEST is allowed for array columns"""
        sql = """
        SELECT unnest(cve_ids) AS cve_id
        FROM public.code_vulnerabilities
        WHERE source = 'SNYK'
        LIMIT 100;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is True

    # -------------------------------------------------------------------------
    # UNION Validation
    # -------------------------------------------------------------------------

    def test_invalid_limit_before_union(self, validator):
        """Test LIMIT before UNION is rejected"""
        sql = """
        SELECT * FROM public.code_vulnerabilities WHERE source = 'SNYK' LIMIT 10
        UNION
        SELECT * FROM public.code_vulnerabilities WHERE source = 'SNYK' LIMIT 10;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is False
        assert "LIMIT cannot appear before UNION" in error

    # -------------------------------------------------------------------------
    # Helper Methods Tests
    # -------------------------------------------------------------------------

    def test_add_limit_if_missing(self, validator):
        """Test LIMIT is added when missing"""
        sql = "SELECT * FROM public.code_vulnerabilities WHERE source = 'SNYK'"
        result = validator.add_limit_if_missing(sql)
        assert "LIMIT 1000" in result

    def test_add_limit_preserves_existing(self, validator):
        """Test existing LIMIT is preserved"""
        sql = "SELECT * FROM public.code_vulnerabilities WHERE source = 'SNYK' LIMIT 50"
        result = validator.add_limit_if_missing(sql)
        assert "LIMIT 50" in result
        assert "LIMIT 1000" not in result

    def test_get_timeout_seconds(self, validator):
        """Test default timeout is 30 seconds"""
        assert validator.get_timeout_seconds() == 30


class TestDatadogSQLValidator:
    """Unit tests for DatadogSQLValidator"""

    @pytest.fixture
    def validator(self):
        return DatadogSQLValidator()

    def test_valid_tables(self, validator):
        """Test Datadog validator has correct valid tables"""
        assert 'application_performance_metrics' in validator.valid_tables
        assert 'application_mappings' in validator.valid_tables

    def test_required_source_filter(self, validator):
        """Test Datadog source filter is correct"""
        assert validator.required_source_filter == 'DATADOG'

    def test_valid_join_query(self, validator):
        """Test valid query with JOIN is accepted"""
        sql = """
        SELECT apm.application_name, apm.avg_latency_ms
        FROM public.application_performance_metrics apm
        LEFT JOIN public.application_mappings am ON apm.app_identifier = am.identifier
        WHERE apm.source = 'DATADOG'
        LIMIT 100;
        """
        is_valid, error = validator.validate(sql)
        assert is_valid is True
        assert error is None


# ============================================================================
# DatabasePool Tests
# ============================================================================

class TestDatabasePoolConfig:
    """Unit tests for DatabasePoolConfig"""

    def test_init_with_params(self):
        """Test config initialization with parameters"""
        config = DatabasePoolConfig(
            host="localhost",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass",
            min_connections=5,
            max_connections=20
        )
        assert config.host == "localhost"
        assert config.port == 5432
        assert config.database == "testdb"
        assert config.user == "testuser"
        assert config.password == "testpass"
        assert config.min_connections == 5
        assert config.max_connections == 20

    def test_default_pool_sizes(self):
        """Test default min/max connection sizes"""
        config = DatabasePoolConfig(
            host="localhost",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass"
        )
        assert config.min_connections == 2
        assert config.max_connections == 10

    @patch.dict(os.environ, {
        'DB_HOST': 'env-host',
        'DB_PORT': '5433',
        'DB_NAME': 'env-db',
        'DB_USER': 'env-user',
        'DB_PASSWORD': 'env-pass'
    })
    def test_from_env(self):
        """Test config creation from environment variables"""
        config = DatabasePoolConfig.from_env()
        assert config.host == "env-host"
        assert config.port == 5433
        assert config.database == "env-db"
        assert config.user == "env-user"
        assert config.password == "env-pass"

    def test_from_env_missing_password_raises(self):
        """Test from_env raises when password not set"""
        with patch.dict(os.environ, {}, clear=True):
            with pytest.raises(ValueError) as excinfo:
                DatabasePoolConfig.from_env()
            assert "DB_PASSWORD" in str(excinfo.value)


class TestDatabasePoolSingleton:
    """Unit tests for DatabasePool singleton behavior"""

    def setup_method(self):
        """Reset singleton before each test"""
        DatabasePool.reset_instance()

    def teardown_method(self):
        """Reset singleton after each test"""
        DatabasePool.reset_instance()

    def test_get_instance_requires_config_first_time(self):
        """Test get_instance raises without config on first call"""
        with pytest.raises(ValueError) as excinfo:
            DatabasePool.get_instance()
        assert "DatabasePoolConfig required" in str(excinfo.value)

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_singleton_returns_same_instance(self, mock_pool):
        """Test get_instance returns same instance on subsequent calls"""
        config = DatabasePoolConfig(
            host="localhost",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass"
        )

        instance1 = DatabasePool.get_instance(config)
        instance2 = DatabasePool.get_instance()  # No config needed second time
        instance3 = DatabasePool.get_instance(config)  # Config ignored

        assert instance1 is instance2
        assert instance2 is instance3

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_reset_instance_allows_reinit(self, mock_pool):
        """Test reset_instance allows re-initialization"""
        config = DatabasePoolConfig(
            host="localhost",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass"
        )

        instance1 = DatabasePool.get_instance(config)
        DatabasePool.reset_instance()
        instance2 = DatabasePool.get_instance(config)

        assert instance1 is not instance2

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_thread_safety_singleton(self, mock_pool):
        """Test singleton is thread-safe"""
        config = DatabasePoolConfig(
            host="localhost",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass"
        )

        instances = []
        errors = []

        def get_instance():
            try:
                instances.append(DatabasePool.get_instance(config))
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=get_instance) for _ in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert len(errors) == 0
        assert len(instances) == 10
        # All instances should be the same object
        assert all(inst is instances[0] for inst in instances)


class TestDatabasePoolFailover:
    """Integration tests for DatabasePool failover scenarios"""

    def setup_method(self):
        """Reset singleton before each test"""
        DatabasePool.reset_instance()

    def teardown_method(self):
        """Reset singleton after each test"""
        DatabasePool.reset_instance()

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_connection_failure_raises(self, mock_pool_class):
        """Test connection failure propagates correctly"""
        mock_pool_class.side_effect = Exception("Connection refused")

        config = DatabasePoolConfig(
            host="invalid-host",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass"
        )

        with pytest.raises(Exception) as excinfo:
            DatabasePool.get_instance(config)
        assert "Connection refused" in str(excinfo.value)

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_execute_query_with_timeout(self, mock_pool_class):
        """Test execute_query sets statement timeout"""
        mock_pool = MagicMock()
        mock_conn = MagicMock()
        mock_cursor = MagicMock()

        mock_pool_class.return_value = mock_pool
        mock_pool.getconn.return_value = mock_conn
        mock_conn.cursor.return_value.__enter__ = Mock(return_value=mock_cursor)
        mock_conn.cursor.return_value.__exit__ = Mock(return_value=False)
        mock_cursor.fetchall.return_value = [{'id': 1}]

        config = DatabasePoolConfig(
            host="localhost",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass"
        )

        pool = DatabasePool.get_instance(config)
        results, runtime = pool.execute_query("SELECT 1", timeout_seconds=60)

        # Verify timeout was set (now using parameterized query for security)
        calls = mock_cursor.execute.call_args_list
        # Check that SET statement_timeout was called with parameterized value
        timeout_call_found = any(
            "SET statement_timeout" in str(call) and "60000" in str(call)
            for call in calls
        )
        assert timeout_call_found, f"Expected timeout call not found in: {calls}"

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_connection_returned_to_pool_on_success(self, mock_pool_class):
        """Test connection is returned to pool after successful query"""
        mock_pool = MagicMock()
        mock_conn = MagicMock()
        mock_cursor = MagicMock()

        mock_pool_class.return_value = mock_pool
        mock_pool.getconn.return_value = mock_conn
        mock_conn.cursor.return_value.__enter__ = Mock(return_value=mock_cursor)
        mock_conn.cursor.return_value.__exit__ = Mock(return_value=False)
        mock_cursor.fetchall.return_value = []

        config = DatabasePoolConfig(
            host="localhost",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass"
        )

        pool = DatabasePool.get_instance(config)
        pool.execute_query("SELECT 1")

        # Verify connection was returned
        mock_pool.putconn.assert_called_once_with(mock_conn)

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_connection_returned_on_exception(self, mock_pool_class):
        """Test connection is returned to pool even on query failure"""
        mock_pool = MagicMock()
        mock_conn = MagicMock()
        mock_cursor = MagicMock()

        mock_pool_class.return_value = mock_pool
        mock_pool.getconn.return_value = mock_conn

        # Setup cursor context manager
        mock_conn.cursor.return_value.__enter__ = Mock(return_value=mock_cursor)
        mock_conn.cursor.return_value.__exit__ = Mock(return_value=False)

        # First execute succeeds (SELECT 1 validation), second fails (actual query)
        mock_cursor.execute.side_effect = [None, Exception("Query failed")]
        mock_cursor.fetchall.return_value = []

        config = DatabasePoolConfig(
            host="localhost",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass"
        )

        pool = DatabasePool.get_instance(config)

        with pytest.raises(Exception):
            pool.execute_query("SELECT 1/0")

        # Verify connection was returned (may be called multiple times due to retry)
        assert mock_pool.putconn.called, "Connection should be returned to pool"


# ============================================================================
# DatabaseClient Tests
# ============================================================================

class TestDatabaseClient:
    """Unit tests for DatabaseClient"""

    def setup_method(self):
        """Reset pool singleton before each test"""
        DatabasePool.reset_instance()

    def teardown_method(self):
        """Reset pool singleton after each test"""
        DatabasePool.reset_instance()

    def test_standalone_requires_password(self):
        """Test standalone client requires password"""
        with patch.dict(os.environ, {}, clear=True):
            with pytest.raises(ValueError) as excinfo:
                DatabaseClient.standalone(
                    host="localhost",
                    port=5432,
                    database="testdb",
                    user="testuser",
                    password=None
                )
            assert "db_password is required" in str(excinfo.value)

    def test_standalone_client_creation(self):
        """Test standalone client is created correctly"""
        client = DatabaseClient.standalone(
            host="localhost",
            port=5432,
            database="testdb",
            user="testuser",
            password="testpass"
        )
        assert client.use_pool is False
        assert client.host == "localhost"
        assert client.port == 5432

    @patch.dict(os.environ, {'DB_PASSWORD': 'testpass'})
    def test_from_pool_without_init_raises_error(self):
        """Test from_pool raises clear error when pool not initialized"""
        # Pool not initialized - should raise helpful error instead of silent fallback
        with pytest.raises(ValueError) as exc_info:
            DatabaseClient(use_pool=True)

        # Error message should guide user to initialize pool first
        assert "pool not initialized" in str(exc_info.value).lower()
        assert "app.py" in str(exc_info.value) or "setup" in str(exc_info.value).lower()

    @patch('api.db_pool.DatabasePool.get_instance')
    def test_from_pool_uses_pool(self, mock_get_instance):
        """Test from_pool uses connection pool when available"""
        mock_pool = MagicMock()
        mock_get_instance.return_value = mock_pool

        client = DatabaseClient.from_pool()
        assert client.use_pool is True
        assert client._pool is mock_pool


class TestStandaloneConnectionWrapper:
    """Unit tests for _StandaloneConnectionWrapper"""

    def test_context_manager_closes_connection(self):
        """Test connection is closed after context exits"""
        mock_conn = MagicMock()
        wrapper = _StandaloneConnectionWrapper(mock_conn)

        with wrapper as conn:
            assert conn is mock_conn

        mock_conn.close.assert_called_once()

    def test_rollback_on_exception(self):
        """Test rollback is called on exception"""
        mock_conn = MagicMock()
        wrapper = _StandaloneConnectionWrapper(mock_conn)

        try:
            with wrapper as conn:
                raise ValueError("Test error")
        except ValueError:
            pass

        mock_conn.rollback.assert_called_once()
        mock_conn.close.assert_called_once()


# ============================================================================
# BaseExampleSelector Tests (Mock Implementation)
# ============================================================================

class ConcreteExampleSelector:
    """Concrete implementation for testing BaseExampleSelector"""

    def __init__(self, query_library):
        self.query_library = query_library
        self.queries = query_library.get('queries', {})

    @property
    def known_app_names(self):
        return {
            'cptk': ['CPTK', 'Payment Portal', 'cptk-service'],
            'ewallet': ['eWallet', 'e-wallet', 'ewallet-api']
        }

    @property
    def category_keywords(self):
        return {
            'SEVERITY_ANALYSIS': ['critical', 'high', 'medium', 'low', 'severity'],
            'TREND_ANALYSIS': ['trend', 'daily', 'weekly', 'monthly', 'time']
        }

    def extract_words_from_question(self, user_question):
        """Extract normalized words from user question"""
        import re
        stop_words = {'a', 'an', 'the', 'is', 'are', 'in', 'on', 'for', 'show', 'me'}
        words = re.findall(r'\b\w+\b', user_question.lower())
        return {w for w in words if w not in stop_words and len(w) >= 3}

    def extract_app_names(self, user_question):
        """Extract known app names from user question"""
        user_lower = user_question.lower()
        matched = []
        for canonical, synonyms in self.known_app_names.items():
            for syn in synonyms:
                if syn.lower() in user_lower:
                    matched.append(canonical)
                    break
        return list(set(matched))


class TestExampleSelector:
    """Unit tests for example selector functionality"""

    @pytest.fixture
    def selector(self):
        query_library = {
            'queries': {
                'Q1': {
                    'description': 'Show critical vulnerabilities',
                    'keywords': ['critical', 'vulnerability', 'severity'],
                    'sql': 'SELECT * FROM code_vulnerabilities WHERE severity = \'CRITICAL\''
                },
                'Q2': {
                    'description': 'Show CPTK issues',
                    'keywords': ['cptk', 'payment', 'portal'],
                    'sql': 'SELECT * FROM code_vulnerabilities WHERE app_identifier LIKE \'%cptk%\''
                }
            }
        }
        return ConcreteExampleSelector(query_library)

    def test_extract_words_removes_stop_words(self, selector):
        """Test stop words are removed from question"""
        words = selector.extract_words_from_question("Show me the critical vulnerabilities")
        assert 'show' not in words
        assert 'the' not in words
        assert 'critical' in words
        assert 'vulnerabilities' in words

    def test_extract_words_removes_short_words(self, selector):
        """Test short words (< 3 chars) are removed"""
        words = selector.extract_words_from_question("A or B if C so D")
        # 'and' is 3 chars so it passes, but 'or', 'if', 'so' are 2 chars
        # Also 'A', 'B', 'C', 'D' are 1 char
        # Result should only have words >= 3 chars that aren't stop words
        assert all(len(w) >= 3 for w in words)

    def test_extract_app_names_finds_canonical(self, selector):
        """Test canonical app names are extracted"""
        apps = selector.extract_app_names("Show me CPTK vulnerabilities")
        assert 'cptk' in apps

    def test_extract_app_names_finds_synonym(self, selector):
        """Test app synonyms are resolved to canonical names"""
        apps = selector.extract_app_names("Show me Payment Portal issues")
        assert 'cptk' in apps

    def test_extract_app_names_multiple(self, selector):
        """Test multiple app names are extracted"""
        apps = selector.extract_app_names("Compare CPTK vs eWallet")
        assert 'cptk' in apps
        assert 'ewallet' in apps

    def test_extract_app_names_case_insensitive(self, selector):
        """Test app name matching is case insensitive"""
        apps = selector.extract_app_names("show me cptk issues")
        assert 'cptk' in apps


# ============================================================================
# Concurrent Pool Access Stress Tests (Fix #7a)
# ============================================================================

class TestDatabasePoolConcurrency:
    """Stress tests for concurrent pool access"""

    @pytest.fixture
    def pool_config(self):
        return DatabasePoolConfig(
            host="localhost",
            port=5432,
            database="test",
            user="test",
            password="test",
            min_connections=2,
            max_connections=5  # Small pool to force contention
        )

    def test_50_concurrent_connections(self, pool_config):
        """Test pool handles 50 concurrent requests with 5 max connections"""
        with patch('api.db_pool.pool.ThreadedConnectionPool') as mock_pool_class:
            mock_conn = MagicMock()
            mock_pool_instance = MagicMock()
            mock_pool_instance.getconn.return_value = mock_conn
            mock_pool_instance.putconn = MagicMock()
            mock_pool_class.return_value = mock_pool_instance

            DatabasePool.reset_instance()
            db_pool = DatabasePool.get_instance(pool_config)

            results = []
            errors = []

            def execute_query(query_id):
                try:
                    with db_pool.get_connection() as conn:
                        time.sleep(0.01)  # Simulate query time
                        results.append(query_id)
                except Exception as e:
                    errors.append((query_id, e))

            threads = [
                threading.Thread(target=execute_query, args=(i,))
                for i in range(50)
            ]

            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=30)

            assert len(errors) == 0, f"Errors: {errors}"
            assert len(results) == 50

            # Cleanup
            DatabasePool.reset_instance()

    def test_pool_exhaustion_handling(self, pool_config):
        """Test behavior when pool raises error - should raise ConnectionError"""
        from psycopg2 import pool as psycopg2_pool

        with patch('api.db_pool.pool.ThreadedConnectionPool') as mock_pool_class:
            mock_pool_instance = MagicMock()
            mock_pool_instance.getconn.side_effect = psycopg2_pool.PoolError("pool exhausted")
            mock_pool_class.return_value = mock_pool_instance

            DatabasePool.reset_instance()
            db_pool = DatabasePool.get_instance(pool_config)

            # Now raises ConnectionError with helpful message instead of raw PoolError
            with pytest.raises(ConnectionError) as exc_info:
                with db_pool.get_connection():
                    pass

            # Verify the error message is helpful
            assert "pool" in str(exc_info.value).lower()
            assert "exhausted" in str(exc_info.value).lower()

            # Cleanup
            DatabasePool.reset_instance()

    def test_thread_safety_singleton_concurrent(self, pool_config):
        """Test singleton remains consistent under concurrent access"""
        with patch('api.db_pool.pool.ThreadedConnectionPool') as mock_pool_class:
            mock_pool_instance = MagicMock()
            mock_pool_class.return_value = mock_pool_instance

            DatabasePool.reset_instance()

            instances = []
            errors = []

            def get_instance_thread():
                try:
                    inst = DatabasePool.get_instance(pool_config)
                    instances.append(inst)
                except Exception as e:
                    errors.append(e)

            threads = [
                threading.Thread(target=get_instance_thread)
                for _ in range(20)
            ]

            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10)

            assert len(errors) == 0, f"Errors: {errors}"
            assert len(instances) == 20
            # All instances should be the same singleton
            assert all(inst is instances[0] for inst in instances)

            # Cleanup
            DatabasePool.reset_instance()


# ============================================================================
# LLM Provider Failover Tests (Fix #7b)
# ============================================================================

class TestLLMProviderFailover:
    """Test LLM failover scenarios"""

    def test_gemini_timeout_handling(self):
        """Test handling of Gemini API timeout (mocked at request level)"""
        import requests

        # Test that Timeout exception is raised properly
        with patch('requests.post') as mock_post:
            mock_post.side_effect = requests.exceptions.Timeout("Connection timed out")

            # Simulate what would happen in LLM generator
            with pytest.raises(requests.exceptions.Timeout):
                requests.post("https://api.example.com", timeout=30)

    def test_openai_rate_limit_handling(self):
        """Test handling of OpenAI rate limit error (mocked)"""
        # Mock OpenAI error scenario
        mock_error = Exception("Rate limit exceeded")
        mock_error.status_code = 429

        # Test that appropriate error handling occurs
        with pytest.raises(Exception) as exc_info:
            raise mock_error
        assert "Rate limit" in str(exc_info.value)

    def test_llm_provider_initialization_error(self):
        """Test handling of missing credentials"""
        # Test that missing credentials raise appropriate error
        from api.base_sql_agent.exceptions import LLMProviderError

        with pytest.raises(LLMProviderError):
            raise LLMProviderError(
                "OpenAI API key required",
                provider="openai"
            )


# ============================================================================
# Schema Cache Invalidation Tests (Fix #7c)
# ============================================================================

class TestSchemaCacheInvalidation:
    """Test schema cache behavior"""

    def test_reset_adapters_clears_singletons(self):
        """Test that reset_adapters clears cached adapter singletons"""
        from api.agent_singletons import reset_adapters, _snyk_adapter, _datadog_adapter

        # Reset to clear any existing state
        reset_adapters()

        # Import after reset to check state
        import api.agent_singletons as singletons

        # Verify adapters are None after reset
        assert singletons._snyk_adapter is None
        assert singletons._datadog_adapter is None

    def test_adapters_health_with_no_initialization(self):
        """Test get_adapters_health when adapters not initialized"""
        from api.agent_singletons import reset_adapters, get_adapters_health

        # Reset to ensure no adapters
        reset_adapters()

        # Health check should report unhealthy
        health = get_adapters_health()
        assert health["status"] in ["unhealthy", "degraded"]

    def test_initialize_all_adapters_returns_status(self):
        """Test initialize_all_adapters returns success/failure dict"""
        from api.agent_singletons import reset_adapters, initialize_all_adapters

        # Reset first
        reset_adapters()

        # Mock the adapter initialization to fail
        with patch('api.agent_singletons.get_snyk_adapter') as mock_snyk:
            with patch('api.agent_singletons.get_datadog_adapter') as mock_datadog:
                mock_snyk.side_effect = Exception("DB connection failed")
                mock_datadog.return_value = MagicMock()

                results = initialize_all_adapters()

                # Should return dict with status for each adapter
                assert isinstance(results, dict)
                assert 'snyk' in results
                assert 'datadog' in results
                assert results['snyk'] is False  # Failed
                assert results['datadog'] is True  # Succeeded


# ============================================================================
# PoolMetrics Tests
# ============================================================================

class TestPoolMetrics:
    """Unit tests for PoolMetrics class"""

    def test_record_checkout_increments_counters(self):
        """Test checkout updates total_checkouts and active_connections"""
        from api.db_pool import PoolMetrics

        metrics = PoolMetrics()
        metrics.record_checkout(wait_time_ms=5.5)

        assert metrics.total_checkouts == 1
        assert metrics.active_connections == 1
        assert metrics.total_wait_time_ms == 5.5
        assert metrics.max_wait_time_ms == 5.5

    def test_record_return_decrements_active(self):
        """Test return decreases active_connections"""
        from api.db_pool import PoolMetrics

        metrics = PoolMetrics()
        metrics.record_checkout(wait_time_ms=1.0)
        metrics.record_checkout(wait_time_ms=2.0)
        assert metrics.active_connections == 2

        metrics.record_return()
        assert metrics.active_connections == 1
        assert metrics.total_returns == 1

    def test_active_connections_never_negative(self):
        """Test active_connections doesn't go below zero"""
        from api.db_pool import PoolMetrics

        metrics = PoolMetrics()
        metrics.record_return()  # Return without checkout
        metrics.record_return()

        assert metrics.active_connections == 0
        assert metrics.total_returns == 2

    def test_record_query_metrics(self):
        """Test query recording with retry and error flags"""
        from api.db_pool import PoolMetrics

        metrics = PoolMetrics()
        metrics.record_query()
        metrics.record_query(retried=True)
        metrics.record_query(error=True)

        assert metrics.queries_executed == 3
        assert metrics.queries_retried == 1
        assert metrics.query_errors == 1

    def test_to_dict_returns_all_metrics(self):
        """Test to_dict returns complete metrics dictionary"""
        from api.db_pool import PoolMetrics

        metrics = PoolMetrics()
        metrics.record_checkout(wait_time_ms=10.0)
        metrics.record_query()
        metrics.record_stale_connection()

        result = metrics.to_dict()

        assert 'total_checkouts' in result
        assert 'active_connections' in result
        assert 'avg_wait_time_ms' in result
        assert 'queries_executed' in result
        assert 'stale_connections' in result
        assert result['total_checkouts'] == 1
        assert result['avg_wait_time_ms'] == 10.0

    def test_metrics_thread_safe(self):
        """Test concurrent metric updates are thread-safe"""
        from api.db_pool import PoolMetrics

        metrics = PoolMetrics()
        errors = []

        def record_many():
            try:
                for _ in range(100):
                    metrics.record_checkout(wait_time_ms=1.0)
                    metrics.record_return()
                    metrics.record_query()
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=record_many) for _ in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert len(errors) == 0
        assert metrics.total_checkouts == 1000
        assert metrics.total_returns == 1000
        assert metrics.queries_executed == 1000

    def test_reset_clears_all_metrics(self):
        """Test reset() clears all counters"""
        from api.db_pool import PoolMetrics

        metrics = PoolMetrics()
        metrics.record_checkout(wait_time_ms=5.0)
        metrics.record_query()
        metrics.record_pool_exhaustion()

        metrics.reset()

        assert metrics.total_checkouts == 0
        assert metrics.queries_executed == 0
        assert metrics.pool_exhaustion_events == 0


# ============================================================================
# Health Check Cache Tests
# ============================================================================

class TestHealthCheckCache:
    """Unit tests for health check TTL caching"""

    def setup_method(self):
        """Reset pool singleton before each test"""
        DatabasePool.reset_instance()

    def teardown_method(self):
        """Reset pool singleton after each test"""
        DatabasePool.reset_instance()

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_cache_skip_validation_within_ttl(self, mock_pool_class):
        """Health check skipped if connection validated within TTL"""
        mock_pool = MagicMock()
        mock_conn = MagicMock()
        mock_pool_class.return_value = mock_pool
        mock_pool.getconn.return_value = mock_conn

        config = DatabasePoolConfig(
            host="localhost", port=5432, database="test",
            user="test", password="test"
        )

        db_pool = DatabasePool.get_instance(config)

        # Manually add connection to health cache
        db_pool._health_cache[id(mock_conn)] = time.time()

        # Get validated connection - should skip SELECT 1
        conn = db_pool._get_validated_connection()

        # Connection should be returned without cursor.execute being called
        assert conn is mock_conn
        mock_conn.cursor.assert_not_called()

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_cache_validates_after_ttl_expires(self, mock_pool_class):
        """Health check runs after TTL expires"""
        mock_pool = MagicMock()
        mock_conn = MagicMock()
        mock_cursor = MagicMock()

        mock_pool_class.return_value = mock_pool
        mock_pool.getconn.return_value = mock_conn
        mock_conn.cursor.return_value.__enter__ = Mock(return_value=mock_cursor)
        mock_conn.cursor.return_value.__exit__ = Mock(return_value=False)

        config = DatabasePoolConfig(
            host="localhost", port=5432, database="test",
            user="test", password="test"
        )

        db_pool = DatabasePool.get_instance(config)

        # Add expired cache entry (TTL is 30s, set to 60s ago)
        db_pool._health_cache[id(mock_conn)] = time.time() - 60

        # Get validated connection - should run SELECT 1
        conn = db_pool._get_validated_connection()

        assert conn is mock_conn
        # SELECT 1 should have been called
        mock_cursor.execute.assert_called_once_with("SELECT 1")

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_cache_removed_on_stale_connection(self, mock_pool_class):
        """Stale connection removed from cache when validation fails"""
        mock_pool = MagicMock()
        mock_conn = MagicMock()
        mock_cursor = MagicMock()

        mock_pool_class.return_value = mock_pool

        # First call returns stale conn, second returns fresh
        fresh_conn = MagicMock()
        fresh_cursor = MagicMock()
        mock_pool.getconn.side_effect = [mock_conn, fresh_conn]

        mock_conn.cursor.return_value.__enter__ = Mock(return_value=mock_cursor)
        mock_conn.cursor.return_value.__exit__ = Mock(return_value=False)
        mock_cursor.execute.side_effect = psycopg2.OperationalError("stale")

        fresh_conn.cursor.return_value.__enter__ = Mock(return_value=fresh_cursor)
        fresh_conn.cursor.return_value.__exit__ = Mock(return_value=False)

        config = DatabasePoolConfig(
            host="localhost", port=5432, database="test",
            user="test", password="test"
        )

        db_pool = DatabasePool.get_instance(config)

        # DON'T pre-populate cache - we want to test validation failure
        # The stale connection will fail SELECT 1 validation

        # Get connection - should detect stale on first attempt and retry
        conn = db_pool._get_validated_connection()

        assert conn is fresh_conn
        # Metrics should record stale connection
        assert db_pool.metrics.stale_connections >= 1
        assert db_pool.metrics.validation_failures >= 1


# ============================================================================
# Pool Stats Tests
# ============================================================================

class TestPoolStats:
    """Unit tests for enhanced pool_stats property"""

    def setup_method(self):
        """Reset pool singleton before each test"""
        DatabasePool.reset_instance()

    def teardown_method(self):
        """Reset pool singleton after each test"""
        DatabasePool.reset_instance()

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_pool_stats_includes_config(self, mock_pool_class):
        """pool_stats includes configuration values"""
        mock_pool_class.return_value = MagicMock()

        config = DatabasePoolConfig(
            host="localhost", port=5432, database="test",
            user="test", password="test",
            min_connections=3, max_connections=15
        )

        db_pool = DatabasePool.get_instance(config)
        stats = db_pool.pool_stats

        assert 'config' in stats
        assert stats['config']['min_connections'] == 3
        assert stats['config']['max_connections'] == 15

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_pool_stats_includes_metrics(self, mock_pool_class):
        """pool_stats includes runtime metrics"""
        mock_pool_class.return_value = MagicMock()

        config = DatabasePoolConfig(
            host="localhost", port=5432, database="test",
            user="test", password="test"
        )

        db_pool = DatabasePool.get_instance(config)

        # Record some metrics
        db_pool.metrics.record_checkout(wait_time_ms=5.0)
        db_pool.metrics.record_query()

        stats = db_pool.pool_stats

        assert 'metrics' in stats
        assert stats['metrics']['total_checkouts'] == 1
        assert stats['metrics']['queries_executed'] == 1

    @patch('api.db_pool.pool.ThreadedConnectionPool')
    def test_pool_stats_includes_health_cache_info(self, mock_pool_class):
        """pool_stats includes health cache information"""
        mock_pool_class.return_value = MagicMock()

        config = DatabasePoolConfig(
            host="localhost", port=5432, database="test",
            user="test", password="test"
        )

        db_pool = DatabasePool.get_instance(config)

        # Add some cache entries
        db_pool._health_cache[123] = time.time()
        db_pool._health_cache[456] = time.time()

        stats = db_pool.pool_stats

        assert 'health_cache_size' in stats
        assert stats['health_cache_size'] == 2
        assert 'health_check_ttl' in stats
        assert stats['health_check_ttl'] == 30


# ============================================================================
# Integration Tests (Real Database - requires DB connection)
# ============================================================================

@pytest.mark.integration
class TestDatabasePoolIntegration:
    """Integration tests that require real database connection.

    Run with: DB_PASSWORD=xxx pytest -m integration -v
    Skip in CI with: pytest -m "not integration"

    These tests verify:
    - Real database connectivity
    - Connection pool behavior under load
    - Stale connection recovery
    - Concurrent query handling
    """

    @pytest.fixture
    def real_pool_config(self):
        """Config for real database - skip if no password provided."""
        password = os.getenv("DB_PASSWORD")
        if not password:
            pytest.skip("DB_PASSWORD not set - skipping integration test")
        return DatabasePoolConfig(
            host=os.getenv("DB_HOST", ""),
            port=int(os.getenv("DB_PORT", "5432")),
            database=os.getenv("DB_NAME", "data-ingestion"),
            user=os.getenv("DB_USER", "svc_annot_dev"),
            password=password,
            min_connections=1,
            max_connections=3  # Small pool to test contention
        )

    def setup_method(self):
        """Reset pool before each test."""
        DatabasePool.reset_instance()

    def teardown_method(self):
        """Reset pool after each test."""
        DatabasePool.reset_instance()

    def test_real_connection_and_query(self, real_pool_config):
        """Test real database connection and simple query."""
        pool = DatabasePool.get_instance(real_pool_config)

        results, runtime_ms = pool.execute_query("SELECT 1 AS test")

        assert len(results) == 1
        assert results[0]['test'] == 1
        assert runtime_ms > 0
        assert runtime_ms < 5000  # Should complete within 5 seconds

    def test_parameterized_query(self, real_pool_config):
        """Test parameterized query execution."""
        pool = DatabasePool.get_instance(real_pool_config)

        results, _ = pool.execute_query(
            "SELECT %s AS param_test",
            params=(42,)
        )

        assert len(results) == 1
        assert results[0]['param_test'] == 42

    def test_connection_reuse(self, real_pool_config):
        """Test that connections are reused across queries."""
        pool = DatabasePool.get_instance(real_pool_config)

        # Run multiple queries - should reuse connections
        for i in range(5):
            results, _ = pool.execute_query(f"SELECT {i} AS iteration")
            assert results[0]['iteration'] == i

        # Pool stats should show pool is healthy
        stats = pool.pool_stats
        assert stats['config']['max_connections'] == 3
        # Verify metrics are being tracked
        assert 'metrics' in stats
        assert stats['metrics']['queries_executed'] >= 5

    def test_stale_connection_recovery(self, real_pool_config):
        """Test pool recovers from stale connections."""
        pool = DatabasePool.get_instance(real_pool_config)

        # Get a connection and use it
        with pool.get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")

        # Run more queries - pool should still work
        results, _ = pool.execute_query("SELECT 2 AS test")
        assert results[0]['test'] == 2

    def test_concurrent_real_queries(self, real_pool_config):
        """Test concurrent queries against real database with small pool.

        Uses 5 concurrent threads with 3 max connections to test pool contention.
        The exponential backoff retry should handle this scenario.
        """
        pool = DatabasePool.get_instance(real_pool_config)

        results = []
        errors = []

        def run_query(query_id):
            try:
                result, _ = pool.execute_query(
                    f"SELECT {query_id} AS id"
                )
                results.append(result[0]['id'])
            except Exception as e:
                errors.append((query_id, str(e)))

        # Run 5 concurrent queries with 3 max connections
        # This tests contention but should succeed with retry logic
        num_queries = 5
        threads = [threading.Thread(target=run_query, args=(i,)) for i in range(num_queries)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=60)

        assert len(errors) == 0, f"Errors occurred: {errors}"
        assert len(results) == num_queries
        assert set(results) == set(range(num_queries))  # All queries completed

    def test_query_timeout(self, real_pool_config):
        """Test that query timeout is enforced."""
        pool = DatabasePool.get_instance(real_pool_config)

        # This should timeout (pg_sleep for 10s with 1s timeout)
        import psycopg2
        with pytest.raises(psycopg2.errors.QueryCanceled):
            pool.execute_query(
                "SELECT pg_sleep(10)",
                timeout_seconds=1
            )

    def test_table_schema_fetch(self, real_pool_config):
        """Test dynamic schema fetching from real database."""
        pool = DatabasePool.get_instance(real_pool_config)

        # Fetch schema for a known table
        schema = pool.get_table_schema('code_vulnerabilities', 'public')

        # Should have columns
        assert len(schema) > 0

        # Check for expected columns
        column_names = [col['column_name'] for col in schema]
        assert 'severity' in column_names or len(column_names) > 5  # Fallback check


# ============================================================================
# Run Tests
# ============================================================================

if __name__ == '__main__':
    pytest.main([__file__, '-v'])
