#!/usr/bin/env python3
"""
Base Example Selector - TF-IDF Based Semantic Matching
=======================================================

Selects most relevant SQL examples from query library using:
    - Raw description matching (70% weight)
    - TF-IDF keyword similarity (30% weight)

Usage:
    selector = BaseExampleSelector(query_library, known_app_names, category_keywords)
    examples = selector.select_top_examples("Show me CPTK vulnerabilities", top_n=5)
"""

import re
import logging
from collections import deque
from typing import Dict, List, Optional, Set
from abc import ABC, abstractmethod

logger = logging.getLogger(__name__)

# Optional sklearn import
try:
    from sklearn.feature_extraction.text import TfidfVectorizer
    from sklearn.metrics.pairwise import cosine_similarity
    import numpy as np
    SKLEARN_AVAILABLE = True
except ImportError:
    SKLEARN_AVAILABLE = False
    logger.warning("scikit-learn not available. Install with: pip install scikit-learn")


class BaseExampleSelector(ABC):
    """
    Base class for TF-IDF based example selection.

    Strategy:
        - Descriptions: Raw word overlap (70% weight) - preserves ALL user words
        - Keywords: TF-IDF semantic similarity (30% weight) - semantic understanding
        - Smart pre-filtering to reduce search space

    Subclasses must implement:
        - known_app_names: Dict mapping canonical names to synonyms
        - category_keywords: Dict mapping categories to keyword lists
    """

    # Weights for scoring
    DESCRIPTION_WEIGHT: float = 0.7
    KEYWORD_WEIGHT: float = 0.3

    # Stop words for word extraction
    STOP_WORDS: Set[str] = {
        # Articles, pronouns, conjunctions
        'a', 'an', 'the', 'is', 'are', 'was', 'were', 'in', 'on', 'at', 'to',
        'for', 'of', 'and', 'or', 'but', 'what', 'which', 'who', 'how', 'why',
        'my', 'your', 'their', 'our', 'this', 'that', 'these', 'those',
        'i', 'you', 'he', 'she', 'it', 'we', 'they',
        # Common verbs (don't add semantic value for TF-IDF)
        'show', 'me', 'give', 'tell', 'list', 'get', 'all', 'do', 'does',
        'have', 'has', 'can', 'be', 'been', 'being', 'having',
        'find', 'see', 'view', 'display', 'check', 'look', 'search',
        'want', 'need', 'please', 'help', 'any', 'some', 'many'
    }

    @property
    @abstractmethod
    def known_app_names(self) -> Dict[str, List[str]]:
        """
        Dict mapping canonical app names to list of synonyms.

        Example:
            {'cptk': ['CPTK', 'Payment Portal', 'cptk-service']}
        """
        pass

    @property
    @abstractmethod
    def category_keywords(self) -> Dict[str, List[str]]:
        """
        Dict mapping categories to keyword lists.

        Example:
            {'SEVERITY_ANALYSIS': ['critical', 'high', 'medium', 'low']}
        """
        pass

    def __init__(self, query_library: Dict, mapping_path: Optional[str] = None):
        """
        Initialize example selector with query library.

        Args:
            query_library: Dict with 'queries' key containing query examples
            mapping_path: Optional path to project_mapping.json for ID injection
        """
        self.query_library = query_library
        self.queries = query_library.get('queries', {})

        # Store mapping path for ID injection
        self.mapping_path = mapping_path
        self.project_mapping_loaded = False

        # Cache statistics tracking
        # Use bounded deque to prevent unbounded memory growth (~400KB per 100K queries)
        self.cache_stats = {
            'total_queries': 0,
            'keyword_matched': 0,
            'no_keyword_match': 0,
            'search_space_reductions': deque(maxlen=1000)  # Rolling window of last 1000 reductions
        }

        if not SKLEARN_AVAILABLE:
            logger.error("scikit-learn required for TF-IDF. Falling back to simple matching.")
            self.use_tfidf = False
            return

        # Build TF-IDF on keywords only (not descriptions)
        keyword_corpus = []
        self.query_ids_keyword = []  # Maps keyword vector index -> query_id

        for query_id, query_data in self.queries.items():
            keywords = query_data.get('keywords', [])
            keywords_text = ' '.join(keywords)
            keyword_corpus.append(keywords_text)
            self.query_ids_keyword.append(query_id)

        # Fit TF-IDF vectorizer on keywords only
        self.keyword_vectorizer = TfidfVectorizer(
            lowercase=True,
            stop_words='english',
            ngram_range=(1, 2),  # Unigrams and bigrams
            max_features=300
        )

        self.keyword_tfidf_matrix = self.keyword_vectorizer.fit_transform(keyword_corpus)
        self.use_tfidf = True

        # FIX L1: Build O(1) lookup map instead of O(N) list.index() calls
        # Maps query_id -> index in keyword TF-IDF matrix
        self.query_ids_keyword_index: Dict[str, int] = {
            qid: idx for idx, qid in enumerate(self.query_ids_keyword)
        }

        logger.debug(
            f"TF-IDF initialized: {len(keyword_corpus)} queries, "
            f"{self.keyword_tfidf_matrix.shape[1]} features"
        )

        # Process query library for placeholder injection (if mapping path provided)
        if self.mapping_path:
            self._process_query_library()

    # =========================================================================
    # Placeholder Injection Methods (Dynamic Project ID Loading)
    # =========================================================================

    def _load_project_mapping(self) -> bool:
        """
        Load project_mapping.json for ID resolution.

        Returns:
            True if mapping loaded successfully, False otherwise
        """
        if self.project_mapping_loaded:
            return True

        if not self.mapping_path:
            logger.warning("No mapping_path provided, skipping ID injection")
            return False

        try:
            import json
            from pathlib import Path

            mapping_file = Path(self.mapping_path)
            if not mapping_file.exists():
                logger.error(f"Project mapping file not found: {self.mapping_path}")
                return False

            with open(mapping_file, 'r') as f:
                self.project_mapping = json.load(f)

            self.project_mapping_loaded = True
            logger.debug(f"Loaded project mapping from: {self.mapping_path}")
            return True

        except Exception as e:
            logger.error(f"Failed to load project mapping: {e}")
            return False

    def _extract_project_ids(self, project_key: str, service_type: str = 'snyk') -> List[str]:
        """
        Extract all org:project IDs for a given project using existing helper.

        This method REUSES check_for_project_name_mapping() from helper_methods.py
        to maintain consistency with existing project resolution logic.

        Args:
            project_key: Key from project_mapping.json (e.g., "payment portal", "schl cmdm")
            service_type: Service to extract IDs for ('snyk', 'datadog', or 'sonarqube')

        Returns:
            List of formatted IDs:
            - Snyk: ["organization:xxx:project:yyy", ...]
            - Datadog APM: ["service1", "service2", ...]
            - Datadog RUM: ["rum-uuid"]
            - SonarQube: ["com.project.key1", "com.project.key2", ...]
        """
        try:
            from helper_methods import check_for_project_name_mapping

            # Use existing fuzzy matching logic (94% threshold)
            mapped = check_for_project_name_mapping(
                projectName=project_key,
                server_name=service_type,
                score_threshold=94
            )

            if not mapped.projectNames:
                logger.warning(f"No mapping found for project '{project_key}' (service={service_type})")
                return []

            # For Snyk: projectNames is [{'orgID': 'xxx', 'projectID': 'yyy,zzz'}]
            if service_type == 'snyk':
                ids = []
                for entry in mapped.projectNames:
                    org_id = entry.get('orgID', '')
                    project_ids_str = entry.get('projectID', '')

                    for pid in project_ids_str.split(','):
                        pid = pid.strip()
                        if pid:
                            full_id = f"organization:{org_id}:project:{pid}"
                            ids.append(full_id.lower())

                return ids

            # For Datadog: projectNames is the full dict with datadog_rum and datadog_apm
            elif service_type == 'datadog':
                # Extract BOTH RUM and APM IDs (injector will use whatever's in template)
                ids = []

                # Get RUM ID (single UUID)
                if isinstance(mapped.projectNames, dict):
                    rum_id = mapped.projectNames.get('datadog_rum')
                    if rum_id:
                        ids.append(('RUM', rum_id))

                    # Get APM IDs (comma-separated service names)
                    apm_services = mapped.projectNames.get('datadog_apm')
                    if apm_services:
                        service_list = [s.strip() for s in apm_services.split(',') if s.strip()]
                        ids.append(('APM', service_list))

                return ids

            # For SonarQube: projectNames is the sonarqube value directly (comma-separated string)
            elif service_type == 'sonarqube':
                # Get SonarQube project keys (comma-separated string)
                sonar_keys = mapped.projectNames
                if sonar_keys and isinstance(sonar_keys, str):
                    # Split comma-separated keys and clean them
                    keys = [k.strip() for k in sonar_keys.split(',') if k.strip()]
                    return keys
                return []

            return []

        except Exception as e:
            logger.error(f"Error extracting project IDs: {e}")
            return []

    def _inject_sonar_patterns(self, sql_template: str, project_keys: List[str]) -> str:
        """
        Replace <<PROJECT_PATTERNS>> with LIKE patterns for SonarQube.

        SonarQube app_identifier format: instance:{uuid}:project:{key}
        The placeholder is used with LIKE ANY(ARRAY[<<PROJECT_PATTERNS>>]).

        Args:
            sql_template: SQL with <<PROJECT_PATTERNS>> placeholder
            project_keys: List of SonarQube project keys (e.g., ["com.project.key1", "com.project.key2"])

        Returns:
            SQL with placeholder replaced by LIKE patterns: '%key1%', '%key2%'
        """
        if not sql_template or '<<PROJECT_PATTERNS>>' not in sql_template:
            return sql_template

        if not project_keys:
            logger.warning("No SonarQube project keys provided for injection")
            return sql_template.replace('<<PROJECT_PATTERNS>>', "'%'")

        # Build LIKE pattern array: '%com.project.key1%', '%com.project.key2%'
        pattern_values = []
        for key in project_keys:
            if key and str(key).lower() not in ('null', 'none', ''):
                # Escape single quotes in key
                escaped_key = str(key).replace("'", "''")
                pattern_values.append(f"'%{escaped_key}%'")

        if not pattern_values:
            logger.warning("No valid SonarQube project keys after filtering")
            return sql_template.replace('<<PROJECT_PATTERNS>>', "'%'")

        patterns_string = ", ".join(pattern_values)
        logger.debug(f"Injecting SonarQube patterns: {len(pattern_values)} keys")

        # Replace the placeholder
        injected_sql = sql_template.replace('<<PROJECT_PATTERNS>>', patterns_string)

        return injected_sql

    def _inject_project_ids(self, sql_template: str, project_ids: any, placeholder: str) -> str:
        """
        Replace placeholder with actual IDs using PATTERN-AWARE injection.

        SNYK PATTERN DECISION:
        - COMPARISON queries: Always use IN clause (no LIKE patterns)
        - >10 project IDs: Use LIKE pattern (matches all projects in org)
        - ≤10 project IDs: Use IN/ANY clause with exact IDs

        MULTI-ORG HANDLING:
        - Single org (most common): LIKE 'organization:xxx:project:%'
        - Multiple orgs: (LIKE 'org1:project:%' OR LIKE 'org2:project:%')

        Args:
            sql_template: SQL with placeholder (e.g., <<PROJECT_IDS>>)
            project_ids: List of IDs or tuple ('RUM'/'APM', id/ids)
            placeholder: Placeholder to replace (e.g., '<<PROJECT_IDS>>')

        Returns:
            SQL with real IDs injected
        """
        if not sql_template or placeholder not in sql_template:
            return sql_template

        try:
            # Handle Snyk placeholders (list of org:project IDs)
            if placeholder == '<<PROJECT_IDS>>':
                if not project_ids:
                    logger.warning(f"No project IDs provided for {placeholder}")
                    return sql_template

                id_count = len(project_ids)

                # ---------------------------------------------------------
                # COMPARISON QUERIES: Always use IN clause (no LIKE patterns)
                # Detected by checking if SQL has CASE WHEN ... THEN pattern
                # ---------------------------------------------------------
                is_comparison_sql = 'CASE' in sql_template.upper() and 'THEN' in sql_template.upper()

                if is_comparison_sql:
                    # Force IN clause for comparison queries regardless of count
                    ids_clause = "', '".join([pid.lower() for pid in project_ids])
                    injected_sql = sql_template.replace(placeholder, f"'{ids_clause}'")
                    logger.debug(f"Injected IN clause for COMPARISON query ({id_count} IDs)")
                    return injected_sql

                # ---------------------------------------------------------
                # LARGE PROJECTS (>10 IDs): Use LIKE pattern
                # ---------------------------------------------------------
                if id_count > 10:
                    # Extract unique org IDs from all identifiers
                    unique_orgs = set()
                    for full_id in project_ids:
                        # full_id format: "organization:xxx:project:yyy"
                        full_id_lower = full_id.lower()
                        if ':project:' in full_id_lower:
                            org_part = full_id_lower.split(':project:')[0]
                            unique_orgs.add(org_part)

                    if not unique_orgs:
                        logger.warning(f"Could not extract org IDs from {id_count} project IDs, falling back to IN clause")
                        # Fallback to IN clause
                        ids_clause = "', '".join(project_ids)
                        return sql_template.replace(placeholder, f"'{ids_clause}'")

                    # Build LIKE pattern(s)
                    if len(unique_orgs) == 1:
                        # SINGLE ORG: Simple LIKE pattern
                        org = list(unique_orgs)[0]
                        like_clause = f"LIKE '{org}:project:%'"
                        logger.debug(f"Injected LIKE pattern for {id_count} IDs (single org)")
                    else:
                        # MULTI-ORG: OR of LIKE patterns
                        patterns = [f"LOWER(app_identifier) LIKE '{org}:project:%'" for org in sorted(unique_orgs)]
                        like_clause = f"({' OR '.join(patterns)})"
                        logger.debug(f"Injected MULTI-ORG LIKE pattern for {id_count} IDs ({len(unique_orgs)} orgs)")

                    # Replace ENTIRE "= ANY(ARRAY[<<PROJECT_IDS>>]::text[])" with LIKE clause
                    # Regex handles whitespace variations
                    full_pattern = r"=\s*ANY\s*\(\s*ARRAY\s*\[" + re.escape(placeholder) + r"\]\s*::\s*text\s*\[\s*\]\s*\)"
                    injected_sql = re.sub(full_pattern, like_clause, sql_template)

                    # Verify replacement happened
                    if injected_sql == sql_template:
                        logger.warning(f"LIKE pattern replacement failed - regex didn't match. Falling back to IN clause.")
                        ids_clause = "', '".join(project_ids)
                        injected_sql = sql_template.replace(placeholder, f"'{ids_clause}'")

                    return injected_sql

                # ---------------------------------------------------------
                # SMALL PROJECTS (≤10 IDs): Use IN/ANY clause
                # ---------------------------------------------------------
                else:
                    ids_clause = "', '".join(project_ids)
                    injected_sql = sql_template.replace(placeholder, f"'{ids_clause}'")
                    logger.debug(f"Injected IN clause for {id_count} IDs")
                    return injected_sql

            # Handle Datadog RUM placeholder (single UUID)
            elif placeholder == '<<RUM_ID>>':
                # project_ids is [('RUM', 'uuid'), ('APM', [...])]
                for id_type, id_value in project_ids:
                    if id_type == 'RUM':
                        injected_sql = sql_template.replace(placeholder, id_value)
                        return injected_sql

                logger.warning(f"No RUM ID found for {placeholder}")
                return sql_template

            # Handle Datadog APM placeholder (comma-separated services)
            elif placeholder == '<<APM_IDS>>':
                for id_type, id_value in project_ids:
                    if id_type == 'APM':
                        # Build clause: 'service1', 'service2', 'service3'
                        services_clause = "', '".join(id_value)
                        injected_sql = sql_template.replace(placeholder, f"'{services_clause}'")
                        return injected_sql

                logger.warning(f"No APM IDs found for {placeholder}")
                return sql_template

            return sql_template

        except Exception as e:
            logger.error(f"Error injecting IDs into placeholder {placeholder}: {e}")
            return sql_template

    def _process_query_library(self):
        """
        Process all queries: inject placeholders with real IDs from mapping.

        OPTIMIZED: Caches project resolution - calls check_for_project_name_mapping()
        ONLY ONCE per unique project_key (not once per query).

        Example: 14 SFDC queries → 1 call to check_for_project_name_mapping("sfdc")
                 instead of 14 calls.

        Strategy:
            1. Collect unique project_keys from all queries
            2. Resolve each project_key ONCE using check_for_project_name_mapping()
            3. Cache results in memory
            4. For each query: lookup cached IDs and inject
            5. Modifies 'sql' field IN-PLACE
        """
        if not self._load_project_mapping():
            logger.warning("Project mapping not loaded, skipping ID injection")
            return

        # OPTIMIZATION: Cache project ID resolutions
        # Reduces 168 check_for_project_name_mapping() calls → ~14 calls (one per unique project)
        project_id_cache = {}  # {(project_key, service_type): [ids]}

        def get_cached_project_ids(project_key: str, service_type: str):
            """
            Get project IDs with caching to avoid duplicate resolutions.

            REUSES check_for_project_name_mapping() from helper_methods.py,
            but only calls it ONCE per unique (project_key, service_type) pair.
            """
            cache_key = (project_key, service_type)
            if cache_key not in project_id_cache:
                # First time seeing this project - resolve and cache
                project_id_cache[cache_key] = self._extract_project_ids(project_key, service_type)
                logger.debug(f"Resolved '{project_key}' ({service_type}): {len(project_id_cache[cache_key])} IDs")
            return project_id_cache[cache_key]

        injected_count = 0
        skipped_count = 0
        error_count = 0

        for query_id, query_data in self.queries.items():
            try:
                # Check if query has project_key (triggers injection)
                project_key = query_data.get('project_key')

                if not project_key:
                    # Global query - skip injection
                    skipped_count += 1
                    continue

                # Get SQL (should have placeholder)
                sql = query_data.get('sql', '')

                if not sql or '<<' not in sql:
                    # No SQL or no placeholders - skip
                    skipped_count += 1
                    continue

                # Inject placeholders DIRECTLY into 'sql' field
                has_placeholder = False
                injected_sql = sql

                # Snyk placeholder: <<PROJECT_IDS>>
                if '<<PROJECT_IDS>>' in sql:
                    project_ids = get_cached_project_ids(project_key, 'snyk')  # CACHED!
                    if project_ids:
                        injected_sql = self._inject_project_ids(injected_sql, project_ids, '<<PROJECT_IDS>>')
                        has_placeholder = True
                    else:
                        logger.warning(f"{query_id}: No Snyk IDs found for project '{project_key}'")
                        error_count += 1
                        continue

                # Datadog RUM placeholder: <<RUM_ID>>
                if '<<RUM_ID>>' in sql:
                    datadog_ids = get_cached_project_ids(project_key, 'datadog')  # CACHED!
                    if datadog_ids:
                        injected_sql = self._inject_project_ids(injected_sql, datadog_ids, '<<RUM_ID>>')
                        has_placeholder = True
                    else:
                        logger.warning(f"{query_id}: No RUM ID found for project '{project_key}'")

                # Datadog APM placeholder: <<APM_IDS>>
                if '<<APM_IDS>>' in sql:
                    datadog_ids = get_cached_project_ids(project_key, 'datadog')  # CACHED!
                    if datadog_ids:
                        injected_sql = self._inject_project_ids(injected_sql, datadog_ids, '<<APM_IDS>>')
                        has_placeholder = True
                    else:
                        logger.warning(f"{query_id}: No APM IDs found for project '{project_key}'")

                # SonarQube placeholder: <<PROJECT_PATTERNS>>
                # Used with LIKE ANY(ARRAY[...]) syntax for app_identifier matching
                if '<<PROJECT_PATTERNS>>' in sql:
                    sonar_keys = get_cached_project_ids(project_key, 'sonarqube')  # CACHED!
                    if sonar_keys:
                        injected_sql = self._inject_sonar_patterns(injected_sql, sonar_keys)
                        has_placeholder = True
                    else:
                        logger.warning(f"{query_id}: No SonarQube keys found for project '{project_key}'")

                if has_placeholder:
                    # Modify 'sql' field IN-PLACE (simplified structure)
                    query_data['sql'] = injected_sql
                    injected_count += 1
                else:
                    # No placeholders detected but has project_key (possibly old format)
                    skipped_count += 1

            except Exception as e:
                logger.error(f"Error processing {query_id}: {e}")
                error_count += 1

        logger.debug(
            f"Placeholder injection complete: "
            f"{injected_count} injected, {skipped_count} skipped, {error_count} errors"
        )
        logger.debug(f"Project resolution cache: {len(project_id_cache)} unique projects resolved")

    # =========================================================================
    # Word/Name Extraction Methods
    # =========================================================================

    def extract_words_from_question(self, user_question: str) -> Set[str]:
        """
        Extract normalized words from user question.

        Removes:
            - Common stop words
            - Single/two-letter words
            - Punctuation

        Args:
            user_question: Natural language query from user

        Returns:
            Set of significant words for keyword matching

        Example:
            "Show me all slow applications" -> {"slow", "applications"}
        """
        words = re.findall(r'\b\w+\b', user_question.lower())
        return {w for w in words if w not in self.STOP_WORDS and len(w) >= 3}

    def extract_app_names(self, user_question: str) -> List[str]:
        """
        Extract known app names from user question using fuzzy matching.

        Algorithm:
            1. Iterate through all canonical app names and their synonyms
            2. Use word boundary matching for single words
            3. Use substring matching for multi-word phrases

        Args:
            user_question: Natural language query from user

        Returns:
            List of canonical app names found

        Example:
            "Show me CPTK performance" -> ["cptk"]
        """
        user_lower = user_question.lower()
        matched_apps = []

        for canonical_name, synonyms in self.known_app_names.items():
            for synonym in synonyms:
                synonym_lower = synonym.lower()

                if ' ' in synonym_lower:
                    # Multi-word phrases: substring matching
                    if synonym_lower in user_lower:
                        matched_apps.append(canonical_name)
                        break
                else:
                    # Single-word: word boundary matching
                    pattern = r'\b' + re.escape(synonym_lower) + r'\b'
                    if re.search(pattern, user_lower):
                        matched_apps.append(canonical_name)
                        break

        return list(set(matched_apps))

    def detect_category(self, user_question: str) -> Optional[str]:
        """
        Detect query category using weighted keyword scoring.

        Args:
            user_question: Natural language query from user

        Returns:
            Category name (uppercase) or None if no strong match

        Example:
            "Show me CPTK performance" -> "APP_SPECIFIC"
        """
        user_lower = user_question.lower()
        category_scores = {}

        for category, keywords in self.category_keywords.items():
            score = sum(1 for keyword in keywords if keyword.lower() in user_lower)
            category_scores[category] = score

        if not category_scores:
            return None

        best_category = max(category_scores, key=category_scores.get)
        best_score = category_scores[best_category]

        # Threshold: Need at least 1 keyword match
        if best_score < 1:
            return None

        return best_category

    # =========================================================================
    # Pre-filtering Methods
    # =========================================================================

    def smart_pre_filter(self, user_question: str) -> List[str]:
        """
        Smart 4-step pre-filtering algorithm to reduce search space.

        Priority Order:
            1. APP NAME EXTRACTION (50x reduction)
            2. CATEGORY DETECTION (10x reduction)
            3. KEYWORD MATCHING (5x reduction)
            4. FALLBACK (all queries)

        Args:
            user_question: Natural language query from user

        Returns:
            List of query_ids to search (filtered candidates)
        """
        self.cache_stats['total_queries'] += 1

        # Step 1: App name extraction
        app_names = self.extract_app_names(user_question)
        if app_names:
            filtered = self._filter_by_app_names(app_names)
            if filtered:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                return filtered

        # Step 2: Category detection
        category = self.detect_category(user_question)
        if category:
            filtered = self._filter_by_category(category)
            if filtered:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                return filtered

        # Step 3: Keyword matching
        user_words = self.extract_words_from_question(user_question)
        if user_words:
            filtered = self._filter_by_keywords(user_words)
            if filtered:
                self.cache_stats['keyword_matched'] += 1
                self._record_reduction(len(filtered))
                return filtered

        # Step 4: Fallback - return all queries
        self.cache_stats['no_keyword_match'] += 1
        return list(self.queries.keys())

    def _filter_by_app_names(self, app_names: List[str]) -> List[str]:
        """Filter queries containing any of the specified app names."""
        filtered = []
        for query_id, query_data in self.queries.items():
            keywords = [k.lower() for k in query_data.get('keywords', [])]
            description = (query_data.get('description') or '').lower()

            for app_name in app_names:
                if app_name.lower() in keywords or app_name.lower() in description:
                    filtered.append(query_id)
                    break

        return filtered

    def _filter_by_category(self, category: str) -> List[str]:
        """Filter queries matching the specified category."""
        filtered = []
        for query_id, query_data in self.queries.items():
            if (query_data.get('category') or '').upper() == category.upper():
                filtered.append(query_id)
        return filtered

    def _filter_by_keywords(self, user_words: Set[str]) -> List[str]:
        """Filter queries containing any of the user's keywords."""
        filtered = []
        for query_id, query_data in self.queries.items():
            keywords = set(k.lower() for k in query_data.get('keywords', []))
            if user_words & keywords:  # Set intersection
                filtered.append(query_id)
        return filtered

    def _record_reduction(self, filtered_count: int) -> None:
        """Record search space reduction for statistics."""
        total = len(self.queries)
        if total > 0:
            self.cache_stats['search_space_reductions'].append(filtered_count / total)

    # =========================================================================
    # Scoring Methods
    # =========================================================================

    def _compute_description_similarity(self, user_question: str, description: str) -> float:
        """
        Compute raw word overlap between user question and description.

        OPTIMIZED: Splits description by semicolon and finds BEST match.

        Descriptions contain semicolon-separated variations:
        "Vulnerability dependency for cmdm; Show me dependency vulnerabilities..."

        Returns MAX similarity across all variations (not average).

        Args:
            user_question: User's natural language query
            description: Query example description (semicolon-separated variations)

        Returns:
            Similarity score between 0.0 and 1.0 (BEST match among all variations)
        """
        user_words = self.extract_words_from_question(user_question)

        if not user_words:
            return 0.0

        # Split description into semicolon-separated variations
        desc_variations = [phrase.strip() for phrase in description.split(';') if phrase.strip()]

        if not desc_variations:
            return 0.0

        # Compute similarity for EACH variation, return MAX
        best_similarity = 0.0

        for variation in desc_variations:
            desc_words = self.extract_words_from_question(variation)

            if not desc_words:
                continue

            intersection = user_words & desc_words
            union = user_words | desc_words

            similarity = len(intersection) / len(union) if union else 0.0

            if similarity > best_similarity:
                best_similarity = similarity

        return best_similarity

    def _compute_keyword_similarity(self, user_question: str, query_idx: int) -> float:
        """
        Compute TF-IDF cosine similarity for keywords.

        Args:
            user_question: User's natural language query
            query_idx: Index of query in keyword TF-IDF matrix

        Returns:
            Similarity score between 0.0 and 1.0
        """
        if not self.use_tfidf:
            return 0.0

        try:
            user_vector = self.keyword_vectorizer.transform([user_question.lower()])
            similarity = cosine_similarity(user_vector, self.keyword_tfidf_matrix[query_idx])
            return float(similarity[0, 0])
        except Exception:
            return 0.0

    # =========================================================================
    # Main Selection Method
    # =========================================================================

    def select_top_examples(
        self,
        user_question: str,
        top_n: int = 5,
        use_pre_filter: bool = True
    ) -> List[Dict]:
        """
        Select top N most relevant examples for the user question.

        Algorithm:
            1. Pre-filter to reduce search space
            2. Compute combined score (description + keyword similarity)
            3. Return top N examples sorted by score

        Args:
            user_question: Natural language query from user
            top_n: Number of examples to return (default: 5)
            use_pre_filter: Whether to use smart pre-filtering (default: True)

        Returns:
            List of top N query examples as dicts
        """
        # Fallback if sklearn not available
        if not self.use_tfidf:
            return self._select_simple(user_question, top_n)

        # Get candidate queries
        if use_pre_filter:
            candidates = self.smart_pre_filter(user_question)
        else:
            candidates = list(self.queries.keys())

        # Score each candidate
        scored = []
        for query_id in candidates:
            query_data = self.queries.get(query_id, {})
            description = query_data.get('description', '')

            # Compute combined score
            desc_sim = self._compute_description_similarity(user_question, description)

            # Get keyword similarity if using TF-IDF
            # FIX L1: Use O(1) dict lookup instead of O(N) list.index()
            if self.use_tfidf and query_id in self.query_ids_keyword_index:
                query_idx = self.query_ids_keyword_index[query_id]
                keyword_sim = self._compute_keyword_similarity(user_question, query_idx)
            else:
                keyword_sim = 0.0

            # Weighted combination
            combined_score = (
                self.DESCRIPTION_WEIGHT * desc_sim +
                self.KEYWORD_WEIGHT * keyword_sim
            )

            scored.append((combined_score, query_id, query_data))

        # Sort by score descending
        scored.sort(key=lambda x: x[0], reverse=True)

        # Return top N as list of query dicts
        results = []
        for score, query_id, query_data in scored[:top_n]:
            result = {
                'query_id': query_id,
                'description': query_data.get('description', ''),
                'sql': query_data.get('sql', ''),
                'category': query_data.get('category', ''),
                'keywords': query_data.get('keywords', []),
                'score': round(score, 4)
            }
            results.append(result)

        logger.debug(
            f"Selected {len(results)} examples from {len(candidates)} candidates "
            f"(top score: {results[0]['score'] if results else 0})"
        )

        return results

    # =========================================================================
    # Cache Matching
    # =========================================================================

    def check_cache_match(
        self,
        user_question: str,
        threshold: float = 0.75
    ) -> Optional[Dict]:
        """
        Check for cache match using hybrid scoring.

        Strategy:
            - Description matching: Raw word overlap (70% weight)
            - Keyword matching: TF-IDF semantic similarity (30% weight)
            - Returns cached SQL if combined score >= threshold

        Args:
            user_question: Natural language query from user
            threshold: Minimum score for cache hit (default: 0.75)

        Returns:
            Dict with top match if score >= threshold, else None:
            {
                'query_id': str,
                'sql': str,
                'description': str,
                'score': float
            }
        """
        # Get top example using full scoring
        examples = self.select_top_examples(user_question, top_n=1, use_pre_filter=True)

        if not examples:
            return None

        top_match = examples[0]

        if top_match['score'] >= threshold:
            logger.info(
                f"Cache hit: {top_match['query_id']} "
                f"(score={top_match['score']:.4f} >= {threshold})"
            )
            return {
                'query_id': top_match['query_id'],
                'sql': top_match['sql'],
                'description': top_match['description'],
                'score': top_match['score']
            }

        logger.debug(
            f"Cache miss: top score {top_match['score']:.4f} < {threshold}"
        )
        return None

    # =========================================================================
    # Fallback Methods
    # =========================================================================

    def _select_simple(self, user_question: str, top_n: int = 5) -> List[Dict]:
        """
        Fallback: Simple keyword matching when sklearn not available.

        Algorithm:
            - Count keyword matches in user question
            - Sort by match count
            - Return top N

        Args:
            user_question: Natural language query from user
            top_n: Number of examples to return

        Returns:
            List of top N query examples as dicts
        """
        question_lower = user_question.lower()
        scored = []

        for query_id, query_data in self.queries.items():
            score = 0.0
            keywords = query_data.get('keywords', [])

            # Count keyword matches
            for keyword in keywords:
                if keyword.lower() in question_lower:
                    score += 1.0

            if score > 0:
                scored.append({
                    'query_id': query_id,
                    'score': score,
                    'sql': query_data.get('sql', ''),
                    'description': query_data.get('description', ''),
                    'category': query_data.get('category', ''),
                    'keywords': query_data.get('keywords', []),
                })

        scored.sort(key=lambda x: x['score'], reverse=True)
        return scored[:top_n]

    # =========================================================================
    # Statistics
    # =========================================================================

    def print_statistics(self) -> None:
        """Log cache statistics for debugging."""
        total = self.cache_stats['total_queries']
        keyword_matched = self.cache_stats['keyword_matched']
        no_keyword = self.cache_stats['no_keyword_match']

        if total == 0:
            logger.info("No queries processed yet")
            return

        keyword_match_rate = (keyword_matched / total) * 100
        no_keyword_rate = (no_keyword / total) * 100

        reductions = self.cache_stats['search_space_reductions']
        avg_reduction = sum(reductions) / len(reductions) if reductions else 1.0
        avg_queries_searched = avg_reduction * len(self.queries)

        logger.info("=" * 80)
        logger.info("EXAMPLE SELECTOR STATISTICS")
        logger.info("=" * 80)
        logger.info(f"Total Queries:          {total}")
        logger.info(f"Keyword Matched:        {keyword_matched} ({keyword_match_rate:.1f}%)")
        logger.info(f"No Keyword Match:       {no_keyword} ({no_keyword_rate:.1f}%)")
        logger.info(f"Avg Search Space:       {avg_queries_searched:.0f}/{len(self.queries)} queries ({avg_reduction*100:.1f}% of corpus)")
        logger.info(f"Performance Gain:       {1/avg_reduction:.1f}x faster (vs full search)")
        logger.info("=" * 80)
