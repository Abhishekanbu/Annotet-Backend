#!/usr/bin/env python3
"""
Centralized PostgreSQL Connection Pool (Singleton)
===================================================

Thread-safe singleton connection pool using psycopg2.pool.ThreadedConnectionPool.
Eliminates 2-5s connection overhead per query by reusing pooled connections.

Usage:
    # Initialize pool at application startup (once)
    from api.db_pool import DatabasePool, DatabasePoolConfig

    config = DatabasePoolConfig(
        host=os.getenv("DB_HOST"),
        port=int(os.getenv("DB_PORT", "5432")),
        database=os.getenv("DB_NAME"),
        user=os.getenv("DB_USER"),
        password=os.getenv("DB_PASSWORD")
    )
    pool = DatabasePool.get_instance(config)

    # Use pool in any module
    pool = DatabasePool.get_instance()
    results, runtime_ms = pool.execute_query("SELECT * FROM table")

    # Or use context manager for raw connection
    with pool.get_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT 1")

Performance Impact:
    - Before: Each query creates NEW psycopg2 connection (2-5s overhead)
    - After: ~50ms connection acquisition from warm pool
"""

import os
import time
import logging
import threading
from typing import Dict, List, Tuple, Optional, Any
from contextlib import contextmanager

import psycopg2
from psycopg2 import pool
from psycopg2.extras import RealDictCursor

logger = logging.getLogger(__name__)


class DatabasePoolConfig:
    """Configuration for PostgreSQL connection pool"""

    def __init__(
        self,
        host: str,
        port: int,
        database: str,
        user: str,
        password: str,
        min_connections: int = 2,
        max_connections: int = 10,
        connection_timeout: int = 10,
        sslmode: str = "prefer"
    ):
        """
        Initialize pool configuration.

        Args:
            host: Database host
            port: Database port (default: 5432)
            database: Database name (e.g., "data-ingestion")
            user: Database user
            password: Database password
            min_connections: Minimum warm connections to maintain (default: 2)
            max_connections: Maximum concurrent connections (default: 10)
            connection_timeout: Connection timeout in seconds (default: 10)
        """
        self.host = host
        self.port = port
        self.database = database
        self.user = user
        self.password = password
        self.min_connections = min_connections
        self.max_connections = max_connections
        self.connection_timeout = connection_timeout
        self.sslmode = sslmode

    @classmethod
    def from_env(cls, prefix: str = "") -> 'DatabasePoolConfig':
        """
        Create config from environment variables.

        Args:
            prefix: Optional prefix for env vars (e.g., "SNYK_" for SNYK_DB_HOST)

        Returns:
            DatabasePoolConfig instance

        Raises:
            ValueError: If required DB_PASSWORD is not set
        """
        password = os.getenv(f"{prefix}DB_PASSWORD")
        if not password:
            raise ValueError(
                f"{prefix}DB_PASSWORD environment variable is required. "
                "Set it or pass password explicitly."
            )

        sslmode = "prefer" if os.getenv(f"{prefix}DB_SSL", "true").lower() == "false" else "require"

        return cls(
            host=os.getenv(f"{prefix}DB_HOST", ""),
            port=int(os.getenv(f"{prefix}DB_PORT", "5432")),
            database=os.getenv(f"{prefix}DB_NAME", "data-ingestion"),
            user=os.getenv(f"{prefix}DB_USER", "svc_annot_dev"),
            password=password,
            min_connections=int(os.getenv(f"{prefix}DB_POOL_MIN", "5")),  # Increased from 2 to 5
            max_connections=int(os.getenv(f"{prefix}DB_POOL_MAX", "25")),  # Increased from 10 to 25
            connection_timeout=int(os.getenv(f"{prefix}DB_CONNECT_TIMEOUT", "10")),
            sslmode=sslmode
        )


class PooledConnection:
    """
    Context manager that acquires connection from pool and returns it on exit.

    Usage:
        with pool.get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
    """

    def __init__(self, pool_instance: pool.ThreadedConnectionPool):
        self._pool = pool_instance
        self._conn = None

    def __enter__(self):
        self._conn = self._pool.getconn()
        return self._conn

    def __exit__(self, exc_type, exc_val, exc_tb):
        if self._conn:
            if exc_type is not None:
                # Rollback on exception
                try:
                    self._conn.rollback()
                except Exception:
                    pass
            self._pool.putconn(self._conn)
            self._conn = None
        # Don't suppress exceptions
        return False


