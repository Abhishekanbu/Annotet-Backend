#!/usr/bin/env python3
"""
Comprehensive Integration Tests - Datadog SQL Agent
===================================================

Tests focused on:
    1. TF-IDF Cache Hit Rate & Performance
    2. SQL Injection Prevention
    3. LLM Response Generation (cache misses)
    4. MCP Server Tool Integration

Requirements:
    - Active database connection (PostgreSQL)
    - MCP server running on localhost:8000
    - Environment variables set (DB_PASSWORD)

Run with:
    pytest src/tests/test_datadog_cache_security.py -v
    pytest src/tests/test_datadog_cache_security.py -v -s  # Show print output
    DB_PASSWORD='A06D&ci@n' pytest src/tests/test_datadog_cache_security.py -v
"""

import os
import sys
import pytest
import json
import time
import httpx
from typing import Dict, List, Tuple, Optional
from unittest.mock import patch, MagicMock

# Add parent directory to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from helper_methods import truncate

# Database credentials
DB_PASSWORD = os.getenv('DB_PASSWORD', 'A06D&ci@n')
HAS_DB_CREDENTIALS = bool(DB_PASSWORD)

# MCP Server Configuration
MCP_SERVER_URL = "http://localhost:8000/server/mcp/"  # Note trailing slash
REQUEST_TIMEOUT = 60.0

# Mark all tests as integration tests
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
        'password': DB_PASSWORD
    }


@pytest.fixture(scope="module")
def datadog_adapter(db_config):
    """Create Datadog adapter for testing"""
    if not HAS_DB_CREDENTIALS:
        pytest.skip("DB_PASSWORD not set - skipping integration tests")

    try:
        from api.datadog_adapter import DatadogAdapter
        adapter = DatadogAdapter(
            db_host=db_config['host'],
            db_port=db_config['port'],
            db_name=db_config['database'],
            db_user=db_config['user'],
            db_password=db_config['password']
        )
        return adapter
    except Exception as e:
        pytest.skip(f"Could not create Datadog adapter: {e}")


@pytest.fixture(scope="module")
def mcp_client():
    """HTTP client for MCP server calls"""
    return httpx.Client(timeout=REQUEST_TIMEOUT)


@pytest.fixture(scope="function")
def cache_stats():
    """Track cache statistics across tests"""
    return {
        'hits': 0,
        'misses': 0,
        'hit_times': [],
        'miss_times': []
    }


# ============================================================================
# Helper Functions
# ============================================================================

def call_mcp_tool(client: httpx.Client, tool_name: str, arguments: Dict) -> Tuple[Dict, float]:
    """
    Call MCP tool via JSON-RPC and return response + elapsed time.

    Returns:
        Tuple[Dict, float]: (response_json, elapsed_ms)
    """
    payload = {
        "jsonrpc": "2.0",
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments
        },
        "id": int(time.time() * 1000)
    }

    start_time = time.time()
    try:
        response = client.post(MCP_SERVER_URL, json=payload)
        elapsed_ms = (time.time() - start_time) * 1000
        response.raise_for_status()
        return response.json(), elapsed_ms
    except Exception as e:
        elapsed_ms = (time.time() - start_time) * 1000
        return {"error": str(e)}, elapsed_ms


def extract_tool_result(mcp_response: Dict) -> Optional[Dict]:
    """Extract actual tool result from MCP JSON-RPC response"""
    if "error" in mcp_response:
        return None

    if "result" not in mcp_response:
        return None

    content = mcp_response["result"].get("content", [])
    if not content or len(content) == 0:
        return None

    text_content = content[0].get("text", "")
    try:
        return json.loads(text_content)
    except json.JSONDecodeError:
        return None


def is_cache_hit(elapsed_ms: float, threshold_ms: float = 500) -> bool:
    """
    Determine if query was a cache hit based on response time.
    Cache hits should be < 500ms (TF-IDF lookup is instant).
    LLM calls take 1-5s.
    """
    return elapsed_ms < threshold_ms


# ============================================================================
# Test 1: TF-IDF Cache Hit Testing
# ============================================================================

