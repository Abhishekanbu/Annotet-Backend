#!/usr/bin/env python3
"""
Query Type Detector for Project Validation Logic
=================================================

Distinguishes between:
1. Single-project queries (need valid project_id)
2. Aggregate queries (no project_id needed)
3. Comparison queries (two specific projects)

This module is used by server_snyk.py and server_datadog.py to determine
whether a query requires a specific project or is a portfolio-level query.

Usage:
    from api.query_type_detector import is_aggregate_query, is_two_project_comparison

    if is_aggregate_query("Which projects have the most vulnerabilities?"):
        # Allow query without project filter
        pass
    elif is_two_project_comparison("Compare CMDM vs SFDC"):
        # Handle two-project comparison
        pass
    else:
        # Require valid project_id
        pass
"""

import re
import logging
from typing import List, Tuple, Optional

logger = logging.getLogger(__name__)


# Keywords that indicate aggregate/portfolio-level queries
# These queries don't require a specific project filter
AGGREGATE_KEYWORDS = {
    "ranking": [
        "top", "bottom", "topk", "bottomk", "top-k", "bottom-k",
        "top k", "bottom k", "top10", "top 10", "top20", "top 20",
        "best", "worst", "most", "least", "highest", "lowest",
        "maximum", "minimum", "max", "min", "greatest", "fewest"
    ],
    "comparison": [
        "compare", "vs", "versus", "comparison", "between",
        "side by side", "side-by-side", "difference between"
    ],
    "evaluation": [
        "evaluate", "rank", "ranked", "ranking", "rankings",
        "check", "analyze", "assess", "review",
        "which projects", "which apps", "which applications",
        "which project", "which app", "which application",
        "what projects", "what apps", "what applications"
    ],
    "global": [
        "all projects", "every project", "all applications",
        "portfolio", "organization-wide", "enterprise-wide",
        "org-wide", "entire organization", "across projects",
        "across all", "company-wide", "overall"
    ]
}


def is_aggregate_query(query: str) -> bool:
    """
    Detect if query is an aggregate/comparison type that doesn't need project filter.

    Returns True for queries like:
    - "Which project has the most vulnerabilities?"
    - "Compare CPTK vs CMDM"
    - "Top 10 vulnerable projects"
    - "Best performing applications"
    - "Portfolio vulnerability summary"

    Returns False for queries like:
    - "Show vulnerabilities for CPTK"
    - "What are CMDM's critical issues?"
    - "SFDC security status"

    Args:
        query: Natural language query from user

    Returns:
        True if query is aggregate/portfolio-level, False otherwise
    """
    if not query:
        return False

    query_lower = query.lower()

    for category, keywords in AGGREGATE_KEYWORDS.items():
        for keyword in keywords:
            if keyword in query_lower:
                logger.debug(
                    f"Aggregate query detected: '{keyword}' found (category: {category})"
                )
                return True

    return False


def is_two_project_comparison(query: str) -> bool:
    """
    Detect if query compares two specific projects.

    Returns True for queries like:
    - "Compare CMDM vs SFDC"
    - "CPTK versus Payment Portal"
    - "Difference between SFDC and Fatpipe"
    - "Compare vulnerabilities in CPTK and CMDM"

    Args:
        query: Natural language query from user

    Returns:
        True if query is a two-project comparison, False otherwise
    """
    if not query:
        return False

    query_lower = query.lower()

    # Check for explicit comparison patterns
    # Updated to match multi-word project names (up to 4 words per project)
    comparison_patterns = [
        r'\b\w+(?:\s+\w+){0,3}\s+vs\.?\s+\w+',                           # "X Y vs Z" or "X vs. Y"
        r'\b\w+(?:\s+\w+){0,3}\s+versus\s+\w+',                          # "X versus Y"
        r'\bcompare\s+\w+(?:\s+\w+){0,3}\s+(?:and|to|with)\s+\w+',      # "compare X and Y" (multi-word)
        r'\bdifference\s+between\s+\w+(?:\s+\w+){0,3}\s+and\s+\w+',     # "difference between X and Y"
    ]

    for pattern in comparison_patterns:
        if re.search(pattern, query_lower):
            logger.debug(f"Two-project comparison detected: pattern '{pattern}' matched")
            return True

    return False


def extract_project_names_from_comparison(query: str) -> Tuple[Optional[str], Optional[str]]:
    """
    Extract project names from a two-project comparison query.

    Args:
        query: Natural language query like "Compare CMDM vs SFDC"

    Returns:
        Tuple of (project1, project2) or (None, None) if not a comparison query

    Examples:
        "Compare CMDM vs SFDC" -> ("CMDM", "SFDC")
        "CPTK versus Payment Portal" -> ("CPTK", "Payment Portal")
    """
    if not query:
        return None, None

    # Helper to clean project names - remove common non-project words
    def clean_project_name(name: str) -> str:
        if not name:
            return None
        # Words that are definitely NOT project names (leading/trailing)
        # NOTE: Removed 'and' to prevent corruption of names like "Payment and Messaging"
        noise_words = ['for', 'the', 'a', 'an', 'in', 'on', 'of', 'to', 'show', 'get',
                       'list', 'find', 'what', 'how', 'many', 'snyk', 'dependency',
                       'dependencies', 'vulnerabilities', 'vulnerability', 'issues',
                       'issue', 'bugs', 'bug', 'security', 'compare', 'comparison',
                       'with', 'or', 'from', 'between', 'breakdown', 'severity',
                       'critical', 'high', 'medium', 'low', 'count', 'total', 'all']
        words = name.strip().split()
        # Remove leading noise words
        while words and words[0].lower() in noise_words:
            words.pop(0)
        # Remove trailing noise words
        while words and words[-1].lower() in noise_words:
            words.pop()
        # Return None if nothing left (all words were noise)
        return ' '.join(words) if words else None

    # Pattern: "X vs Y" or "X versus Y" - capture 1-4 words before/after vs
    vs_pattern = r'(\b\w+(?:\s+\w+){0,3})\s+(?:vs\.?|versus)\s+(\w+(?:\s+\w+){0,3}\b)'
    match = re.search(vs_pattern, query, re.IGNORECASE)
    if match:
        proj_a = clean_project_name(match.group(1))
        proj_b = clean_project_name(match.group(2))
        if proj_a and proj_b:
            return proj_a, proj_b

    # Pattern: "compare X and/to/with Y"
    compare_pattern = r'compare\s+(\w+(?:\s+\w+){0,3})\s+(?:and|to|with)\s+(\w+(?:\s+\w+){0,3})'
    match = re.search(compare_pattern, query, re.IGNORECASE)
    if match:
        proj_a = clean_project_name(match.group(1))
        proj_b = clean_project_name(match.group(2))
        if proj_a and proj_b:
            return proj_a, proj_b

    # Pattern: "difference between X and Y"
    diff_pattern = r'difference\s+between\s+(\w+(?:\s+\w+){0,3})\s+and\s+(\w+(?:\s+\w+){0,3})'
    match = re.search(diff_pattern, query, re.IGNORECASE)
    if match:
        proj_a = clean_project_name(match.group(1))
        proj_b = clean_project_name(match.group(2))
        if proj_a and proj_b:
            return proj_a, proj_b

    return None, None


def get_query_type(query: str) -> str:
    """
    Determine the type of query for routing purposes.

    Args:
        query: Natural language query from user

    Returns:
        One of: "aggregate", "two_project_comparison", "single_project"
    """
    if is_two_project_comparison(query):
        return "two_project_comparison"
    elif is_aggregate_query(query):
        return "aggregate"
    else:
        return "single_project"
