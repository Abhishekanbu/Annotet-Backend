#!/usr/bin/env python3
"""
SQL Agent Exception Classes
============================

Custom exceptions for SQL generation and validation errors.
Used by both Snyk and Datadog SQL agents.
"""


class SQLAgentError(Exception):
    """Base exception for all SQL agent errors"""
    pass


class SQLGenerationError(SQLAgentError):
    """
    Raised when SQL generation fails after max retries.

    Attributes:
        message: Error description
        attempts: Number of generation attempts made
        last_sql: Last SQL that was attempted (if any)
        validation_errors: List of validation errors encountered
    """

    def __init__(
        self,
        message: str,
        attempts: int = 0,
        last_sql: str = None,
        validation_errors: list = None
    ):
        self.message = message
        self.attempts = attempts
        self.last_sql = last_sql
        self.validation_errors = validation_errors or []
        super().__init__(self.message)

    def __str__(self):
        base_msg = self.message
        if self.attempts > 0:
            base_msg += f" (after {self.attempts} attempts)"
        return base_msg


class SQLValidationError(SQLAgentError):
    """
    Raised when SQL validation fails.

    Attributes:
        message: Error description
        sql: The SQL query that failed validation
        layer: Which validation layer failed (1-3)
    """

    def __init__(self, message: str, sql: str = None, layer: int = None):
        self.message = message
        self.sql = sql
        self.layer = layer
        super().__init__(self.message)


class SQLExecutionError(SQLAgentError):
    """
    Raised when SQL execution fails.

    Attributes:
        message: Error description
        sql: The SQL query that failed
        original_error: The underlying database error
    """

    def __init__(self, message: str, sql: str = None, original_error: Exception = None):
        self.message = message
        self.sql = sql
        self.original_error = original_error
        super().__init__(self.message)


class LLMProviderError(SQLAgentError):
    """
    Raised when LLM provider (OpenAI/Gemini) fails.

    Attributes:
        message: Error description
        provider: The provider that failed ("openai" or "gemini")
        model: The model being used
        original_error: The underlying API error
    """

    def __init__(
        self,
        message: str,
        provider: str = None,
        model: str = None,
        original_error: Exception = None
    ):
        self.message = message
        self.provider = provider
        self.model = model
        self.original_error = original_error
        super().__init__(self.message)


class ConfigurationError(SQLAgentError):
    """
    Raised when agent configuration is invalid.

    Attributes:
        message: Error description
        config_key: The configuration key that's invalid
    """

    def __init__(self, message: str, config_key: str = None):
        self.message = message
        self.config_key = config_key
        super().__init__(self.message)


class InvalidIdentifierError(SQLValidationError):
    """
    Raised when a project identifier fails sanitization.

    Used for defense-in-depth validation of project identifiers
    before they are embedded in SQL prompts.

    Attributes:
        message: Error description
        identifier: The invalid identifier value (truncated for safety)
    """

    def __init__(self, message: str, identifier: str = None):
        self.identifier = identifier[:50] if identifier else None
        super().__init__(message)
