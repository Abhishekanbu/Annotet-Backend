#!/usr/bin/env python3
"""
Base SQL Agent Module
======================

Shared components for SQL agents (Snyk, Datadog, etc.).

Components:
    - BaseSQLValidator: 3-layer SQL validation with service-specific overrides
    - BaseExampleSelector: TF-IDF based example selection
    - BaseLLMSQLGenerator: Multi-provider LLM SQL generation
    - DatabaseClient: PostgreSQL client with connection pooling support
    - Exceptions: SQLGenerationError, SQLValidationError, etc.

Usage:
    from api.base_sql_agent import (
        BaseSQLValidator,
        BaseExampleSelector,
        BaseLLMSQLGenerator,
        DatabaseClient,
        SQLGenerationError,
        SnykSQLValidator,
        DatadogSQLValidator,
    )

    # Create service-specific validator
    class MyServiceValidator(BaseSQLValidator):
        @property
        def valid_tables(self):
            return ['my_table']

        @property
        def required_source_filter(self):
            return 'MY_SERVICE'
"""

# Exceptions
from .exceptions import (
    SQLAgentError,
    SQLGenerationError,
    SQLValidationError,
    SQLExecutionError,
    LLMProviderError,
    ConfigurationError,
    InvalidIdentifierError,
)

# Validators
from .validator import (
    BaseSQLValidator,
    SnykSQLValidator,
    DatadogSQLValidator,
)

# Example Selector
from .example_selector import (
    BaseExampleSelector,
)

# Database Client
from .database import (
    DatabaseClient,
)

# LLM Generator
from .llm_generator import (
    BaseLLMSQLGenerator,
)

__all__ = [
    # Exceptions
    'SQLAgentError',
    'SQLGenerationError',
    'SQLValidationError',
    'SQLExecutionError',
    'LLMProviderError',
    'ConfigurationError',
    'InvalidIdentifierError',
    # Validators
    'BaseSQLValidator',
    'SnykSQLValidator',
    'DatadogSQLValidator',
    # Example Selector
    'BaseExampleSelector',
    # Database Client
    'DatabaseClient',
    # LLM Generator
    'BaseLLMSQLGenerator',
]

__version__ = '1.0.0'
