#!/usr/bin/env python3
"""
Base LLM SQL Generator - Multi-Provider LLM Integration
=========================================================

Abstract base class for LLM-powered SQL generation with:
    - Multi-provider support (OpenAI GPT-4.1, Google Gemini)
    - Retry logic with error refinement (max 3 retries)
    - SQL validation after each attempt
    - Provider-agnostic interface

Subclasses must implement:
    - _build_prompt(): Service-specific prompt construction

Usage:
    class SnykLLMSQLGenerator(BaseLLMSQLGenerator):
        def _build_prompt(self, user_question, examples, validation_errors, project_mapping):
            # Build Snyk-specific prompts
            return (system_prompt, user_prompt)
"""

import os
import re
import time
import logging
from abc import ABC, abstractmethod
from typing import Dict, List, Tuple, Optional, Generator

import openai
import requests
from google.oauth2 import service_account
from google.auth.transport.requests import Request as GoogleAuthRequest

from .exceptions import SQLGenerationError, LLMProviderError

logger = logging.getLogger(__name__)

# Default LLM configuration (can be overridden by config modules)
DEFAULT_LLM_PROVIDER = "gemini"
LLM_MODEL_DEFAULTS = {
    "openai": "gpt-4.1",
    "gemini": "gemini-2.5-flash"
}
LLM_TEMPERATURE = 0.1
LLM_MAX_TOKENS = 8000
# Reduced from 120s to 90s default; configurable via environment variable
# Longer timeouts block the event loop and cause SSE connection drops
LLM_TIMEOUT_SECONDS = int(os.getenv("LLM_TIMEOUT_SECONDS", "90"))
GEMINI_LOCATION = "us-central1"
MODELS_WITHOUT_TEMPERATURE = ["gpt-5"]