class PoolMetrics:
    """
    Thread-safe metrics for connection pool monitoring.

    Tracks connection usage, wait times, errors, and query statistics.
    All methods are thread-safe using internal locking.

    Usage:
        metrics = PoolMetrics()
        metrics.record_checkout(wait_time_ms=5.2)
        metrics.record_return()
        print(metrics.to_dict())
    """

    def __init__(self):
        self._lock = threading.Lock()
        self.total_checkouts: int = 0
        self.total_returns: int = 0
        self.active_connections: int = 0
        self.validation_failures: int = 0
        self.stale_connections: int = 0
        self.pool_exhaustion_events: int = 0
        self.total_wait_time_ms: float = 0.0
        self.max_wait_time_ms: float = 0.0
        self.queries_executed: int = 0
        self.queries_retried: int = 0
        self.query_errors: int = 0

    def record_checkout(self, wait_time_ms: float = 0.0) -> None:
        """Record a connection checkout from the pool."""
        with self._lock:
            self.total_checkouts += 1
            self.active_connections += 1
            self.total_wait_time_ms += wait_time_ms
            self.max_wait_time_ms = max(self.max_wait_time_ms, wait_time_ms)

    def record_return(self) -> None:
        """Record a connection return to the pool."""
        with self._lock:
            self.total_returns += 1
            self.active_connections = max(0, self.active_connections - 1)

    def record_validation_failure(self) -> None:
        """Record a connection validation failure (SELECT 1 failed)."""
        with self._lock:
            self.validation_failures += 1

    def record_stale_connection(self) -> None:
        """Record detection of a stale/dead connection."""
        with self._lock:
            self.stale_connections += 1

    def record_pool_exhaustion(self) -> None:
        """Record a pool exhaustion event (no connections available)."""
        with self._lock:
            self.pool_exhaustion_events += 1

    def record_query(self, retried: bool = False, error: bool = False) -> None:
        """Record a query execution."""
        with self._lock:
            self.queries_executed += 1
            if retried:
                self.queries_retried += 1
            if error:
                self.query_errors += 1

    def to_dict(self) -> Dict[str, Any]:
        """Return metrics as a dictionary for JSON serialization."""
        with self._lock:
            avg_wait = (
                self.total_wait_time_ms / self.total_checkouts
                if self.total_checkouts > 0
                else 0.0
            )
            return {
                "total_checkouts": self.total_checkouts,
                "total_returns": self.total_returns,
                "active_connections": self.active_connections,
                "validation_failures": self.validation_failures,
                "stale_connections": self.stale_connections,
                "pool_exhaustion_events": self.pool_exhaustion_events,
                "avg_wait_time_ms": round(avg_wait, 2),
                "max_wait_time_ms": round(self.max_wait_time_ms, 2),
                "queries_executed": self.queries_executed,
                "queries_retried": self.queries_retried,
                "query_errors": self.query_errors,
            }

    def reset(self) -> None:
        """Reset all metrics to zero (for testing)."""
        with self._lock:
            self.total_checkouts = 0
            self.total_returns = 0
            self.active_connections = 0
            self.validation_failures = 0
            self.stale_connections = 0
            self.pool_exhaustion_events = 0
            self.total_wait_time_ms = 0.0
            self.max_wait_time_ms = 0.0
            self.queries_executed = 0
            self.queries_retried = 0
            self.query_errors = 0