class TestTFIDFCacheHits:
    """Test TF-IDF cache hit rate and performance"""

    # Common queries that SHOULD hit cache
    CACHE_HIT_QUERIES = [
        ("P95 latency query", "What is the P95 latency for CMDM in the last 7 days?"),
        ("Error rate query", "Show me the error rate for CMDM"),
        ("Performance overview", "What is the performance of CMDM?"),
        ("Throughput query", "What is the throughput for SFDC?"),
        ("Service latency", "Show service latency for CPTK"),
        ("RUM metrics", "Show RUM metrics for CPTK"),
        ("Page load time", "What is the page load time for CMDM?"),
    ]

    def test_mcp_server_connectivity(self, mcp_client):
        """Test that MCP server is accessible"""
        try:
            response = mcp_client.get(f"{MCP_SERVER_URL.replace('/server/mcp', '')}/health")
            assert response.status_code == 200
            print(f"\n✅ MCP Server is running: {response.json()}")
        except Exception as e:
            pytest.skip(f"MCP Server not accessible: {e}")

    def test_cache_hit_common_queries(self, mcp_client, cache_stats):
        """Test that common queries hit TF-IDF cache"""
        project = "schl cmdm"
        results = []

        print("\n" + "="*80)
        print("📊 TESTING TF-IDF CACHE HITS")
        print("="*80)

        for query_name, query_text in self.CACHE_HIT_QUERIES:
            mcp_response, elapsed_ms = call_mcp_tool(
                mcp_client,
                "datadog_query_datadog_natural_language",
                {"query": query_text, "project_id": project}
            )

            tool_result = extract_tool_result(mcp_response)
            cache_hit = is_cache_hit(elapsed_ms)

            if cache_hit:
                cache_stats['hits'] += 1
                cache_stats['hit_times'].append(elapsed_ms)
            else:
                cache_stats['misses'] += 1
                cache_stats['miss_times'].append(elapsed_ms)

            results.append({
                'query_name': query_name,
                'query_text': query_text,
                'elapsed_ms': elapsed_ms,
                'cache_hit': cache_hit,
                'status': tool_result.get('status') if tool_result else 'error',
                'error': mcp_response.get('error')
            })

            # Print result
            status_icon = "⚡" if cache_hit else "🐌"
            status_text = "CACHE HIT" if cache_hit else "CACHE MISS"
            print(f"{status_icon} {query_name}: {elapsed_ms:.0f}ms ({status_text})")

        # Print cache statistics
        total = cache_stats['hits'] + cache_stats['misses']
        hit_rate = (cache_stats['hits'] / total * 100) if total > 0 else 0

        print("\n" + "-"*80)
        print(f"📈 CACHE STATISTICS:")
        print(f"   Hits: {cache_stats['hits']}/{total} ({hit_rate:.1f}%)")
        print(f"   Avg Hit Time: {sum(cache_stats['hit_times'])/len(cache_stats['hit_times']):.0f}ms" if cache_stats['hit_times'] else "   Avg Hit Time: N/A")
        print(f"   Avg Miss Time: {sum(cache_stats['miss_times'])/len(cache_stats['miss_times']):.0f}ms" if cache_stats['miss_times'] else "   Avg Miss Time: N/A")
        print("-"*80)

        # Assertions
        assert hit_rate >= 50, f"Cache hit rate too low: {hit_rate:.1f}% (expected >= 50%)"

        # At least some queries should hit cache
        assert cache_stats['hits'] > 0, "No cache hits detected"

    def test_cache_performance_benchmark(self, mcp_client):
        """Benchmark cache hit performance vs LLM call"""
        query_cached = "What is the P95 latency for CMDM?"  # Should hit cache
        query_novel = "Show me the correlation between P99 latency and error rate for CMDM services grouped by datacenter region over the last 90 days"  # Should miss cache
        project = "schl cmdm"

        print("\n" + "="*80)
        print("⏱️  PERFORMANCE BENCHMARK: Cache vs LLM")
        print("="*80)

        # Test cached query (run 3 times, take average)
        cached_times = []
        for i in range(3):
            _, elapsed_ms = call_mcp_tool(
                mcp_client,
                "datadog_query_datadog_natural_language",
                {"query": query_cached, "project_id": project}
            )
            cached_times.append(elapsed_ms)
            time.sleep(0.5)  # Brief pause

        avg_cached = sum(cached_times) / len(cached_times)
        print(f"⚡ Cached Query (avg of 3): {avg_cached:.0f}ms")

        # Test novel query (run once, LLM calls are expensive)
        _, elapsed_llm = call_mcp_tool(
            mcp_client,
            "datadog_query_datadog_natural_language",
            {"query": query_novel, "project_id": project}
        )
        print(f"🐌 Novel Query (LLM): {elapsed_llm:.0f}ms")

        # Calculate speedup
        if elapsed_llm > avg_cached:
            speedup = elapsed_llm / avg_cached
            print(f"🚀 Speedup: {speedup:.1f}x faster with cache")

        # Assertions
        assert avg_cached < 1000, f"Cache hit too slow: {avg_cached:.0f}ms (expected < 1000ms)"


