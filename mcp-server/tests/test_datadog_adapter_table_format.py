#!/usr/bin/env python3
"""
Unit tests for Datadog adapter table formatting functionality.

Tests the _format_for_frontend_table() function that converts nested app metrics
to Qualys-style table format for frontend rendering.
"""

import pytest
import sys
from pathlib import Path

# Add src to path for imports
src_path = Path(__file__).parent.parent / "src"
sys.path.insert(0, str(src_path))

from api.datadog_adapter import _format_for_frontend_table


class TestFormatForFrontendTable:
    """Test suite for _format_for_frontend_table() function."""

    def test_empty_data(self):
        """Test handling of empty input data."""
        result = _format_for_frontend_table({})

        assert result == {"format": "table", "headers": [], "rows": []}
        assert result["format"] == "table"
        assert len(result["headers"]) == 0
        assert len(result["rows"]) == 0

    def test_single_app_with_apm_and_rum(self):
        """Test single app with both APM and RUM metrics."""
        app_metrics = {
            "CPTK API": {
                "app_identifier": "service:cptk-api",
                "status_color": "Green",
                "recorded_at": "2025-01-13T15:30:00Z",
                "apm": {"latency_ms": 245},
                "rum": {"page_load_ms": 1850, "page_latency_ms": 1200}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        assert result["format"] == "table"
        assert "Application" in result["headers"]
        assert "APM Latency (ms)" in result["headers"]
        assert "RUM Page Load (ms)" in result["headers"]
        assert "RUM Page Latency (ms)" in result["headers"]
        assert "Status" in result["headers"]

        assert len(result["rows"]) == 1
        row = result["rows"][0]
        assert row["Application"] == "CPTK API"
        assert row["App Identifier"] == "service:cptk-api"
        assert row["APM Latency (ms)"] == "245"
        assert row["RUM Page Load (ms)"] == "1850"
        assert row["RUM Page Latency (ms)"] == "1200"
        assert row["Status"] == "Green"
        assert row["Recorded At"] == "2025-01-13T15:30:00Z"

    def test_app_with_only_apm(self):
        """Test app with only APM metrics (no RUM monitoring)."""
        app_metrics = {
            "eWallet API": {
                "app_identifier": "service:ewallet-api",
                "status_color": "Yellow",
                "recorded_at": "2025-01-13T15:32:00Z",
                "apm": {"latency_ms": 3200}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        assert len(result["rows"]) == 1
        row = result["rows"][0]
        assert row["Application"] == "eWallet API"
        assert row["APM Latency (ms)"] == "3200"
        assert row["RUM Page Load (ms)"] == ""
        assert row["RUM Page Latency (ms)"] == ""
        assert row["Status"] == "Yellow"

    def test_app_with_only_rum(self):
        """Test app with only RUM metrics (no APM monitoring)."""
        app_metrics = {
            "CMDM Frontend": {
                "app_identifier": "123-456-789",
                "status_color": "Green",
                "recorded_at": "2025-01-13T15:35:00Z",
                "rum": {"page_load_ms": 1500, "page_latency_ms": 1100}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        assert len(result["rows"]) == 1
        row = result["rows"][0]
        assert row["Application"] == "CMDM Frontend"
        assert row["APM Latency (ms)"] == ""
        assert row["RUM Page Load (ms)"] == "1500"
        assert row["RUM Page Latency (ms)"] == "1100"
        assert row["Status"] == "Green"

    def test_app_with_null_rum_metrics(self):
        """Test app with partial RUM metrics (some null values)."""
        app_metrics = {
            "Test App": {
                "app_identifier": "test-app-id",
                "status_color": "Green",
                "recorded_at": "2025-01-13T15:40:00Z",
                "rum": {"page_load_ms": 1500, "page_latency_ms": None}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        assert len(result["rows"]) == 1
        row = result["rows"][0]
        assert row["RUM Page Load (ms)"] == "1500"
        assert row["RUM Page Latency (ms)"] == ""  # None converted to empty string

    def test_multiple_apps_uniform_structure(self):
        """Test multiple apps ensure all rows have uniform structure."""
        app_metrics = {
            "App1": {
                "app_identifier": "service:app1",
                "status_color": "Red",
                "recorded_at": "2025-01-13T15:45:00Z",
                "apm": {"latency_ms": 5000}
            },
            "App2": {
                "app_identifier": "service:app2",
                "status_color": "Green",
                "recorded_at": "2025-01-13T15:46:00Z",
                "apm": {"latency_ms": 200},
                "rum": {"page_load_ms": 1000, "page_latency_ms": 800}
            },
            "App3": {
                "app_identifier": "uuid-123",
                "status_color": "Yellow",
                "recorded_at": "2025-01-13T15:47:00Z",
                "rum": {"page_load_ms": 3000, "page_latency_ms": None}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        assert len(result["rows"]) == 3

        # Verify all rows have same keys (uniform structure)
        first_row_keys = set(result["rows"][0].keys())
        for row in result["rows"]:
            assert set(row.keys()) == first_row_keys

        # Verify headers match row keys
        assert set(result["headers"]) == first_row_keys

        # Verify empty string handling
        assert result["rows"][0]["RUM Page Load (ms)"] == ""  # App1 has no RUM
        assert result["rows"][1]["RUM Page Latency (ms)"] == "800"  # App2 has both
        assert result["rows"][2]["APM Latency (ms)"] == ""  # App3 has no APM

    def test_missing_optional_fields(self):
        """Test handling of missing optional fields (app_identifier, recorded_at)."""
        app_metrics = {
            "Unknown App": {
                "status_color": "Unknown",
                "apm": {"latency_ms": 1000}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        assert len(result["rows"]) == 1
        row = result["rows"][0]
        assert row["Application"] == "Unknown App"
        assert row["App Identifier"] == ""
        assert row["Recorded At"] == ""
        assert row["Status"] == "Unknown"
        assert row["APM Latency (ms)"] == "1000"

    def test_zero_value_handling(self):
        """Test that zero values are converted to '0' string, not empty string."""
        app_metrics = {
            "Zero Latency App": {
                "app_identifier": "test-zero",
                "status_color": "Green",
                "recorded_at": "2025-01-13T16:00:00Z",
                "apm": {"latency_ms": 0},
                "rum": {"page_load_ms": 0, "page_latency_ms": 0}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        assert len(result["rows"]) == 1
        row = result["rows"][0]
        assert row["APM Latency (ms)"] == "0"
        assert row["RUM Page Load (ms)"] == "0"
        assert row["RUM Page Latency (ms)"] == "0"

    def test_header_order_consistency(self):
        """Test that headers are extracted from first row and remain consistent."""
        app_metrics = {
            "App1": {
                "app_identifier": "id1",
                "status_color": "Green",
                "recorded_at": "2025-01-13T16:05:00Z",
                "apm": {"latency_ms": 100}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        # Headers should be extracted from first row
        expected_headers = list(result["rows"][0].keys())
        assert result["headers"] == expected_headers

    def test_special_characters_in_app_name(self):
        """Test handling of special characters in application names."""
        app_metrics = {
            "App-With-Dashes & Special/Characters": {
                "app_identifier": "special-app",
                "status_color": "Green",
                "recorded_at": "2025-01-13T16:10:00Z",
                "apm": {"latency_ms": 300}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        assert len(result["rows"]) == 1
        row = result["rows"][0]
        assert row["Application"] == "App-With-Dashes & Special/Characters"

    def test_large_latency_values(self):
        """Test handling of large latency values (e.g., 10000+ ms)."""
        app_metrics = {
            "Slow App": {
                "app_identifier": "slow-app",
                "status_color": "Red",
                "recorded_at": "2025-01-13T16:15:00Z",
                "apm": {"latency_ms": 15000},
                "rum": {"page_load_ms": 20000, "page_latency_ms": 18000}
            }
        }

        result = _format_for_frontend_table(app_metrics)

        assert len(result["rows"]) == 1
        row = result["rows"][0]
        assert row["APM Latency (ms)"] == "15000"
        assert row["RUM Page Load (ms)"] == "20000"
        assert row["RUM Page Latency (ms)"] == "18000"


if __name__ == "__main__":
    """
    Run tests directly with pytest.

    Usage:
        python test_datadog_adapter_table_format.py
        pytest test_datadog_adapter_table_format.py -v
    """
    pytest.main([__file__, "-v", "--tb=short"])
