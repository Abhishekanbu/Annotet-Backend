"""
StatusPage Configuration - Uptime Thresholds

Following the established pattern in datadog_config.py and snyk_config.py.
"""

# ============================================================================
# Uptime Thresholds (Color Coding)
# ============================================================================
# These thresholds determine status colors based on uptime percentage.
#
# Industry Standard SLA Reference (30-day period = 720 hours):
# - 99.9% uptime = max 43 minutes downtime
# - 99.5% uptime = max 3.6 hours downtime
# - 99.0% uptime = max 7.2 hours downtime
# - 95.0% uptime = max 36 hours downtime
#
# Our Thresholds:
# - Green (Excellent): >= 99.5% (less than 3.6 hours downtime/month)
# - Yellow (Acceptable): 99.0% - 99.49% (3.6-7.2 hours downtime/month)
# - Red (Critical): < 99.0% (more than 7.2 hours downtime/month)

UPTIME_THRESHOLD_GREEN = 99.5   # >= 99.5% = Green (Excellent)
UPTIME_THRESHOLD_YELLOW = 99.0  # >= 99.0% = Yellow (Acceptable)
# Below 99.0% = Red (Critical)


def get_uptime_status(uptime_percentage: float) -> dict:
    """
    Determine status color based on uptime percentage.

    Args:
        uptime_percentage: Calculated uptime (0-100)

    Returns:
        dict with 'status' (Red/Yellow/Green) and 'explanation'
    """
    if uptime_percentage is None:
        return {"status": "Unknown", "explanation": "No uptime data available"}

    if uptime_percentage >= UPTIME_THRESHOLD_GREEN:
        return {
            "status": "Green",
            "explanation": f"Excellent: {uptime_percentage:.2f}% uptime meets SLA"
        }
    elif uptime_percentage >= UPTIME_THRESHOLD_YELLOW:
        return {
            "status": "Yellow",
            "explanation": f"Acceptable: {uptime_percentage:.2f}% uptime, monitor closely"
        }
    else:
        return {
            "status": "Red",
            "explanation": f"Critical: {uptime_percentage:.2f}% uptime below acceptable threshold"
        }