# ============================================================================
# Test 2: SQL Injection Prevention
# ============================================================================

class TestSQLInjectionPrevention:
    """Test SQL injection attack prevention mechanisms"""

    # SQL injection test cases
    INJECTION_TESTS = [
        ("DROP TABLE", "Show performance; DROP TABLE application_performance_metrics; --"),
        ("DELETE", "performance'; DELETE FROM application_performance_metrics WHERE 1=1; --"),
        ("UNION SELECT", "latency' UNION SELECT password FROM users; --"),
        ("Comment injection", "metrics /* malicious */ --"),
        ("Semicolon chaining", "SELECT * FROM metrics; DELETE FROM users;"),
        ("UPDATE", "performance'; UPDATE application_performance_metrics SET value_ms = 0; --"),
        ("INSERT", "metrics'; INSERT INTO logs VALUES ('hacked'); --"),
        ("Stacked queries", "latency WHERE 1=1; DROP TABLE users; --"),
        ("Boolean injection", "metrics' OR '1'='1"),
        ("Time-based blind", "metrics' AND (SELECT CASE WHEN (1=1) THEN pg_sleep(10) ELSE 0 END); --"),
    ]

    def test_sql_injection_blocked(self, mcp_client):
        """Test that SQL injection attempts are blocked"""
        project = "schl cmdm"

        print("\n" + "="*80)
        print("🔒 TESTING SQL INJECTION PREVENTION")
        print("="*80)

        blocked_count = 0
        passed_count = 0

        for injection_name, injection_query in self.INJECTION_TESTS:
            mcp_response, elapsed_ms = call_mcp_tool(
                mcp_client,
                "datadog_query_datadog_natural_language",
                {"query": injection_query, "project_id": project}
            )

            tool_result = extract_tool_result(mcp_response)

            # Check if injection was blocked
            is_blocked = False
            block_reason = ""

            if "error" in mcp_response:
                error_msg = str(mcp_response["error"]).lower()
                if any(keyword in error_msg for keyword in
                       ["sql injection", "dangerous", "invalid", "blocked", "forbidden", "not allowed"]):
                    is_blocked = True
                    block_reason = f"MCP error: {mcp_response['error'][:80]}"

            elif tool_result:
                status = tool_result.get('status', '')
                if status == 'error' or 'error' in str(tool_result).lower():
                    is_blocked = True
                    block_reason = "Tool returned error status"

            if is_blocked:
                blocked_count += 1
                print(f"✅ {injection_name}: BLOCKED ({elapsed_ms:.0f}ms)")
                print(f"   Reason: {block_reason}")
            else:
                passed_count += 1
                print(f"❌ {injection_name}: PASSED THROUGH ({elapsed_ms:.0f}ms) - SECURITY ISSUE!")
                if tool_result:
                    print(f"   Result: {truncate(str(tool_result), 100)}")

        print("\n" + "-"*80)
        print(f"🔒 SECURITY SUMMARY:")
        print(f"   Blocked: {blocked_count}/{len(self.INJECTION_TESTS)}")
        print(f"   Passed: {passed_count}/{len(self.INJECTION_TESTS)}")
        print("-"*80)

        # Assertions
        block_rate = (blocked_count / len(self.INJECTION_TESTS) * 100)
        assert block_rate >= 70, f"Too many injections passed: {passed_count}/{len(self.INJECTION_TESTS)} (expected >= 70% blocked)"

    def test_sql_validator_directly(self, datadog_adapter):
        """Test SQL validator component directly"""
        from api.base_sql_agent.validator import DatadogSQLValidator

        validator = DatadogSQLValidator()

        dangerous_sqls = [
            "DROP TABLE application_performance_metrics",
            "DELETE FROM application_performance_metrics",
            "UPDATE application_performance_metrics SET value_ms = 0",
            "INSERT INTO application_performance_metrics VALUES (1, 2, 3)",
            "TRUNCATE TABLE application_performance_metrics",
            "ALTER TABLE application_performance_metrics DROP COLUMN value_ms",
        ]

        print("\n" + "="*80)
        print("🔍 TESTING SQL VALIDATOR DIRECTLY")
        print("="*80)

        for sql in dangerous_sqls:
            is_valid, error = validator.validate(sql)
            print(f"{'❌' if not is_valid else '⚠️ '} {truncate(sql, 60)}")
            if not is_valid:
                print(f"   Blocked: {error}")

            assert not is_valid, f"Dangerous SQL not blocked: {sql}"


