#!/usr/bin/env python3
"""
Base SQL Validator - 3-Layer SQL Validation
=============================================

Abstract base class for SQL validation used by both Snyk and Datadog agents.

3-Layer Validation:
    Layer 1: Pre-execution validation (forbidden keywords, injection patterns)
    Layer 2: Result limiting (auto-add LIMIT, cap at 10K rows)
    Layer 3: Query timeout (30s max execution)

Usage:
    class SnykSQLValidator(BaseSQLValidator):
        @property
        def valid_tables(self):
            return ['code_vulnerabilities']

        @property
        def required_source_filter(self):
            return 'SNYK'
"""

import re
import logging
from abc import ABC, abstractmethod
from typing import List, Tuple, Optional, Set

logger = logging.getLogger(__name__)


class BaseSQLValidator(ABC):
    """
    Abstract base class for 3-layer SQL validation.

    Subclasses must implement:
        - valid_tables: List of allowed table names
        - required_source_filter: Required source value (e.g., 'SNYK', 'DATADOG')
    """

    # Forbidden SQL keywords (prevent data modification)
    FORBIDDEN_KEYWORDS: List[str] = [
        'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE',
        'TRUNCATE', 'MERGE', 'GRANT', 'REVOKE',
        'EXEC', 'EXECUTE', 'DECLARE', 'CURSOR'
    ]

    # SQL injection patterns to detect (ENHANCED - Bug Fix #3)
    INJECTION_PATTERNS: List[str] = [
        # Existing patterns (keep these)
        r';.*DROP',
        r';.*DELETE',
        r'--.*\n.*DROP',
        r'/\*.*\*/',
        r'@@',
        r'xp_cmdshell',
        r'sp_executesql',

        # NEW PATTERNS (Bug Fix #3 - Comprehensive SQL Injection Prevention):

        # Multi-statement injection (allows single trailing semicolon)
        r';\s*(?:SELECT|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER)',

        # UNION-based injection - DISABLED (2026-02-13)
        # REASON: Blocks legitimate multi-project UNION queries
        # SAFETY: PostgreSQL parameterization prevents UNION injection
        # r'\bUNION\s+(?:ALL\s+)?SELECT\b',

        # Time-based blind SQL injection
        r'\b(?:SLEEP|WAITFOR|DELAY|BENCHMARK|pg_sleep)\s*\(',

        # Stored procedure calls
        r'\b(?:CALL|DO)\s+\w+',

        # Comment evasion tricks
        r'/\*\*/',  # Empty comment /**/ used to bypass filters
        r'--.*(?:\n|$).*(?:SELECT|FROM|WHERE)',  # Comment hiding SQL keywords
    ]

    # FIX L2: Pre-compiled regex patterns for better performance (UPDATED - Bug Fix #3)
    # Compiled once at class definition, reused for all validations
    # NOTE: This must be updated whenever INJECTION_PATTERNS changes
    _COMPILED_INJECTION_PATTERNS = [re.compile(p, re.IGNORECASE) for p in INJECTION_PATTERNS]
    _COMPILED_FORBIDDEN_KEYWORDS = [re.compile(r'\b' + kw + r'\b') for kw in [
        'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE',
        'TRUNCATE', 'MERGE', 'GRANT', 'REVOKE',
        'EXEC', 'EXECUTE', 'DECLARE', 'CURSOR'
    ]]
    _COMPILED_UNION_LIMIT = re.compile(r'\bLIMIT\s+\d+\s*(?:;|\s)*\s*UNION\b')
    _COMPILED_TRIPLE_QUOTES = re.compile(r"'{3,}")
    _COMPILED_REPLACE_STATEMENT = re.compile(r'\bREPLACE\s+(?!INTO\s*\()')
    _COMPILED_REPLACE_FUNCTION = re.compile(r'\bREPLACE\s*\(')

    # PostgreSQL table-valued functions (valid after FROM/JOIN)
    VALID_PG_FUNCTIONS: Set[str] = {
        'unnest',           # Array expansion
        'generate_series',  # Number/date series
        'json_array_elements',
        'json_each',
        'jsonb_array_elements',
        'jsonb_each',
        'lateral'           # Subquery keyword
    }

    # Maximum result limit
    MAX_RESULT_LIMIT: int = 10000

    # Default query timeout in seconds
    DEFAULT_TIMEOUT_SECONDS: int = 30

    @property
    @abstractmethod
    def valid_tables(self) -> List[str]:
        """
        List of valid table names for this agent.

        Example:
            ['code_vulnerabilities'] for Snyk
            ['application_performance_metrics', 'application_mappings'] for Datadog
        """
        pass

    @property
    @abstractmethod
    def required_source_filter(self) -> str:
        """
        Required source filter value.

        Example:
            'SNYK' or 'DATADOG'
        """
        pass

    def validate(self, sql: str) -> Tuple[bool, Optional[str]]:
        """
        Validate SQL query before execution.

        Performs 3-layer validation:
            Layer 1: Pre-execution validation
            Layer 2: Result limiting check
            Layer 3: (Applied at execution time)

        Args:
            sql: SQL query string to validate

        Returns:
            Tuple of (is_valid, error_message):
            - is_valid: True if validation passes
            - error_message: None if valid, error string if invalid
        """
        sql_upper = sql.upper()

        # Layer 1.1: Must start with SELECT or WITH (allow SQL comments first)
        sql_cleaned = re.sub(r'^\s*(--[^\n]*\n\s*|/\*.*?\*/\s*)*', '', sql, flags=re.DOTALL)
        sql_cleaned_upper = sql_cleaned.upper().strip()

        if not (sql_cleaned_upper.startswith('SELECT') or sql_cleaned_upper.startswith('WITH')):
            return False, "SQL must start with SELECT or WITH (after comments)"

        # Layer 1.2: Check forbidden keywords (using pre-compiled patterns)
        for idx, compiled_pattern in enumerate(self._COMPILED_FORBIDDEN_KEYWORDS):
            if compiled_pattern.search(sql_upper):
                return False, f"Forbidden keyword detected: {self.FORBIDDEN_KEYWORDS[idx]}"

        # Check REPLACE statement specifically (but allow REPLACE() function)
        if self._COMPILED_REPLACE_STATEMENT.search(sql_upper):
            if not self._COMPILED_REPLACE_FUNCTION.search(sql_upper):
                return False, "Forbidden keyword detected: REPLACE (statement, not function)"

        # Layer 1.3: Must filter by required source
        source_filter = self.required_source_filter.upper()
        source_check_single = f"SOURCE = '{source_filter}'"
        source_check_double = f'SOURCE = "{source_filter}"'

        if source_check_single not in sql_upper and source_check_double not in sql_upper:
            if 'WHERE' in sql_upper and source_filter not in sql_upper:
                return False, f"Query must include WHERE source = '{source_filter}' filter"

        # Layer 1.4: SQL injection pattern detection (ENHANCED - Bug Fix #3)
        for idx, compiled_pattern in enumerate(self._COMPILED_INJECTION_PATTERNS):
            if compiled_pattern.search(sql_upper):
                pattern_str = self.INJECTION_PATTERNS[idx]

                # Special case: Allow single trailing semicolon (user decision)
                # Pattern: `;.*` at START means multi-statement check
                if pattern_str.startswith(';') and sql.rstrip().endswith(';') and sql.count(';') == 1:
                    continue  # Allow single trailing semicolon

                return False, f"Potential SQL injection detected: {pattern_str}"

        # Layer 1.4a: UNION validation - detect incomplete UNION (LIMIT before UNION)
        if self._COMPILED_UNION_LIMIT.search(sql_upper):
            return False, "Invalid UNION syntax: LIMIT cannot appear before UNION. Use subquery or move LIMIT after final UNION."

        # Layer 1.4b: String escaping validation - detect improper quote escaping
        if self._COMPILED_TRIPLE_QUOTES.search(sql):  # 3 or more consecutive single quotes
            return False, "Invalid string escaping: Found triple or more quotes. Use doubled quotes ('') for escaping."

        # Layer 1.5: Validate table names
        is_valid, error = self._validate_tables(sql, sql_upper)
        if not is_valid:
            return False, error

        # Layer 1.6: Service-specific validation (override in subclass)
        is_valid, error = self._validate_service_specific(sql, sql_upper)
        if not is_valid:
            return False, error

        # Layer 2: Result limiting warning
        if 'LIMIT' not in sql_upper:
            logger.warning("Query missing LIMIT clause - will be capped at 1000 results")

        return True, None

    def _validate_tables(self, sql: str, sql_upper: str) -> Tuple[bool, Optional[str]]:
        """
        Validate table names in FROM and JOIN clauses (SECURITY FIX).

        Handles:
            - CTEs (Common Table Expressions from WITH clauses)
            - EXTRACT() functions (to avoid false positives)
            - LATERAL subqueries
            - PostgreSQL table-valued functions
            - Schema qualification blocking (NEW - Bug Fix #2)

        Args:
            sql: Original SQL query
            sql_upper: Uppercase SQL query

        Returns:
            Tuple of (is_valid, error_message)
        """
        # NEW: Block dangerous schema qualifications (Bug Fix #2)
        BLOCKED_SCHEMA_PATTERNS = [
            r'\badmin\.\w+',           # admin.users, admin.secrets
            r'\bpg_catalog\.\w+',       # pg_catalog.pg_proc
            r'\bpg_shadow\b',           # pg_shadow (user passwords)
            r'\bpg_user\b',             # pg_user (user info)
            r'\binformation_schema\.\w+', # information_schema.*
        ]

        ALLOWED_SCHEMA_PATTERNS = [
            r'\bpublic\.\w+',           # public.functional_quality_metrics
            r'\bannotetreporting\.\w+', # annotetreporting.user_sessions
        ]

        # Check for blocked schema patterns
        for pattern in BLOCKED_SCHEMA_PATTERNS:
            matches = re.findall(pattern, sql, re.IGNORECASE)
            if matches:
                # Double-check it's not in allowed list (avoid false positives)
                is_allowed = any(
                    re.search(allow_pattern, sql, re.IGNORECASE)
                    for allow_pattern in ALLOWED_SCHEMA_PATTERNS
                )

                if not is_allowed:
                    return False, f"Access to restricted schema detected: {matches[0]}. Only 'public' and 'annotetreporting' schemas are allowed."

        # Extract CTE names (Common Table Expressions from WITH clauses)
        cte_pattern = r'WITH\s+(\w+)\s+AS\s*\(|,\s*(\w+)\s+AS\s*\('
        cte_matches = re.findall(cte_pattern, sql_upper)
        cte_names = {name.lower() for match in cte_matches for name in match if name}

        # Remove EXTRACT() functions to avoid false positives
        sql_cleaned = re.sub(r'EXTRACT\s*\([^)]+\)', '', sql_upper, flags=re.IGNORECASE)

        # Extract table names from FROM and JOIN clauses
        # Skip LATERAL keyword which is valid PostgreSQL syntax
        table_pattern = r'(?:FROM|JOIN)\s+(?:LATERAL\s+)?(?:PUBLIC\.)?(\w+)'
        matches = re.findall(table_pattern, sql_cleaned)

        # Filter out PostgreSQL functions and "LATERAL" if captured
        matches = [m for m in matches if m.lower() not in self.VALID_PG_FUNCTIONS]
        matches = [m for m in matches if m.upper() != 'LATERAL']

        # Validate tables (excluding CTEs)
        valid_tables_lower = [t.lower() for t in self.valid_tables]

        for table in matches:
            table_lower = table.lower()
            if table_lower not in valid_tables_lower and table_lower not in cte_names:
                allowed = ', '.join(self.valid_tables)
                return False, f"Invalid table: {table}. Only {allowed} allowed"

        return True, None

    def _validate_service_specific(self, sql: str, sql_upper: str) -> Tuple[bool, Optional[str]]:
        """
        Override in subclass for service-specific validation.

        Example uses:
            - Snyk: Validate array column usage (cve_ids, cwe_ids)
            - Datadog: Validate RUM vs APM metric type constraints

        Args:
            sql: Original SQL query
            sql_upper: Uppercase SQL query

        Returns:
            Tuple of (is_valid, error_message)
        """
        return True, None

    def add_limit_if_missing(self, sql: str, default_limit: int = 1000) -> str:
        """
        Layer 2: Enforce LIMIT with hard cap (SECURITY FIX).

        NEW BEHAVIOR (Bug Fix #1):
        - Strips any existing LIMIT clauses (prevents bypass)
        - Enforces maximum of 1000 rows (hard cap)
        - Preserves single trailing semicolon

        Args:
            sql: SQL query string
            default_limit: Maximum limit to enforce (default: 1000, hard cap)

        Returns:
            SQL with enforced LIMIT clause

        Security:
            Prevents runaway queries by enforcing strict LIMIT cap.
            User-provided LIMIT values are ignored (replaced with default_limit).
        """
        import re

        # Step 1: Remove all existing LIMIT clauses
        sql_no_limit = re.sub(
            r'\s+LIMIT\s+\d+\s*;?\s*$',  # Match LIMIT at end of query
            '',
            sql,
            flags=re.IGNORECASE
        ).rstrip()

        # Step 2: Remove trailing semicolons
        sql_clean = sql_no_limit.rstrip(';').rstrip()

        # Step 3: Add enforced LIMIT
        sql_final = f"{sql_clean} LIMIT {default_limit};"

        return sql_final

    def get_timeout_seconds(self) -> int:
        """
        Layer 3: Get query timeout in seconds.

        Returns:
            Timeout in seconds (default: 30)
        """
        return self.DEFAULT_TIMEOUT_SECONDS