class BaseLLMSQLGenerator(ABC):
    """
    Abstract base class for LLM-powered SQL generation.

    Supports multiple LLM providers:
        - Gemini (Vertex AI) - DEFAULT provider for cost savings
        - OpenAI (GPT-4.1) - Alternative provider

    Features:
        - Max 3 retries with error refinement
        - Validates SQL after each attempt
        - Provider-agnostic interface
    """

    def __init__(
        self,
        sql_validator,
        example_selector,
        db_client,
        provider: str = DEFAULT_LLM_PROVIDER,
        model_name: Optional[str] = None,
        # OpenAI credentials
        openai_api_key: Optional[str] = None,
        # Gemini/Vertex AI credentials
        gemini_api_key: Optional[str] = None,
        gemini_client_email: Optional[str] = None,
        gemini_project_id: Optional[str] = None,
        gemini_location: str = GEMINI_LOCATION,
        disable_cache: bool = False,
        table_schema: Optional[List[Dict[str, str]]] = None,
        # LLM settings (from config)
        temperature: float = LLM_TEMPERATURE,
        max_tokens: int = LLM_MAX_TOKENS,
        timeout_seconds: int = LLM_TIMEOUT_SECONDS,
        models_without_temperature: Optional[List[str]] = None
    ):
        """
        Initialize LLM SQL generator.

        Args:
            sql_validator: SQLValidator instance for query validation
            example_selector: ExampleSelector instance for few-shot examples
            db_client: DatabaseClient instance for runtime validation
            provider: LLM provider ("openai" or "gemini")
            model_name: Model name (uses default for provider if None)
            openai_api_key: OpenAI API key
            gemini_api_key: Gemini/Vertex AI private key (PEM format)
            gemini_client_email: Gemini service account email
            gemini_project_id: Google Cloud project ID
            gemini_location: Vertex AI region (default: us-central1)
            disable_cache: Whether to disable query caching
            table_schema: Pre-fetched table schema for prompt building
            temperature: LLM temperature (default: 0.1)
            max_tokens: Max response tokens (default: 8000)
            timeout_seconds: API call timeout (default: 120)
            models_without_temperature: Models that don't support temperature
        """
        self.sql_validator = sql_validator
        self.example_selector = example_selector
        self.db_client = db_client
        self.disable_cache = disable_cache
        self.table_schema = table_schema or []

        # LLM settings
        self.temperature = temperature
        self.max_tokens = max_tokens
        self.timeout_seconds = timeout_seconds
        self.models_without_temperature = models_without_temperature or MODELS_WITHOUT_TEMPERATURE

        # Store provider and model configuration
        self.provider = provider.lower()

        # Initialize appropriate LLM provider
        if self.provider == "openai":
            self.model = model_name or LLM_MODEL_DEFAULTS["openai"]
            self._init_openai(openai_api_key)
        elif self.provider == "gemini":
            self.model = model_name or LLM_MODEL_DEFAULTS["gemini"]
            self._init_gemini(
                gemini_api_key,
                gemini_client_email,
                gemini_project_id,
                gemini_location
            )
        else:
            raise LLMProviderError(
                f"Unsupported provider: {self.provider}. Supported: openai, gemini",
                provider=self.provider
            )

        logger.debug(f"Initialized {self.provider.upper()} provider with model: {self.model}")

    def _init_openai(self, api_key: Optional[str]) -> None:
        """Initialize OpenAI client."""
        if not api_key:
            raise LLMProviderError(
                "OpenAI API key required (set OPENAI_API_KEY env var)",
                provider="openai"
            )
        self.client = openai.OpenAI(api_key=api_key)

    def _init_gemini(
        self,
        api_key: Optional[str],
        client_email: Optional[str],
        project_id: Optional[str],
        location: str
    ) -> None:
        """Initialize Gemini/Vertex AI credentials."""
        if not all([api_key, client_email, project_id]):
            raise LLMProviderError(
                "Gemini requires: GEMINI_API_KEY, GEMINI_CLIENT_EMAIL, GEMINI_PROJECT_ID",
                provider="gemini"
            )

        # Create service account credentials from PEM key
        credentials_info = {
            "type": "service_account",
            "project_id": project_id,
            "private_key": api_key,
            "client_email": client_email,
            "token_uri": "https://oauth2.googleapis.com/token"
        }

        self.gemini_credentials = service_account.Credentials.from_service_account_info(
            credentials_info,
            scopes=["https://www.googleapis.com/auth/cloud-platform"]
        )
        self.gemini_project_id = project_id
        self.gemini_location = location

        # Get initial access token
        self.gemini_credentials.refresh(GoogleAuthRequest())
        logger.debug(f"Gemini credentials initialized (project: {project_id}, location: {location})")

    # =========================================================================
    # Schema Formatting Methods
    # =========================================================================

    def _format_dynamic_schema(self, table_name: str = "table") -> str:
        """
        Dynamically format database schema from cached table_schema.

        Converts raw schema info into markdown table format for LLM prompts.

        Args:
            table_name: Name of the table for display (default: "table")

        Returns:
            Formatted schema section as markdown string
        """
        if not self.table_schema:
            return f"# DATABASE SCHEMA\n\n**⚠️ Schema not loaded - using fallback mode**\n\n"

        # Map PostgreSQL types to human-readable descriptions
        type_descriptions = {
            'character varying': 'VARCHAR',
            'text': 'TEXT',
            'timestamp without time zone': 'TIMESTAMP',
            'timestamp with time zone': 'TIMESTAMP',
            'boolean': 'BOOLEAN',
            'double precision': 'FLOAT',
            'integer': 'INTEGER',
            'bigint': 'BIGINT',
            'uuid': 'UUID',
            'ARRAY': 'TEXT[]',
            'numeric': 'NUMERIC',
            'real': 'FLOAT',
            'date': 'DATE',
            'json': 'JSON',
            'jsonb': 'JSONB'
        }

        # Build schema table
        schema_md = "# DATABASE SCHEMA\n\n"
        schema_md += f"## Table: {table_name}\n\n"
        schema_md += "| Column | Type | Notes |\n"
        schema_md += "|--------|------|-------|\n"

        for col in self.table_schema:
            col_name = col.get('column_name', '')
            data_type = col.get('data_type', '')

            # Format type
            if data_type.startswith('character varying'):
                friendly_type = 'VARCHAR'
            elif data_type in type_descriptions:
                friendly_type = type_descriptions[data_type]
            elif 'ARRAY' in data_type.upper() or '[]' in data_type:
                friendly_type = 'TEXT[]'
            else:
                friendly_type = data_type.upper()

            # Add notes column (can be extended by subclasses)
            notes = self._get_column_notes(col_name, data_type)

            schema_md += f"| {col_name} | {friendly_type} | {notes} |\n"

        schema_md += "\n"
        return schema_md

    def _get_column_notes(self, col_name: str, data_type: str) -> str:
        """
        Get notes for a specific column. Override in subclass for service-specific notes.

        Args:
            col_name: Column name
            data_type: PostgreSQL data type

        Returns:
            Notes string for the column
        """
        # Default: no notes
        return ""

    # =========================================================================
    # Abstract Methods (Must be implemented by subclasses)
    # =========================================================================

    @abstractmethod
    def _build_prompt(
        self,
        user_question: str,
        examples: List[Dict],
        validation_errors: Optional[List[Dict]] = None,
        project_mapping: Optional[Dict] = None
    ) -> Tuple[str, str]:
        """
        Build LLM prompts for SQL generation.

        Must be implemented by subclass with service-specific logic.

        Args:
            user_question: Natural language question from user
            examples: List of few-shot examples from ExampleSelector
            validation_errors: Previous validation errors for retry
            project_mapping: Optional project-specific context

        Returns:
            Tuple of (system_prompt, user_prompt)
        """
        pass

    # =========================================================================
    # LLM Call Methods
    # =========================================================================

    def _call_llm(self, prompts: Tuple[str, str]) -> str:
        """
        Call LLM with prompts and return generated SQL.

        Routes to appropriate provider based on self.provider.

        Args:
            prompts: Tuple of (system_prompt, user_prompt)

        Returns:
            Generated SQL string

        Raises:
            LLMProviderError: If LLM call fails
        """
        if self.provider == "openai":
            return self._call_openai(prompts)
        elif self.provider == "gemini":
            return self._call_gemini(prompts)
        else:
            raise LLMProviderError(f"Unknown provider: {self.provider}")

    def _call_openai(self, prompts: Tuple[str, str]) -> str:
        """Call OpenAI API."""
        system_prompt, user_prompt = prompts

        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt}
        ]

        # Check if model supports temperature
        use_temp = not any(
            self.model.startswith(prefix)
            for prefix in self.models_without_temperature
        )

        try:
            kwargs = {
                "model": self.model,
                "messages": messages,
                "max_tokens": self.max_tokens,
                "timeout": self.timeout_seconds
            }

            if use_temp:
                kwargs["temperature"] = self.temperature

            response = self.client.chat.completions.create(**kwargs)
            return response.choices[0].message.content.strip()

        except Exception as e:
            raise LLMProviderError(
                f"OpenAI API call failed: {e}",
                provider="openai",
                model=self.model,
                original_error=e
            )

    def _call_gemini(self, prompts: Tuple[str, str]) -> str:
        """Call Gemini via Vertex AI REST API."""
        system_prompt, user_prompt = prompts

        # FIX M7: Refresh token if expired with retry logic and error handling
        if not self.gemini_credentials.valid:
            max_refresh_retries = 3
            for refresh_attempt in range(max_refresh_retries):
                try:
                    self.gemini_credentials.refresh(GoogleAuthRequest())
                    break
                except Exception as refresh_err:
                    if refresh_attempt < max_refresh_retries - 1:
                        wait_time = 0.5 * (2 ** refresh_attempt)  # 0.5s, 1s, 2s
                        logger.warning(
                            f"Gemini credential refresh failed (attempt {refresh_attempt + 1}/{max_refresh_retries}): "
                            f"{refresh_err}. Retrying in {wait_time}s..."
                        )
                        time.sleep(wait_time)
                    else:
                        raise LLMProviderError(
                            f"Failed to refresh Gemini credentials after {max_refresh_retries} attempts: {refresh_err}",
                            provider="gemini",
                            original_error=refresh_err
                        )

        # Build Gemini request
        url = (
            f"https://{self.gemini_location}-aiplatform.googleapis.com/v1/"
            f"projects/{self.gemini_project_id}/locations/{self.gemini_location}/"
            f"publishers/google/models/{self.model}:generateContent"
        )

        headers = {
            "Authorization": f"Bearer {self.gemini_credentials.token}",
            "Content-Type": "application/json"
        }

        # Gemini format
        payload = {
            "contents": [
                {
                    "role": "user",
                    "parts": [{"text": user_prompt}]
                }
            ],
            "systemInstruction": {
                "parts": [{"text": system_prompt}]
            },
            "generationConfig": {
                "temperature": self.temperature,
                "maxOutputTokens": self.max_tokens,
                "topP": 0.95
            }
        }

        try:
            response = requests.post(
                url,
                headers=headers,
                json=payload,
                timeout=self.timeout_seconds
            )
            response.raise_for_status()

            result = response.json()

            # Extract text from Gemini response
            candidates = result.get("candidates", [])
            if candidates:
                content = candidates[0].get("content", {})
                parts = content.get("parts", [])
                if parts:
                    return (parts[0].get("text") or "").strip()

            raise LLMProviderError(
                "Empty response from Gemini",
                provider="gemini",
                model=self.model
            )

        except requests.exceptions.RequestException as e:
            raise LLMProviderError(
                f"Gemini API call failed: {e}",
                provider="gemini",
                model=self.model,
                original_error=e
            )

    async def _call_gemini_async(self, prompts: Tuple[str, str]) -> str:
        """
        Async version of _call_gemini using aiohttp.

        This prevents blocking the asyncio event loop during LLM calls.
        Essential for maintaining SSE heartbeats when LLM calls take 5-30s.

        Args:
            prompts: Tuple of (system_prompt, user_prompt)

        Returns:
            Generated text from Gemini

        Raises:
            LLMProviderError: If API call fails
        """
        import aiohttp

        system_prompt, user_prompt = prompts

        # FIX M7: Refresh token if expired with error handling (still sync but fast <100ms)
        if not self.gemini_credentials.valid:
            try:
                self.gemini_credentials.refresh(GoogleAuthRequest())
            except Exception as refresh_err:
                raise LLMProviderError(
                    f"Failed to refresh Gemini credentials for async call: {refresh_err}",
                    provider="gemini",
                    original_error=refresh_err
                )

        url = (
            f"https://{self.gemini_location}-aiplatform.googleapis.com/v1/"
            f"projects/{self.gemini_project_id}/locations/{self.gemini_location}/"
            f"publishers/google/models/{self.model}:generateContent"
        )

        headers = {
            "Authorization": f"Bearer {self.gemini_credentials.token}",
            "Content-Type": "application/json"
        }

        payload = {
            "contents": [
                {
                    "role": "user",
                    "parts": [{"text": user_prompt}]
                }
            ],
            "systemInstruction": {
                "parts": [{"text": system_prompt}]
            },
            "generationConfig": {
                "temperature": self.temperature,
                "maxOutputTokens": self.max_tokens,
                "topP": 0.95
            }
        }

        try:
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    url,
                    headers=headers,
                    json=payload,
                    timeout=aiohttp.ClientTimeout(total=self.timeout_seconds)
                ) as response:
                    response.raise_for_status()
                    result = await response.json()

                    candidates = result.get("candidates", [])
                    if candidates:
                        content = candidates[0].get("content", {})
                        parts = content.get("parts", [])
                        if parts:
                            return (parts[0].get("text") or "").strip()

                    raise LLMProviderError(
                        "Empty response from Gemini (async)",
                        provider="gemini",
                        model=self.model
                    )

        except aiohttp.ClientError as e:
            raise LLMProviderError(
                f"Gemini async API call failed: {e}",
                provider="gemini",
                model=self.model,
                original_error=e
            )

    # =========================================================================
    # SQL Generation Methods
    # =========================================================================

    def _clean_sql_response(self, sql: str) -> str:
        """
        Clean LLM response to extract pure SQL.

        Removes:
            - Markdown code fences
            - Leading/trailing whitespace
            - Multiple queries (keeps first)

        Args:
            sql: Raw LLM response

        Returns:
            Cleaned SQL string
        """
        # Remove markdown code fences
        sql = re.sub(r'^```sql\s*\n', '', sql, flags=re.MULTILINE)
        sql = re.sub(r'\n```\s*$', '', sql, flags=re.MULTILINE)
        sql = re.sub(r'^```\s*\n', '', sql, flags=re.MULTILINE)

        # Strip whitespace
        sql = sql.strip()

        return sql

    def generate_sql_with_retry(
        self,
        user_question: str,
        max_retries: int = 3,
        project_mapping: Optional[Dict] = None
    ) -> Tuple[str, str, float, Dict]:
        """
        Generate SQL with retry logic on validation failure.

        Algorithm:
            1. Select few-shot examples
            2. Build prompt with examples
            3. Call LLM to generate SQL
            4. Validate SQL
            5. If invalid, add error to prompt and retry (up to max_retries)
            6. If valid, return SQL

        Args:
            user_question: Natural language question from user
            max_retries: Maximum number of retry attempts (default: 3)
            project_mapping: Optional project-specific context

        Returns:
            Tuple of (sql, explanation, llm_runtime_ms, timing_breakdown):
            - sql: Generated SQL query
            - explanation: Empty string (reserved for future use)
            - llm_runtime_ms: Total LLM generation time in ms
            - timing_breakdown: Dict with detailed timing

        Raises:
            SQLGenerationError: If generation fails after max retries
        """
        t0_total = time.time()
        timing = {
            'cache_check_ms': 0.0,
            'example_selection_ms': 0.0,
            'prompt_building_ms': 0.0,
            'raw_llm_api_ms': 0.0,
            'validation_ms': 0.0
        }

        validation_errors = []

        # Select examples
        t_ex = time.time()
        examples = self.example_selector.select_top_examples(user_question, top_n=5)
        timing['example_selection_ms'] = (time.time() - t_ex) * 1000

        for attempt in range(1, max_retries + 1):
            try:
                # Build prompt
                t_prompt = time.time()
                prompts = self._build_prompt(
                    user_question,
                    examples,
                    validation_errors=validation_errors if validation_errors else None,
                    project_mapping=project_mapping
                )
                timing['prompt_building_ms'] += (time.time() - t_prompt) * 1000

                # Call LLM
                t_llm = time.time()
                sql = self._call_llm(prompts)
                timing['raw_llm_api_ms'] += (time.time() - t_llm) * 1000

                # Clean response
                sql = self._clean_sql_response(sql)

                # Check if LLM rejected the question
                if sql.startswith("ERROR:"):
                    error_msg = sql.replace("ERROR:", "").strip()
                    raise SQLGenerationError(
                        f"LLM rejected question: {error_msg}",
                        attempts=attempt
                    )

                # Validate SQL
                t_val = time.time()
                is_valid, error_msg = self.sql_validator.validate(sql)
                timing['validation_ms'] += (time.time() - t_val) * 1000

                if is_valid:
                    # Add LIMIT if missing
                    sql = self.sql_validator.add_limit_if_missing(sql)

                    total_ms = (time.time() - t0_total) * 1000
                    logger.info(
                        f"SQL generated successfully "
                        f"(attempt {attempt}, total: {total_ms:.2f}ms)"
                    )

                    return sql, "", total_ms, timing

                else:
                    # Add error to validation errors for retry
                    validation_errors.append({
                        'attempt': attempt,
                        'error': error_msg,
                        'sql': sql
                    })

                    logger.warning(
                        f"Validation failed (attempt {attempt}/{max_retries}): {error_msg}"
                    )

            except SQLGenerationError:
                raise

            except Exception as e:
                validation_errors.append({
                    'attempt': attempt,
                    'error': str(e)
                })
                logger.error(f"Generation error (attempt {attempt}/{max_retries}): {e}")

        # All retries exhausted
        total_ms = (time.time() - t0_total) * 1000
        last_error = validation_errors[-1]['error'] if validation_errors else "Unknown error"
        last_sql = validation_errors[-1].get('sql') if validation_errors else None

        raise SQLGenerationError(
            f"SQL generation failed after {max_retries} attempts: {last_error}",
            attempts=max_retries,
            last_sql=last_sql,
            validation_errors=validation_errors
        )

    def generate_sql_streaming(
        self,
        user_question: str,
        project_mapping: Optional[Dict] = None
    ) -> Generator[Dict, None, None]:
        """
        Generate SQL with streaming response (for real-time UI updates).

        Yields status updates as generation progresses.

        Args:
            user_question: Natural language question from user
            project_mapping: Optional project-specific context

        Yields:
            Dict with 'type' key:
            - {'type': 'status', 'data': 'Selecting examples...'}
            - {'type': 'progress', 'data': 'Building prompt...'}
            - {'type': 'sql_chunk', 'data': 'SELECT...'}
            - {'type': 'complete', 'data': 'full SQL', 'timing': {...}}
            - {'type': 'error', 'data': 'error message'}
        """
        t0 = time.time()
        timing = {}

        try:
            # Status: Selecting examples
            yield {'type': 'status', 'data': 'Selecting examples...'}

            t_ex = time.time()
            examples = self.example_selector.select_top_examples(user_question, top_n=5)
            timing['example_selection_ms'] = (time.time() - t_ex) * 1000

            # Status: Building prompt
            yield {'type': 'progress', 'data': 'Building prompt...'}

            t_prompt = time.time()
            prompts = self._build_prompt(
                user_question,
                examples,
                project_mapping=project_mapping
            )
            timing['prompt_building_ms'] = (time.time() - t_prompt) * 1000

            # Status: Calling LLM
            yield {'type': 'progress', 'data': f'Calling {self.provider.upper()}...'}

            t_llm = time.time()
            sql = self._call_llm(prompts)
            timing['raw_llm_api_ms'] = (time.time() - t_llm) * 1000

            # Clean response
            sql = self._clean_sql_response(sql)

            # Check for rejection
            if sql.startswith("ERROR:"):
                error_msg = sql.replace("ERROR:", "").strip()
                yield {
                    'type': 'error',
                    'data': error_msg,
                    'timing': timing,
                    'rejection': True
                }
                return

            # Validate
            yield {'type': 'progress', 'data': 'Validating SQL...'}

            t_val = time.time()
            is_valid, error_msg = self.sql_validator.validate(sql)
            timing['validation_ms'] = (time.time() - t_val) * 1000

            if is_valid:
                sql = self.sql_validator.add_limit_if_missing(sql)
                timing['total_llm_ms'] = (time.time() - t0) * 1000

                yield {
                    'type': 'complete',
                    'data': sql,
                    'timing': timing
                }
            else:
                raise SQLGenerationError(f"Validation failed: {error_msg}")

        except Exception as e:
            timing['total_llm_ms'] = (time.time() - t0) * 1000
            logger.error(f"Streaming SQL generation failed: {e}")

            yield {
                'type': 'error',
                'data': str(e),
                'timing': timing
            }