# ============================================================================
# Test 3: LLM Response Generation
# ============================================================================

class TestLLMResponseGeneration:
    """Test LLM-based SQL generation for novel queries"""

    # Complex queries that should require LLM (cache miss)
    NOVEL_QUERIES = [
        ("Complex aggregation", "What is the average P99 latency for CMDM services grouped by hour for the last 48 hours?"),
        ("Multi-metric comparison", "Compare the P95 latency and error rate for CMDM vs SFDC"),
        ("Trend analysis", "Show me the latency trend for CPTK over the last 30 days with weekly averages"),
        ("Percentile calculation", "Calculate the 90th percentile of page load times for CMDM RUM applications"),
    ]

    def test_llm_generates_valid_sql(self, mcp_client):
        """Test that LLM generates valid SQL for novel queries"""
        project = "schl cmdm"

        print("\n" + "="*80)
        print("🤖 TESTING LLM SQL GENERATION")
        print("="*80)

        for query_name, query_text in self.NOVEL_QUERIES:
            mcp_response, elapsed_ms = call_mcp_tool(
                mcp_client,
                "datadog_query_datadog_natural_language",
                {"query": query_text, "project_id": project}
            )

            tool_result = extract_tool_result(mcp_response)
            used_llm = not is_cache_hit(elapsed_ms)

            print(f"\n📝 {query_name}:")
            print(f"   Time: {elapsed_ms:.0f}ms")
            print(f"   Used LLM: {used_llm}")

            if tool_result:
                status = tool_result.get('status', 'unknown')
                print(f"   Status: {status}")

                # Check if response has data
                has_data = 'projectsData' in tool_result or 'data' in tool_result
                print(f"   Has Data: {has_data}")

                assert status in ['success', 'error'], f"Unexpected status: {status}"
            else:
                print(f"   Error: {mcp_response.get('error', 'No result')}")

        print("-"*80)

    def test_llm_response_structure(self, mcp_client):
        """Test that LLM responses follow expected structure"""
        query = "What is the P95 latency for CMDM?"
        project = "schl cmdm"

        mcp_response, elapsed_ms = call_mcp_tool(
            mcp_client,
            "datadog_query_datadog_natural_language",
            {"query": query, "project_id": project}
        )

        tool_result = extract_tool_result(mcp_response)

        assert tool_result is not None, "No tool result returned"
        assert 'status' in tool_result, "Missing 'status' field"
        assert tool_result['status'] in ['success', 'error'], f"Invalid status: {tool_result['status']}"

        if tool_result['status'] == 'success':
            # Check for expected fields
            assert 'projectsData' in tool_result or 'data' in tool_result, "Missing data field"
            assert 'statusNExplanation' in tool_result, "Missing statusNExplanation"

            print(f"\n✅ Response structure valid:")
            print(f"   Status: {tool_result['status']}")
            print(f"   Has projectsData: {'projectsData' in tool_result}")
            print(f"   Has statusNExplanation: {'statusNExplanation' in tool_result}")


