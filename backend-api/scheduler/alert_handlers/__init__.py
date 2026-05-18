"""
alert_handlers/__init__.py
AnnoPulse — Handler package exports
"""

from .count_where import CountWhereHandler
from .simple_column import SimpleColumnHandler
from .time_age import TimeAgeHandler
from .vuln_count import VulnCountHandler
from .vuln_trend import VulnTrendHandler

HANDLER_REGISTRY: dict = {
    "simple_column": SimpleColumnHandler,
    "count_where":   CountWhereHandler,
    "time_age":      TimeAgeHandler,
    "vuln_count":    VulnCountHandler,
    "vuln_trend":    VulnTrendHandler,
}

__all__ = [
    "HANDLER_REGISTRY",
    "SimpleColumnHandler",
    "CountWhereHandler",
    "TimeAgeHandler",
    "VulnCountHandler",
    "VulnTrendHandler",
]