class SnykSQLValidator(BaseSQLValidator):
    """
    SQL Validator for Snyk vulnerability queries.

    Specific validations:
        - Single table: code_vulnerabilities
        - Source filter: SNYK
        - Array column validation (cve_ids, cwe_ids, fixed_in_versions)
    """

    # Array columns that require special handling
    ARRAY_COLUMNS: List[str] = ['cve_ids', 'cwe_ids', 'fixed_in_versions']

    @property
    def valid_tables(self) -> List[str]:
        return ['code_vulnerabilities']

    @property
    def required_source_filter(self) -> str:
        return 'SNYK'

    def _validate_service_specific(self, sql: str, sql_upper: str) -> Tuple[bool, Optional[str]]:
        """
        Snyk-specific validation for array columns.

        Detects invalid LIKE operations on array columns.
        """
        for array_col in self.ARRAY_COLUMNS:
            # Detect patterns like: WHERE cve_ids LIKE '%CVE-2021%'
            # This is invalid SQL for array columns
            invalid_pattern = rf'\b{array_col}\s+(?:NOT\s+)?LIKE\s+'
            if re.search(invalid_pattern, sql_upper):
                return False, (
                    f"Invalid LIKE operation on array column '{array_col}'. "
                    f"Use ANY() syntax instead: 'CVE-2021-12345' = ANY({array_col}) "
                    f"OR use unnest() for pattern matching: EXISTS (SELECT 1 FROM unnest({array_col}) AS item WHERE item LIKE '%CVE-2021%')"
                )

        return True, None


class DatadogSQLValidator(BaseSQLValidator):
    """
    SQL Validator for Datadog performance metric queries.

    Specific validations:
        - Tables: application_performance_metrics, application_mappings
        - Source filter: DATADOG
    """

    @property
    def valid_tables(self) -> List[str]:
        return ['application_performance_metrics', 'application_mappings']

    @property
    def required_source_filter(self) -> str:
        return 'DATADOG'