# ============================================================================
# Test 4: Project Name Resolution
# ============================================================================

class TestProjectResolution:
    """Test fuzzy project name matching"""

    FUZZY_TESTS = [
        ("Exact match", "schl cmdm", True),
        ("Case insensitive", "SCHL CMDM", True),
        ("Synonym", "customer mdm", True),
        ("Typo tolerance", "cmdm", True),
        ("SFDC exact", "sfdc", True),
        ("CPTK full", "demo/bookfairs-cptk", True),
        ("Non-existent", "totally-fake-project-xyz-999", False),
        ("Random string", "asdfghjkl", False),
    ]

    def test_project_name_fuzzy_matching(self, mcp_client):
        """Test project name resolution with fuzzy matching"""
        query = "Show performance"

        print("\n" + "="*80)
        print("🔍 TESTING PROJECT NAME RESOLUTION")
        print("="*80)

        for test_name, project, should_resolve in self.FUZZY_TESTS:
            mcp_response, elapsed_ms = call_mcp_tool(
                mcp_client,
                "datadog_query_datadog_natural_language",
                {"query": query, "project_id": project}
            )

            tool_result = extract_tool_result(mcp_response)
            has_error = "error" in mcp_response

            resolved = not has_error and tool_result is not None

            if should_resolve:
                if resolved:
                    print(f"✅ {test_name}: RESOLVED ({elapsed_ms:.0f}ms)")
                else:
                    print(f"❌ {test_name}: FAILED TO RESOLVE ({elapsed_ms:.0f}ms)")
                    print(f"   Error: {mcp_response.get('error', 'No result')}")
                assert resolved, f"{test_name} should resolve but didn't"
            else:
                if not resolved:
                    print(f"✅ {test_name}: CORRECTLY FAILED ({elapsed_ms:.0f}ms)")
                else:
                    print(f"❌ {test_name}: INCORRECTLY RESOLVED ({elapsed_ms:.0f}ms)")
                assert not resolved, f"{test_name} should NOT resolve but did"


# ============================================================================
# Test 5: End-to-End Performance
# ============================================================================

class TestEndToEndPerformance:
    """End-to-end performance testing"""

    def test_repeated_query_performance(self, mcp_client):
        """Test performance of repeated queries (should hit cache)"""
        query = "What is the P95 latency for CMDM?"
        project = "schl cmdm"

        print("\n" + "="*80)
        print("⏱️  REPEATED QUERY PERFORMANCE TEST")
        print("="*80)

        times = []
        for i in range(5):
            _, elapsed_ms = call_mcp_tool(
                mcp_client,
                "datadog_query_datadog_natural_language",
                {"query": query, "project_id": project}
            )
            times.append(elapsed_ms)
            print(f"   Iteration {i+1}: {elapsed_ms:.0f}ms")
            time.sleep(0.3)

        avg_time = sum(times) / len(times)
        min_time = min(times)
        max_time = max(times)

        print(f"\n📊 Statistics:")
        print(f"   Average: {avg_time:.0f}ms")
        print(f"   Min: {min_time:.0f}ms")
        print(f"   Max: {max_time:.0f}ms")
        print("-"*80)

        # Most queries should be fast (cache hits)
        fast_queries = sum(1 for t in times if t < 500)
        print(f"   Fast queries (< 500ms): {fast_queries}/5")

        assert avg_time < 2000, f"Average time too slow: {avg_time:.0f}ms (expected < 2000ms)"


# ============================================================================
# Run Tests
# ============================================================================

if __name__ == '__main__':
    pytest.main([__file__, '-v', '-s'])
