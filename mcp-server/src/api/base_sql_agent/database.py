#!/usr/bin/env python3
"""
Database Client - PostgreSQL Connection Wrapper
=================================================

Thin wrapper around DatabasePool for SQL agent use.
Supports both pooled connections (default) and standalone connections (legacy).

Usage:
    # Using shared pool (recommended)
    client = DatabaseClient.from_pool()
    results, runtime_ms = client.execute_query("SELECT * FROM table")

    # Standalone connection (legacy - creates new connection per query)
    client = DatabaseClient(
        host="",  # Set via DB_HOST env var
        port=5432,
        database="data-ingestion",
        user="svc_annot_dev",
        password="secret"
    )
"""

import os
import time
import logging
from typing import Dict, List, Tuple, Optional

import psycopg2
from psycopg2.extras import RealDictCursor
from helper_methods import truncate

logger = logging.getLogger(__name__)


class DatabaseClient:
    """
    PostgreSQL database client with optional connection pooling.

    Can operate in two modes:
        1. Pooled mode: Uses shared DatabasePool singleton (recommended)
        2. Standalone mode: Creates new connection per query (legacy)
    """

    def __init__(
        self,
        host: Optional[str] = None,
        port: Optional[int] = None,
        database: Optional[str] = None,
        user: Optional[str] = None,
        password: Optional[str] = None,
        use_pool: bool = True
    ):
        """
        Initialize database client.

        Args:
            host: Database host (for standalone mode)
            port: Database port (for standalone mode)
            database: Database name (for standalone mode)
            user: Database user (for standalone mode)
            password: Database password (for standalone mode)
            use_pool: Whether to use shared connection pool (default: True)
        """
        self.use_pool = use_pool
        self._pool = None

        if use_pool:
            # Lazy import to avoid circular dependencies
            try:
                from api.db_pool import DatabasePool
                self._pool = DatabasePool.get_instance()
                logger.debug("DatabaseClient using shared connection pool")
            except ValueError as e:
                # Pool not initialized - provide clear error instead of silent fallback
                raise ValueError(
                    "Database pool not initialized. Ensure app.py setup() runs "
                    "before creating SQL agents. Initialize pool with: "
                    "DatabasePool.get_instance(DatabasePoolConfig(...)). "
                    f"Original error: {e}"
                ) from e

        if not self.use_pool:
            # Standalone mode - store connection params
            self.host = host or os.getenv("DB_HOST", "")
            self.port = port or int(os.getenv("DB_PORT", "5432"))
            self.database = database or os.getenv("DB_NAME", "data-ingestion")
            self.user = user or os.getenv("DB_USER", "svc_annot_dev")
            self.password = password or os.getenv("DB_PASSWORD")

            if not self.password:
                raise ValueError(
                    "db_password is required. Set DB_PASSWORD environment variable or pass as parameter."
                )

    @classmethod
    def from_pool(cls) -> 'DatabaseClient':
        """
        Create client using shared connection pool.

        Returns:
            DatabaseClient instance using pooled connections

        Raises:
            ValueError: If pool not initialized
        """
        return cls(use_pool=True)

    @classmethod
    def standalone(
        cls,
        host: str,
        port: int,
        database: str,
        user: str,
        password: str
    ) -> 'DatabaseClient':
        """
        Create standalone client (new connection per query).

        Args:
            host: Database host
            port: Database port
            database: Database name
            user: Database user
            password: Database password

        Returns:
            DatabaseClient instance using standalone connections
        """
        return cls(
            host=host,
            port=port,
            database=database,
            user=user,
            password=password,
            use_pool=False
        )

    def get_connection(self):
        """
        Get database connection.

        For pooled mode: Returns context manager from pool
        For standalone mode: Creates new connection

        Returns:
            Database connection (context manager)
        """
        if self.use_pool and self._pool:
            return self._pool.get_connection()
        else:
            # Standalone - create new connection
            try:
                conn = psycopg2.connect(
                    host=self.host,
                    port=self.port,
                    database=self.database,
                    user=self.user,
                    password=self.password,
                    cursor_factory=RealDictCursor,
                    connect_timeout=10,
                    sslmode="prefer" if os.getenv("DB_SSL", "true").lower() == "false" else "require",
                )
                logger.debug("Database connection established (standalone)")
                return _StandaloneConnectionWrapper(conn)
            except Exception as e:
                logger.error(f"Database connection failed: {e}")
                raise

    def execute_query(
        self,
        sql: str,
        params: Optional[tuple] = None,
        timeout_seconds: int = 30
    ) -> Tuple[List[Dict], float]:
        """
        Execute SQL query with timeout.

        Args:
            sql: SQL query to execute
            params: Optional query parameters for parameterized queries
            timeout_seconds: Statement timeout in seconds (default: 30)

        Returns:
            Tuple of (results, sql_runtime_ms):
            - results: List of dicts (one per row)
            - sql_runtime_ms: Query execution time in milliseconds
        """
        if self.use_pool and self._pool:
            return self._pool.execute_query(sql, params=params, timeout_seconds=timeout_seconds)
        else:
            # Standalone execution
            with self.get_connection() as conn:
                with conn.cursor() as cur:
                    try:
                        # Set statement timeout (using parameterized query to prevent injection)
                        cur.execute("SET statement_timeout = %s;", (timeout_seconds * 1000,))

                        # Execute query with timing
                        logger.info(f"Executing SQL: {truncate(sql)}")
                        t0_sql = time.time()

                        # Support parameterized queries for security
                        if params:
                            cur.execute(sql, params)
                        else:
                            cur.execute(sql)

                        results = cur.fetchall()
                        sql_runtime_ms = (time.time() - t0_sql) * 1000

                        logger.info(
                            f"Query returned {len(results)} rows "
                            f"(SQL runtime: {sql_runtime_ms:.2f}ms)"
                        )

                        return [dict(row) for row in results], sql_runtime_ms

                    except Exception as e:
                        logger.error(f"Query execution failed: {e}")
                        raise

    async def execute_query_with_retry(
        self,
        sql: str,
        params: Optional[tuple] = None,
        timeout_seconds: int = 30,
        max_retries: int = 3
    ) -> Tuple[List[Dict], float]:
        """
        Execute SQL query with exponential backoff retry (BUG FIX #4).

        Retries on:
        - Connection pool exhaustion (OperationalError)
        - Transient connection failures (InterfaceError)
        - Database temporarily unavailable

        Does NOT retry on:
        - Syntax errors (fail fast)
        - Validation errors (fail fast)
        - Timeout errors (fail fast after timeout_seconds)

        Args:
            sql: SQL query to execute
            params: Optional query parameters
            timeout_seconds: Statement timeout (default: 30s)
            max_retries: Number of retry attempts (default: 3)

        Returns:
            Tuple of (results, sql_runtime_ms)

        Raises:
            Exception: After all retries exhausted or non-retryable error

        Retry Schedule:
            Attempt 1: Immediate
            Attempt 2: After 100ms
            Attempt 3: After 200ms
            Attempt 4: After 400ms (if max_retries=3)
        """
        import asyncio

        last_error = None

        for attempt in range(max_retries):
            try:
                # Call existing synchronous execute_query
                results, runtime_ms = self.execute_query(
                    sql,
                    params=params,
                    timeout_seconds=timeout_seconds
                )

                # Log success on retry
                if attempt > 0:
                    logger.info(f"✅ Query succeeded on retry attempt {attempt + 1}/{max_retries}")

                return results, runtime_ms

            except (psycopg2.OperationalError, psycopg2.InterfaceError) as e:
                # Retryable errors (connection pool exhaustion, connection lost)
                last_error = e

                if attempt == max_retries - 1:
                    # Max retries exceeded
                    logger.error(
                        f"❌ Database connection failed after {max_retries} retries. "
                        f"Last error: {str(e)[:200]}"
                    )
                    raise Exception(
                        f"Database connection failed after {max_retries} retries: {str(e)[:200]}"
                    ) from e

                # Exponential backoff: 100ms, 200ms, 400ms
                backoff_ms = 100 * (2 ** attempt)
                logger.warning(
                    f"⚠️ Database connection error (attempt {attempt + 1}/{max_retries}). "
                    f"Retrying in {backoff_ms}ms... Error: {str(e)[:100]}"
                )

                await asyncio.sleep(backoff_ms / 1000)

            except asyncio.TimeoutError:
                # Non-retryable: query timeout
                logger.error(f"❌ Query timeout after {timeout_seconds}s (no retry)")
                raise

            except Exception as e:
                # Non-retryable: syntax errors, validation errors, etc.
                logger.error(f"❌ Non-retryable database error: {str(e)[:200]}")
                raise

        # Should never reach here
        if last_error:
            raise last_error
        raise Exception("Unexpected: retry loop completed without success or error")

    def get_table_schema(
        self,
        table_name: str,
        schema_name: str = 'public'
    ) -> List[Dict[str, str]]:
        """
        Dynamically fetch table schema from PostgreSQL information_schema.

        Args:
            table_name: Name of table (e.g., 'code_vulnerabilities')
            schema_name: Schema name (default: 'public')

        Returns:
            List of dicts with keys: column_name, data_type, is_nullable

        Example output:
            [
                {'column_name': 'id', 'data_type': 'uuid', 'is_nullable': 'NO'},
                {'column_name': 'severity', 'data_type': 'character varying', 'is_nullable': 'YES'},
            ]
        """
        if self.use_pool and self._pool:
            return self._pool.get_table_schema(table_name, schema_name)
        else:
            schema_query = """
            SELECT
                column_name,
                data_type,
                is_nullable,
                character_maximum_length
            FROM information_schema.columns
            WHERE table_schema = %s
              AND table_name = %s
            ORDER BY ordinal_position;
            """

            with self.get_connection() as conn:
                with conn.cursor() as cur:
                    try:
                        cur.execute(schema_query, (schema_name, table_name))
                        results = cur.fetchall()

                        if not results:
                            logger.warning(
                                f"No schema found for table {schema_name}.{table_name}"
                            )
                            return []

                        schema_info = [dict(row) for row in results]
                        logger.debug(
                            f"Fetched schema for {schema_name}.{table_name}: "
                            f"{len(schema_info)} columns"
                        )
                        return schema_info

                    except Exception as e:
                        logger.error(
                            f"Failed to fetch schema for {schema_name}.{table_name}: {e}"
                        )
                        return []


class _StandaloneConnectionWrapper:
    """
    Context manager wrapper for standalone connections.

    Ensures connection is properly closed after use.
    """

    def __init__(self, conn):
        self._conn = conn

    def __enter__(self):
        return self._conn

    def __exit__(self, exc_type, exc_val, exc_tb):
        if self._conn:
            # Rollback uncommitted changes on error (separate try to ensure close happens)
            try:
                if exc_type is not None:
                    self._conn.rollback()
            except Exception:
                pass
            # Always close the connection
            try:
                self._conn.close()
            except Exception:
                pass
        return False

    def cursor(self):
        return self._conn.cursor()