class DatabasePool:
    """
    Thread-safe singleton connection pool for PostgreSQL.

    Uses standard double-checked locking pattern for thread safety.
    Pool is initialized once and reused across all modules.

    Example:
        # First call initializes the pool
        pool = DatabasePool.get_instance(config)

        # Subsequent calls return the same instance
        pool = DatabasePool.get_instance()
    """

    _instance: Optional['DatabasePool'] = None
    _lock = threading.Lock()
    # Note: _initialized flag removed - using _instance is not None for thread safety
    # The double-checked locking in get_instance() prevents race conditions

    # Health check TTL: skip SELECT 1 validation if connection was validated within this time
    # Set to 0 to disable caching (always validate)
    HEALTH_CHECK_TTL: int = 30  # seconds

    # FIX H3: Configurable pool exhaustion backoff settings
    # Base wait time for exponential backoff (in seconds)
    # Default: 0.05s (50ms) for faster retry. Total worst-case: 0.05 + 0.1 + 0.2 = 350ms
    POOL_EXHAUSTION_BACKOFF_BASE: float = float(os.getenv("DB_POOL_BACKOFF_BASE", "0.05"))

    # Maximum total wait time before giving up (in seconds)
    # If exceeded, raise ConnectionError immediately instead of blocking
    POOL_EXHAUSTION_MAX_WAIT: float = float(os.getenv("DB_POOL_EXHAUSTION_MAX_WAIT", "0.5"))

    @classmethod
    def get_instance(cls, config: Optional[DatabasePoolConfig] = None) -> 'DatabasePool':
        """
        Get singleton pool instance.

        Thread-safe with standard double-checked locking pattern.
        This is simpler and avoids race conditions with Event-based signaling.

        Args:
            config: Required for first initialization, ignored after

        Returns:
            DatabasePool singleton instance

        Raises:
            ValueError: If config is None on first call
        """
        # Fast path: already initialized (no lock needed)
        if cls._instance is not None:
            return cls._instance

        # Slow path: acquire lock and initialize
        with cls._lock:
            # Double-check after acquiring lock (another thread may have initialized)
            if cls._instance is not None:
                return cls._instance

            if config is None:
                raise ValueError(
                    "DatabasePoolConfig required for first initialization. "
                    "Call DatabasePool.get_instance(config) first."
                )

            cls._instance = cls(config)
            logger.debug("Database pool singleton initialized")

        return cls._instance

    @classmethod
    def reset_instance(cls) -> None:
        """
        Reset singleton instance (for testing purposes only).

        Closes all connections and allows re-initialization.
        """
        with cls._lock:
            if cls._instance is not None:
                cls._instance.close_all()
                cls._instance = None
                logger.info("Database pool singleton reset")

    def __init__(self, config: DatabasePoolConfig):
        """
        Initialize connection pool.

        Should not be called directly - use get_instance() instead.
        The double-checked locking in get_instance() prevents multiple instances.
        """
        # Note: No _initialized check here - get_instance() handles thread safety
        # Checking _instance is not None after acquiring lock in get_instance()
        # is sufficient to prevent multiple initialization

        self.config = config

        try:
            self._pool = pool.ThreadedConnectionPool(
                minconn=config.min_connections,
                maxconn=config.max_connections,
                host=config.host,
                port=config.port,
                database=config.database,
                user=config.user,
                password=config.password,
                cursor_factory=RealDictCursor,
                connect_timeout=config.connection_timeout,
                sslmode=config.sslmode
            )

            # Initialize metrics tracking
            self.metrics = PoolMetrics()

            # Health check cache: connection_id -> last_validated_timestamp
            self._health_cache: Dict[int, float] = {}
            self._health_cache_lock = threading.Lock()

            # Event signalled whenever a connection is returned to the pool.
            # Waiting threads use this to wake up immediately rather than
            # sleeping the full backoff duration.
            self._connection_available = threading.Event()
            self._connection_available.set()  # initially set — pool has connections

            logger.debug(
                f"Database connection pool initialized: "
                f"{config.host}:{config.port}/{config.database} "
                f"(min={config.min_connections}, max={config.max_connections})"
            )

        except Exception as e:
            logger.error(f"❌ Failed to initialize connection pool: {e}")
            raise

    def _is_connection_healthy(self, conn) -> bool:
        """
        Check if connection was recently validated (within TTL).

        Args:
            conn: psycopg2 connection object

        Returns:
            True if connection was validated within HEALTH_CHECK_TTL, False otherwise
        """
        if self.HEALTH_CHECK_TTL <= 0:
            return False  # Caching disabled

        conn_id = id(conn)
        with self._health_cache_lock:
            if conn_id in self._health_cache:
                elapsed = time.time() - self._health_cache[conn_id]
                if elapsed < self.HEALTH_CHECK_TTL:
                    return True
        return False

    def _update_health_cache(self, conn) -> None:
        """Update health check timestamp for connection."""
        with self._health_cache_lock:
            self._health_cache[id(conn)] = time.time()

    def _remove_from_health_cache(self, conn) -> None:
        """Remove stale connection from health cache."""
        with self._health_cache_lock:
            self._health_cache.pop(id(conn), None)

    def _cleanup_stale_health_cache(self) -> None:
        """
        Remove health cache entries older than 2x TTL.

        Prevents unbounded memory growth (~50KB per 10K checkouts).
        Called periodically during connection checkouts.
        """
        with self._health_cache_lock:
            now = time.time()
            stale_threshold = now - (self.HEALTH_CHECK_TTL * 2)
            stale_keys = [k for k, v in self._health_cache.items() if v < stale_threshold]
            for k in stale_keys:
                del self._health_cache[k]
            if stale_keys:
                logger.debug(f"Cleaned up {len(stale_keys)} stale health cache entries")

    def _get_validated_connection(self, max_retries: int = 3):
        """
        Get a validated connection from pool, retrying for stale connections and pool exhaustion.

        Implements exponential backoff for both stale connections and pool exhaustion.
        Uses TTL-based caching to skip validation for recently-validated connections.

        Args:
            max_retries: Maximum retry attempts (default: 3)

        Returns:
            Valid psycopg2 connection

        Raises:
            ConnectionError: If unable to get valid connection after retries
        """
        t0 = time.time()

        for attempt in range(max_retries):
            try:
                conn = self._pool.getconn()

                # Pool exhausted - wait and retry with exponential backoff
                # FIX H3: Use configurable backoff settings to prevent excessive blocking
                if conn is None:
                    self.metrics.record_pool_exhaustion()
                    if attempt < max_retries - 1:
                        wait_time = self.POOL_EXHAUSTION_BACKOFF_BASE * (2 ** attempt)

                        # Check if total wait would exceed max allowed
                        total_waited = sum(
                            self.POOL_EXHAUSTION_BACKOFF_BASE * (2 ** i)
                            for i in range(attempt + 1)
                        )
                        if total_waited > self.POOL_EXHAUSTION_MAX_WAIT:
                            raise ConnectionError(
                                f"Database pool exhausted - max wait time exceeded ({total_waited:.2f}s > {self.POOL_EXHAUSTION_MAX_WAIT}s). "
                                "Consider increasing DB_POOL_MAX or reducing concurrent queries."
                            )

                        logger.warning(
                            f"Pool exhausted (attempt {attempt + 1}/{max_retries}), "
                            f"waiting {wait_time:.3f}s (total waited: {total_waited:.3f}s)..."
                        )
                        # Wait for a connection to be returned rather than sleeping blindly.
                        # Event.wait() returns immediately if a connection was just released,
                        # or after wait_time seconds if nothing happened.
                        self._connection_available.clear()
                        self._connection_available.wait(timeout=wait_time)
                        continue
                    raise ConnectionError(
                        "Database pool exhausted after retries - all connections in use. "
                        "Consider increasing DB_POOL_MAX or reducing concurrent queries."
                    )

                # Check if connection was recently validated (TTL caching)
                if self._is_connection_healthy(conn):
                    wait_time_ms = (time.time() - t0) * 1000
                    self.metrics.record_checkout(wait_time_ms)
                    # Periodic cleanup every 100 checkouts to prevent memory leak
                    if self.metrics.total_checkouts % 100 == 0:
                        self._cleanup_stale_health_cache()
                    return conn  # Skip validation, use cached health status

                # Validate connection is alive (handles stale connections from idle pool)
                try:
                    with conn.cursor() as cur:
                        cur.execute("SELECT 1")
                    # Validation succeeded - update cache and return
                    self._update_health_cache(conn)
                    wait_time_ms = (time.time() - t0) * 1000
                    self.metrics.record_checkout(wait_time_ms)
                    # Periodic cleanup every 100 checkouts to prevent memory leak
                    if self.metrics.total_checkouts % 100 == 0:
                        self._cleanup_stale_health_cache()
                    return conn
                except (psycopg2.OperationalError, psycopg2.InterfaceError) as e:
                    # Connection is stale - remove from cache, close it, and retry
                    self._remove_from_health_cache(conn)
                    self.metrics.record_stale_connection()
                    self.metrics.record_validation_failure()
                    logger.warning(f"Stale connection (attempt {attempt + 1}/{max_retries}): {e}")
                    try:
                        self._pool.putconn(conn, close=True)
                    except Exception:
                        pass
                    if attempt >= max_retries - 1:
                        raise ConnectionError(
                            f"Failed to get valid database connection after {max_retries} attempts"
                        )

            except pool.PoolError as e:
                self.metrics.record_pool_exhaustion()
                logger.error(f"Pool error: {e}")
                raise ConnectionError(
                    f"Database pool error: {e}. "
                    "Pool may be exhausted or misconfigured."
                )

        raise ConnectionError("Unexpected state in _get_validated_connection")

    @contextmanager
    def get_connection(self):
        """
        Context manager for pooled connections.

        Automatically returns connection to pool on exit.
        Rolls back on exception.
        Validates connection before returning (handles stale connections).
        Retries with exponential backoff for pool exhaustion.

        Yields:
            psycopg2 connection with RealDictCursor

        Raises:
            ConnectionError: If pool is exhausted or connection validation fails

        Example:
            with pool.get_connection() as conn:
                with conn.cursor() as cur:
                    cur.execute("SELECT 1")
        """
        conn = None
        try:
            conn = self._get_validated_connection()
            yield conn
        except Exception:
            if conn:
                try:
                    conn.rollback()
                except Exception:
                    pass
            raise
        finally:
            if conn:
                try:
                    self._pool.putconn(conn)
                    self.metrics.record_return()
                    self._connection_available.set()  # wake any pool-exhaustion waiters
                except Exception as e:
                    logger.warning(f"Error returning connection to pool: {e}")

    # Transient errors that should trigger retry
    TRANSIENT_ERROR_CODES = {
        '08000',  # Connection exception
        '08003',  # Connection does not exist
        '08006',  # Connection failure
        '08001',  # SQL client unable to establish SQL connection
        '08004',  # SQL server rejected SQL connection
        '57P01',  # Admin shutdown
        '57P02',  # Crash shutdown
        '57P03',  # Cannot connect now
        '40001',  # Serialization failure
        '40P01',  # Deadlock detected
    }

    def execute_query(
        self,
        sql: str,
        params: Optional[tuple] = None,
        timeout_seconds: int = 30,
        max_retries: int = 3
    ) -> Tuple[List[Dict], float]:
        """
        Execute SQL query with timeout, retry logic, and return results.

        Implements exponential backoff retry for transient database errors
        (connection issues, deadlocks, server restarts).

        Args:
            sql: SQL query to execute
            params: Optional query parameters (for parameterized queries)
            timeout_seconds: Statement timeout in seconds (default: 30)
            max_retries: Maximum retry attempts for transient errors (default: 3)

        Returns:
            Tuple of (results, runtime_ms):
            - results: List of dicts (one per row)
            - runtime_ms: Query execution time in milliseconds

        Raises:
            psycopg2.Error: On non-transient database errors
            ConnectionError: If all retries exhausted
        """
        last_error = None
        total_runtime_ms = 0.0

        for attempt in range(max_retries):
            try:
                with self.get_connection() as conn:
                    with conn.cursor() as cur:
                        # Set statement timeout (using parameterized query to prevent injection)
                        cur.execute("SET statement_timeout = %s;", (timeout_seconds * 1000,))

                        # Execute query with timing
                        t0 = time.time()

                        if params:
                            cur.execute(sql, params)
                        else:
                            cur.execute(sql)

                        results = cur.fetchall()
                        runtime_ms = (time.time() - t0) * 1000
                        total_runtime_ms += runtime_ms

                        if attempt > 0:
                            logger.info(
                                f"Query succeeded on retry {attempt + 1}: "
                                f"{len(results)} rows in {runtime_ms:.2f}ms"
                            )
                            self.metrics.record_query(retried=True)
                        else:
                            logger.debug(
                                f"Query executed: {len(results)} rows in {runtime_ms:.2f}ms"
                            )
                            self.metrics.record_query()

                        return [dict(row) for row in results], total_runtime_ms

            except psycopg2.Error as e:
                last_error = e
                error_code = getattr(e, 'pgcode', None)

                # Check if this is a transient error that should be retried
                if error_code in self.TRANSIENT_ERROR_CODES or isinstance(e, psycopg2.OperationalError):
                    if attempt < max_retries - 1:
                        # Exponential backoff: 0.1s, 0.2s, 0.4s
                        wait_time = 0.1 * (2 ** attempt)
                        logger.warning(
                            f"Transient database error (attempt {attempt + 1}/{max_retries}): "
                            f"{e}. Retrying in {wait_time:.1f}s..."
                        )
                        time.sleep(wait_time)
                        continue
                    else:
                        logger.error(
                            f"❌ Query failed after {max_retries} attempts: {e}"
                        )
                        self.metrics.record_query(error=True)
                        raise
                else:
                    # Non-transient error - fail immediately
                    logger.error(f"❌ Query execution failed: {e}")
                    self.metrics.record_query(error=True)
                    raise

            except ConnectionError as e:
                last_error = e
                if attempt < max_retries - 1:
                    wait_time = 0.1 * (2 ** attempt)
                    logger.warning(
                        f"Connection error (attempt {attempt + 1}/{max_retries}): "
                        f"{e}. Retrying in {wait_time:.1f}s..."
                    )
                    time.sleep(wait_time)
                    continue
                else:
                    logger.error(f"❌ Query failed after {max_retries} attempts: {e}")
                    self.metrics.record_query(error=True)
                    raise

            except Exception as e:
                logger.error(f"❌ Unexpected query execution error: {e}")
                self.metrics.record_query(error=True)
                raise

        # Should not reach here, but just in case
        if last_error:
            raise last_error
        raise RuntimeError("Unexpected state in execute_query")

    async def execute_query_async(
        self,
        sql: str,
        params: Optional[tuple] = None,
        timeout_seconds: int = 30,
        max_retries: int = 3
    ) -> Tuple[List[Dict], float]:
        """
        Async wrapper for execute_query - runs in thread pool.

        This prevents blocking the asyncio event loop while database
        queries execute. Essential for maintaining SSE heartbeats and
        preventing 504 Gateway Timeouts.

        Args:
            sql: SQL query to execute
            params: Optional query parameters (for parameterized queries)
            timeout_seconds: Statement timeout in seconds (default: 30)
            max_retries: Maximum retry attempts for transient errors (default: 3)

        Returns:
            Tuple of (results, runtime_ms):
            - results: List of dicts (one per row)
            - runtime_ms: Query execution time in milliseconds

        Raises:
            psycopg2.Error: On non-transient database errors
            ConnectionError: If all retries exhausted
        """
        import asyncio

        loop = asyncio.get_event_loop()
        return await loop.run_in_executor(
            None,  # Default ThreadPoolExecutor
            lambda: self.execute_query(sql, params, timeout_seconds, max_retries)
        )

    def execute_query_single(
        self,
        sql: str,
        params: Optional[tuple] = None,
        timeout_seconds: int = 30
    ) -> Optional[Dict]:
        """
        Execute query and return single row (or None).

        Convenience method for queries expected to return 0 or 1 row.

        Args:
            sql: SQL query to execute
            params: Optional query parameters
            timeout_seconds: Statement timeout in seconds

        Returns:
            Single row as dict, or None if no results
        """
        results, _ = self.execute_query(sql, params, timeout_seconds)
        return results[0] if results else None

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

        try:
            results, _ = self.execute_query(schema_query, (schema_name, table_name))

            if not results:
                logger.warning(f"⚠️ No schema found for table {schema_name}.{table_name}")
                return []

            logger.debug(f"✅ Fetched schema for {schema_name}.{table_name}: {len(results)} columns")
            return results

        except Exception as e:
            logger.error(f"❌ Failed to fetch schema for {schema_name}.{table_name}: {e}")
            return []

    @property
    def pool_stats(self) -> Dict[str, Any]:
        """
        Get current pool statistics including runtime metrics.

        Returns:
            Dict with configuration, metrics, and health cache info:
            {
                "config": { "min_connections": 2, "max_connections": 10, ... },
                "metrics": { "total_checkouts": 150, "active_connections": 3, ... },
                "health_cache_size": 5,
                "health_check_ttl": 30
            }
        """
        return {
            "config": {
                "min_connections": self.config.min_connections,
                "max_connections": self.config.max_connections,
                "connection_timeout": self.config.connection_timeout,
            },
            "metrics": self.metrics.to_dict(),
            "health_cache_size": len(self._health_cache),
            "health_check_ttl": self.HEALTH_CHECK_TTL,
        }

    def close_all(self) -> None:
        """
        Close all connections in the pool.

        Call this on application shutdown.
        """
        try:
            self._pool.closeall()
            logger.info("✅ All database connections closed")
        except Exception as e:
            logger.error(f"❌ Error closing connections: {e}")


# Convenience function for simple usage
def get_pool() -> DatabasePool:
    """
    Get the singleton pool instance.

    Raises ValueError if pool not yet initialized.
    Use DatabasePool.get_instance(config) first.
    """
    return DatabasePool.get_instance()
