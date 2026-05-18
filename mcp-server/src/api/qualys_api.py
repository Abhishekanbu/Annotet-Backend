# simplified api without location/owner with full debug logging3
import logging
import psycopg2
from psycopg2.extras import RealDictCursor
from api.schema import APIResponseModel
from api.base_sql_agent.database import DatabaseClient  # ✅ Added for connection pooling
from dotenv import load_dotenv
import os
import time
import uuid
import re
from typing import List, Dict, Tuple, Optional
from datetime import timedelta
from api.schema import StatusNExplanation
from helper_methods import safe_int


# ------------------------------
# Load environment variables
# ------------------------------
load_dotenv()

# ------------------------------
# Logging Setup
# ------------------------------
logger = logging.getLogger("qualys_api")
logger.setLevel(logging.DEBUG)  # full debug logging

if not logger.handlers:
    file_handler = logging.FileHandler("qualys_api.log", mode="a", encoding="utf-8")
    console_handler = logging.StreamHandler()
    formatter = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")
    file_handler.setFormatter(formatter)
    console_handler.setFormatter(formatter)
    logger.addHandler(file_handler)
    logger.addHandler(console_handler)


# ------------------------------
# DB Connection via Shared Pool
# ------------------------------
# NOTE: Using DatabaseClient.from_pool() instead of direct psycopg2.connect()
# Pool provides: ~50ms connection (vs 2-5s), automatic retry logic, connection validation
# Pool initialized in app.py with min=5, max=25 connections
# See: api/db_pool.py and api/base_sql_agent/database.py


# ------------------------------
# Helper: Log queries (with mogrify)
# ------------------------------
def log_query(user_question: str, query: str, params: list,
              elapsed_time: float = None, trace_id: str = None,
              rows=None, cur=None):
    prefix = f"[Trace {trace_id}] " if trace_id else ""
    logger.info(prefix + "User Question: %s", user_question)

    if cur is not None:
        try:
            full_sql = cur.mogrify(query, tuple(params)).decode("utf-8")
            logger.info(prefix + "SQL Full Executed: %s", full_sql)
        except Exception as e:
            logger.warning(prefix + "Could not mogrify query: %s", e)
            logger.info(prefix + "SQL Executed (template): %s", query)
            logger.info(prefix + "Params: %s", params)
    else:
        logger.info(prefix + "SQL Executed (template): %s", query)
        logger.info(prefix + "Params: %s", params)

    if elapsed_time is not None:
        logger.info(prefix + "Query Execution Time: %.3f seconds", elapsed_time)
    if rows is not None:
        logger.debug(prefix + "Rows returned: %d", len(rows))
        if rows:
            logger.debug(prefix + "First row sample: %s", rows[0])


# ------------------------------
# Normalization helpers
# ------------------------------
def normalize_server_types(server_types):
    logger.debug("Normalizing server_types=%s", server_types)
    if not server_types:
        return None
    mapping = {
        "windows": "Windows Server", "linux": "Linux Server",
        "aix": "AIX Server", "ip switch": "IP Switch",
        "application": "Application", "citrix netscaler": "Citrix Netscaler",
        "esx": "ESX Server", "ip firewall": "IP Firewall",
        "ip router": "IP Router", "network gear": "Network Gear",
        "os/x": "OS/X Server", "printer": "Printer",
        "server": "Server", "ups": "UPS",
        "vmware vcenter": "VMware vCenter Server Object",
        "wap": "Wireless Access Point",
        "wireless access point": "Wireless Access Point",
        "wireless": "Wireless Access Point",
        # Virtual platforms (encoded in vulnerability_type, not server_type)
        "hadoop": "Hadoop", "hadoop server": "Hadoop", "hadoop cluster": "Hadoop",
        "appliance": "Appliance", "linux appliance": "Appliance",
        "ms sql": "Windows - MS SQL", "mssql": "Windows - MS SQL",
        "windows - ms sql": "Windows - MS SQL", "microsoft sql": "Windows - MS SQL",
        "esxi/vcenter": "ESXi/VCenter", "esxi": "ESXi/VCenter", "vcenter": "ESXi/VCenter",
    }
    normalized = [mapping.get(st.lower().strip(), st) for st in
                  (server_types if isinstance(server_types, list) else [server_types])]
    logger.debug("Normalized server_types=%s", normalized)
    return normalized if len(normalized) > 1 else normalized[0]


def normalize_severities(severities):
    logger.debug("Normalizing severities=%s", severities)
    if not severities:
        return None
    mapping = {
        "none": "1 - None", "low": "2 - Low",
        "medium": "3 - Medium", "high": "4 - High",
        "critical": "5 - Critical",
    }
    normalized = [mapping.get(sev.lower().strip(), sev) for sev in
                  (severities if isinstance(severities, list) else [severities])]
    logger.debug("Normalized severities=%s", normalized)
    return normalized if len(normalized) > 1 else normalized[0]


def normalize_statuses(statuses):
    logger.debug("Normalizing statuses=%s", statuses)
    if not statuses:
        return None  # ✅ Fixed: Return None to use default IN ('Active', 'New', 'Re-Opened') in query

    mapping = {
        "active": "Active",
        "open": "Active",        # synonym
        "fixed": "Fixed",
        "resolved": "Fixed",     # synonym
        "closed": "Fixed",       # synonym
        "new": "New",
        "reopened": "Re-Opened",
        "re-opened": "Re-Opened" # synonym
    }

    if isinstance(statuses, list):
        normalized = [mapping.get(s.lower().strip(), s) for s in statuses]
    else:
        normalized = mapping.get(str(statuses).lower().strip(), statuses)

    logger.debug("Normalized statuses=%s", normalized)
    return normalized if isinstance(normalized, list) and len(normalized) > 1 else normalized


def normalize_sources(sources):
    logger.debug("Normalizing sources=%s", sources)
    if not sources:
        return None
    mapping = {
        "qualys_vmdr": "QUALYS_VMDR",
        "qualys_was": "QUALYS_WAS",
        "wiz": "WIZ"
    }
    normalized = [mapping.get(src.lower().strip(), src) for src in
                  (sources if isinstance(sources, list) else [sources])]
    logger.debug("Normalized sources=%s", normalized)
    return normalized if len(normalized) > 1 else normalized[0]


def normalize_interval(lookback_period: str | None) -> str | None:
    """
    Normalize shorthand intervals (e.g. '6m', '3d', '2w', '1y')
    into PostgreSQL-compatible full forms ('6 months', '3 days', etc.).
    """
    if not lookback_period:
        return "180 days"  # ✅ Return default instead of None to avoid NULL::interval in SQL

    mapping = {
        "m": "months",
        "d": "days",
        "w": "weeks",
        "y": "years"
    }

    lookback_period = lookback_period.strip().lower()

    match = re.fullmatch(r"(\d+)([mdwy])", lookback_period)
    if match:
        num, unit = match.groups()
        return f"{num} {mapping[unit]}"

    return lookback_period


# ------------------------------
# Project Validation Utility
# ------------------------------
def _validate_configuration_item_exists(config_item: str | None) -> Tuple[bool, Optional[str]]:
    """
    Check if configuration_item exists in Qualys vulnerability data.

    Args:
        config_item: Configuration item name to validate

    Returns:
        Tuple of (exists: bool, error_message: Optional[str])

    Examples:
        >>> _validate_configuration_item_exists("Teachables")
        (True, None)

        >>> _validate_configuration_item_exists("NonexistentProject")
        (False, "Configuration item 'NonexistentProject' not found...")
    """
    if not config_item:
        return True, None  # No validation for global queries

    try:
        pool = DatabaseClient.from_pool()
        sql = """
            SELECT COUNT(*) as count
            FROM vulnerability_findings
            WHERE configuration_item = %s
              AND source LIKE 'QUALYS%%'
            LIMIT 1;
        """

        rows, _ = pool.execute_query(sql, (config_item,), timeout_seconds=5)
        count = rows[0]['count'] if rows else 0

        if count == 0:
            error_msg = (
                f"Configuration item '{config_item}' not found in Qualys vulnerability data. "
                "Please verify the project name or check if Qualys scanning is enabled for this asset."
            )
            return False, error_msg

        return True, None

    except Exception as e:
        logger.warning(f"Project validation query failed: {e}")
        # Don't fail main query if validation fails
        return True, None


def _format_for_frontend_table(records: List[Dict]):
    """
    Converts a list of dictionaries into a structured format for a frontend table.
    Ensures vulnerability count columns always show 0 instead of blank,
    but does not overwrite text fields like HostingLocation.
    """
    if not records:
        return {"headers": [], "rows": []}

    headers = list(records[0].keys())

    count_columns = {"<60 days", "60-90 days", ">90 days"}  # ✅ only these get forced

    rows = []
    for record in records:
        row = {}
        for k, v in record.items():
            if k in count_columns:
                # Force counts to always show "0"
                if v is None or v == 0:
                    row[k] = "0"
                else:
                    row[k] = str(v)
            else:
                # Leave other fields as-is (location, severity, etc.)
                row[k] = v if v is not None else ""
        rows.append(row)

    return {"format": "table", "headers": headers, "rows": rows}

def _build_rollup_rows(rows: List[Dict]) -> List[Dict]:
    """
    Build dimensional rollup rows from raw snapshot rows.
    These go at the TOP of projectsData so the LLM always sees them
    (client truncates to 300 but rollups are in first ~17 positions).

    Returns list of rollup rows. Pattern: exactly ONE dimension has an
    actual value, all others = "ALL".
    """
    by_vuln_cat = {}   # VulnCategory → accumulators
    by_hosted = {}     # HostedAt → accumulators
    by_source = {}     # Source → accumulators
    by_stype = {}      # ServerType → accumulators

    for r in rows:
        lt60 = safe_int(r.get("<60 days", 0))
        d6090 = safe_int(r.get("60-90 days", 0))
        gt90 = safe_int(r.get(">90 days", 0))
        opn = safe_int(r.get("OpenVulns", 0))
        fix = safe_int(r.get("FixedVulns", 0))

        for dim_dict, key_field in [
            (by_vuln_cat, "VulnCategory"),
            (by_hosted, "HostedAt"),
            (by_source, "Source"),
            (by_stype, "ServerType"),
        ]:
            k = str(r.get(key_field, "Unknown"))
            if k not in dim_dict:
                dim_dict[k] = {"<60 days": 0, "60-90 days": 0, ">90 days": 0, "OpenVulns": 0, "FixedVulns": 0}
            dim_dict[k]["<60 days"] += lt60
            dim_dict[k]["60-90 days"] += d6090
            dim_dict[k][">90 days"] += gt90
            dim_dict[k]["OpenVulns"] += opn
            dim_dict[k]["FixedVulns"] += fix

    rollups = []
    base = {"Source": "ALL", "ServerType": "ALL", "Severity": "ALL", "HostedAt": "ALL", "VulnCategory": "ALL"}

    # Tier 1: VulnCategory (NON-OS, OS, Others)
    for vc in sorted(by_vuln_cat, key=lambda x: by_vuln_cat[x]["OpenVulns"], reverse=True):
        rollups.append({**base, "VulnCategory": vc, **{k: str(v) for k, v in by_vuln_cat[vc].items()}})

    # Tier 2: HostedAt (AWS, OnPrem, Oracle, ...)
    for ha in sorted(by_hosted, key=lambda x: by_hosted[x]["OpenVulns"], reverse=True):
        rollups.append({**base, "HostedAt": ha, **{k: str(v) for k, v in by_hosted[ha].items()}})

    # Tier 2b: Source (WIZ, QUALYS_VMDR, QUALYS_WAS)
    for src in sorted(by_source, key=lambda x: by_source[x]["OpenVulns"], reverse=True):
        rollups.append({**base, "Source": src, **{k: str(v) for k, v in by_source[src].items()}})

    # Tier 2c: ServerType (top 5 by open vulns)
    top_stypes = sorted(by_stype, key=lambda x: by_stype[x]["OpenVulns"], reverse=True)[:5]
    for st in top_stypes:
        rollups.append({**base, "ServerType": st, **{k: str(v) for k, v in by_stype[st].items()}})

    return rollups


def _aggregate_snapshot_rows(rows: List[Dict]) -> Dict:
    """Aggregate raw snapshot rows into summary dict for issueCount."""
    total_open = 0
    total_fixed = 0
    by_severity = {"critical": 0, "high": 0, "medium": 0, "low": 0, "none": 0}
    by_age = {"lt60_days": 0, "60_90_days": 0, "gt90_days": 0}
    by_source = {}
    by_server_type = {}
    by_hosted_at = {}
    by_vuln_category = {}
    critical_90plus = 0
    high_90plus = 0

    for r in rows:
        open_v = safe_int(r.get("OpenVulns", 0))
        fixed_v = safe_int(r.get("FixedVulns", 0))
        lt60 = safe_int(r.get("<60 days", 0))
        d60_90 = safe_int(r.get("60-90 days", 0))
        gt90 = safe_int(r.get(">90 days", 0))

        total_open += open_v
        total_fixed += fixed_v
        by_age["lt60_days"] += lt60
        by_age["60_90_days"] += d60_90
        by_age["gt90_days"] += gt90

        sev_raw = str(r.get("Severity", "")).lower()
        if "critical" in sev_raw:
            by_severity["critical"] += open_v
            critical_90plus += gt90
        elif "high" in sev_raw:
            by_severity["high"] += open_v
            high_90plus += gt90
        elif "medium" in sev_raw:
            by_severity["medium"] += open_v
        elif "low" in sev_raw:
            by_severity["low"] += open_v
        else:
            by_severity["none"] += open_v

        src = str(r.get("Source", "Unknown"))
        by_source[src] = by_source.get(src, 0) + open_v

        st = str(r.get("ServerType", "Unknown"))
        by_server_type[st] = by_server_type.get(st, 0) + open_v

        ha = str(r.get("HostedAt", "Unknown"))
        by_hosted_at[ha] = by_hosted_at.get(ha, 0) + open_v

        vc = str(r.get("VulnCategory", "Unknown"))
        by_vuln_category[vc] = by_vuln_category.get(vc, 0) + open_v

    return {
        "total_open": total_open,
        "total_fixed": total_fixed,
        "by_severity": by_severity,
        "by_age": by_age,
        "by_source": by_source,
        "by_server_type": by_server_type,
        "by_hosted_at": by_hosted_at,
        "by_vuln_category": by_vuln_category,
        "critical_90plus": critical_90plus,
        "high_90plus": high_90plus,
    }


def _aggregate_instances_rows(rows: List[Dict]) -> Dict:
    """Aggregate instances mode rows into summary dict."""
    total_instances = len(rows)
    total_risk_score = 0
    total_critical_90plus = 0
    total_high_90plus = 0
    total_critical = 0
    total_high = 0
    by_server_type = {}
    by_hosted_at = {}
    top_risk_instance = {"name": None, "score": 0}

    for r in rows:
        risk = safe_int(r.get("RiskScore", 0))
        c90 = safe_int(r.get("Critical90plus", 0))
        h90 = safe_int(r.get("High90plus", 0))
        tc = safe_int(r.get("TotalCritical", 0))
        th = safe_int(r.get("TotalHigh", 0))

        total_risk_score += risk
        total_critical_90plus += c90
        total_high_90plus += h90
        total_critical += tc
        total_high += th

        if risk > top_risk_instance["score"]:
            top_risk_instance = {"name": str(r.get("InstanceName", "")), "score": risk}

        st = str(r.get("ServerType", "Unknown"))
        if st not in by_server_type:
            by_server_type[st] = {"count": 0, "risk_score": 0}
        by_server_type[st]["count"] += 1
        by_server_type[st]["risk_score"] += risk

        ha = str(r.get("HostedAt", "Unknown"))
        if ha not in by_hosted_at:
            by_hosted_at[ha] = {"count": 0, "risk_score": 0}
        by_hosted_at[ha]["count"] += 1
        by_hosted_at[ha]["risk_score"] += risk

    return {
        "total_instances": total_instances,
        "total_risk_score": total_risk_score,
        "total_critical_90plus": total_critical_90plus,
        "total_high_90plus": total_high_90plus,
        "total_critical": total_critical,
        "total_high": total_high,
        "by_server_type": by_server_type,
        "by_hosted_at": by_hosted_at,
        "top_risk_instance": top_risk_instance,
    }


def _aggregate_trends_rows(historical: List[Dict], compare_dim: str = None) -> Dict:
    """Aggregate trends mode rows into summary dict."""
    total_discovered = 0
    total_fixed = 0

    for r in historical:
        total_discovered += safe_int(r.get("discovered_count", 0))
        total_fixed += safe_int(r.get("fixed_count", 0))

    net_change = total_discovered - total_fixed

    # Get latest and earliest net_open
    latest_net_open = 0
    earliest_net_open = 0
    if historical:
        earliest_net_open = safe_int(historical[0].get("net_open", 0))
        latest_net_open = safe_int(historical[-1].get("net_open", 0))

    periods_count = len(set(r.get("period") for r in historical)) if historical else 0

    result = {
        "total_discovered": total_discovered,
        "total_fixed": total_fixed,
        "net_change": net_change,
        "latest_net_open": latest_net_open,
        "earliest_net_open": earliest_net_open,
        "periods_count": periods_count,
    }

    if compare_dim and historical:
        per_dimension = {}
        for r in historical:
            dim_val = str(r.get(compare_dim, "Unknown"))
            if dim_val not in per_dimension:
                per_dimension[dim_val] = {"total_discovered": 0, "total_fixed": 0, "latest_net_open": 0}
            per_dimension[dim_val]["total_discovered"] += safe_int(r.get("discovered_count", 0))
            per_dimension[dim_val]["total_fixed"] += safe_int(r.get("fixed_count", 0))
            per_dimension[dim_val]["latest_net_open"] = safe_int(r.get("net_open", 0))
        result["per_dimension"] = per_dimension

    return result


def normalize_hosting_location(location: str) -> str:
    """
    Normalize HostingLocation into fixed buckets:
    - OnPrem (all US-based branches/warehouses/sites)
    - AWS
    - Oracle Cloud
    - Ashburn
    - Canada
    - Otherwise return the actual location (for true International sites)
    """
    if not location or str(location).strip().lower() in ["na", "nan"]:
        return "OnPrem"

    loc = str(location).strip().lower()

    # ✅ On-prem vCenter values (JSONB hosted_at values from vulnerability_findings)
    if loc in ("on-prem", "jcvcenter01") or loc.startswith("jcvcenter01."):
        return "OnPrem"

    # ✅ AWS detection
    aws_region_pattern = re.compile(r"^(us|ap|eu|sa|ca|me|af)-[a-z]+-\d+[a-z]?$")
    if aws_region_pattern.match(loc) or loc == "aws":
        return "AWS"

    # ✅ Oracle Cloud
    if "oracle cloud" in loc:
        return "Oracle Cloud"

    # ✅ Ashburn group
    if "ashburn" in loc or "equnix" in loc or "equinix" in loc or "da11" in loc:
        return "Ashburn"

    # ✅ Canada group
    canada_set = {
        "canada", "brampton", "surrey", "aurora", "moncton",
        "hillmount", "brockville", "king", "xca", "ab2",
        "bc1", "sk1", "on1", "on3", "on5", "on6", "nb1", "bloor st canada", "bf-midrange canada"
    }
    if any(x in loc for x in canada_set):
        return "Canada"

    # ✅ OnPrem group (ALL US LOCATIONS from your list)
    onprem_set = {
        # Missouri
        "jefferson city", "mo1", "mo2", "mo6", "mo8", "algoa", "neosho", "columbia", 
        # Tennessee
        "nashville", "la vergne", "tennessee",
        # New York
        "ny1", "ny2", "ny8", "ny11", "syosset", "syracuse", "broadway", "new york",
        # Texas
        "houston", "tx4", "tx6", "tx7", "tx8", "san antonio", "arlington", "edinburg", "schertz", "dallas", "mcallen",
        # Georgia
        "atlanta", "bf-atlanta",
        # Ohio
        "west chester", "cinn", "oh2", "cleveland",
        # Illinois
        "il1", "il2", "roselle", "hoffman estates", "midwest region",
        # Florida
        "fl1", "fl6", "fl9", "sanford", "lake mary", "pompano", "orlando",
        # Arizona / NM
        "phoenix", "az1", "tempe", "nm1", "albuquerque",
        # Colorado
        "denver", "co2", "aurora",
        # Nevada
        "nv1", "las vegas",
        # Minnesota
        "minneapolis", "brooklyn park", "mn2",
        # Pennsylvania
        "pa3", "pa4", "munhall", "allentown", "easton",
        # Massachusetts
        "clinton", "clinton, massachusetts", 
        # Wisconsin
        "milwaukee", "wi1", "brookfield",
        # Indiana
        "indianapolis",
        # Maryland
        "md2", "odenton",
        # Oklahoma
        "ok1", "oklahoma city",
        # Hawaii
        "aiea", "hawaii", "hi1",
        # Alabama
        "al1", "birmingham",
        # Nebraska
        "ne1", "omaha",
        # Vermont
        "vt1", "burlington", "williston",
        # Connecticut
        "norwalk", "westonwood",
        # New Jersey
        "newark", "80 park plaza",
        # Other US named sites
        "bookfairs", "demo inc", "warwick", "west columbia", "lake mary-050", "lake mary-fl", "deep_park", "bellworks"
    }
    if any(x in loc for x in onprem_set):
        return "OnPrem"

    # ✅ Everything else → keep original (International sites show real name)
    return location





def compute_qualys_status(records: List[Dict], app_name: str = "Qualys") -> List[StatusNExplanation]:
    """
    Determine vulnerability age status for Qualys:
    - Red: >90 days OR zero-day vulnerabilities
    - Yellow: some 60–90 days but no Red
    - Green: all <60 days and no zero-day
    """
    # Use shared safe_int from helper_methods (handles NaN/Infinity)
    if not records:
        return [StatusNExplanation(
            status="Green",
            explanation=f"{app_name}: No vulnerabilities found."
        )]

    has_zero_day = any(safe_int(r.get("0 days", 0)) > 0 for r in records if "0 days" in r)
    has_over_90  = any(safe_int(r.get(">90 days", 0)) > 0 for r in records if ">90 days" in r)
    has_60_90    = any(safe_int(r.get("60-90 days", 0)) > 0 for r in records if "60-90 days" in r)

    if has_zero_day or has_over_90:
        return [StatusNExplanation(
            status="Red",
            explanation=f"{app_name}: Critical! Vulnerabilities include zero-day or >90 day old issues."
        )]
    elif has_60_90:
        return [StatusNExplanation(
            status="Yellow",
            explanation=f"{app_name}: Warning. Some vulnerabilities are between 60–90 days old."
        )]
    else:
        return [StatusNExplanation(
            status="Green",
            explanation=f"{app_name}: Healthy posture. All vulnerabilities are <60 days old and no zero-day issues."
        )]


def _compute_qualys_group_status(records: List[Dict]) -> tuple:
    """
    Compute status based on vulnerability severity in grouped data.
    CORRECTED thresholds: ANY critical = Red, ANY high = Yellow
    """
    # Handle empty records case
    if not records:
        return 'Yellow', "No vulnerability data found for specified criteria"

    critical_count = 0
    high_count = 0
    total_vulns = 0

    for r in records:
        count = safe_int(r.get('vuln_count', 0))
        total_vulns += count

        # Use mutually exclusive logic to prevent double-counting:
        # If explicit count columns exist, use them; otherwise use severity matching
        has_explicit_counts = 'critical_count' in r or 'high_count' in r
        if has_explicit_counts:
            critical_count += safe_int(r.get('critical_count', 0))
            high_count += safe_int(r.get('high_count', 0))
        else:
            # Check severity field or column names
            severity = str(r.get('severity', r.get('group_value', r.get('Severity', '')))).lower()
            if 'critical' in severity:
                critical_count += count
            elif 'high' in severity:
                high_count += count

    # Apply CORRECT thresholds: ANY critical = Red, ANY high = Yellow
    if critical_count > 0:
        status = 'Red'
        explanation = f"Critical vulnerability exposure: {critical_count} critical vulnerabilities found across {total_vulns} total"
    elif high_count > 0:
        status = 'Yellow'
        explanation = f"High severity vulnerabilities present: {high_count} high severity across {total_vulns} total vulnerabilities"
    else:
        status = 'Green'
        explanation = f"No critical or high vulnerabilities: {total_vulns} total (medium/low only)"

    return status, explanation


def _compute_vuln_summary_status(records: List[Dict]) -> tuple:
    """
    Compute status based on open vulnerability counts by severity.
    CORRECTED thresholds: ANY critical OPEN = Red, ANY high OPEN = Yellow
    """
    critical_open = 0
    high_open = 0
    total_open = 0
    total_fixed = 0

    for r in records:
        severity = str(r.get('Severity', r.get('severity', ''))).lower()
        open_count = safe_int(r.get('OpenVulns', r.get('open_count', r.get('active_count', 0))))
        fixed_count = safe_int(r.get('FixedVulns', r.get('fixed_count', 0)))

        total_open += open_count
        total_fixed += fixed_count

        if 'critical' in severity:
            critical_open += open_count
        elif 'high' in severity:
            high_open += open_count

    # Apply CORRECT thresholds: ANY critical OPEN = Red
    if critical_open > 0:
        status = 'Red'
        explanation = f"Critical vulnerabilities open: {critical_open} critical, {high_open} high. Total: {total_open} open, {total_fixed} fixed"
    elif high_open > 0:
        status = 'Yellow'
        explanation = f"High vulnerabilities open: {high_open} high severity. Total: {total_open} open, {total_fixed} fixed"
    else:
        status = 'Green'
        explanation = f"No critical or high vulnerabilities open. Total: {total_open} open, {total_fixed} fixed"

    return status, explanation


def _compute_supportability_status(records: List[Dict]) -> tuple:
    """
    Compute status based on asset support lifecycle.
    ANY out-of-support = Red (like ANY critical vulnerability)
    """
    # Handle empty records case
    if not records:
        return 'Yellow', "No asset supportability data available"

    out_of_support = 0
    near_expiry = 0
    total_assets = 0

    for r in records:
        count = safe_int(r.get('asset_count', r.get('count', 0)))  # Default to 0, not 1
        total_assets += count

        status_val = str(r.get('support_bucket', r.get('supportability_status', r.get('support_status', '')))).lower()

        # Use exact matching for known out-of-support values to avoid false positives
        # (e.g., 'end' in 'extended' would incorrectly match)
        out_of_support_values = ['outofsupport', 'out of support', 'unsupported', 'end of life', 'eol', 'expired']
        if any(status_val == v or status_val.startswith(v) for v in out_of_support_values):
            out_of_support += count
        elif '90' in status_val or 'expir' in status_val or 'ending' in status_val or '<90' in status_val:
            near_expiry += count

    # ANY out-of-support = Red (like ANY critical vulnerability)
    if out_of_support > 0:
        status = 'Red'
        explanation = f"Out-of-support assets detected: {out_of_support} assets running unsupported OS - immediate upgrade required"
    elif near_expiry > 0:
        status = 'Yellow'
        explanation = f"Assets approaching end-of-support: {near_expiry} assets expiring within 90 days"
    else:
        status = 'Green'
        explanation = f"All {total_assets} assets running supported OS versions"

    return status, explanation


def _compute_trend_status(records: List[Dict]) -> tuple:
    """
    Compute status based on vulnerability trend direction.
    Increasing trend = bad, Decreasing trend = good
    """
    if len(records) < 2:
        period_word = "period" if len(records) == 1 else "periods"
        return 'Yellow', f"Insufficient data for trend analysis ({len(records)} {period_word})"

    # Get first and last period values
    first_discovered = safe_int(records[0].get('discovered_count', records[0].get('new_count', 0)))
    last_discovered = safe_int(records[-1].get('discovered_count', records[-1].get('new_count', 0)))

    # Calculate trend
    if first_discovered > 0:
        change_pct = ((last_discovered - first_discovered) / first_discovered) * 100
    else:
        change_pct = 100 if last_discovered > 0 else 0

    # Trend thresholds
    if change_pct > 20:  # Significant increase
        status = 'Red'
        explanation = f"Vulnerability discovery increasing: {change_pct:.0f}% growth ({first_discovered} → {last_discovered})"
    elif change_pct > 0:  # Slight increase
        status = 'Yellow'
        explanation = f"Vulnerability trend slightly up: {change_pct:.0f}% increase ({first_discovered} → {last_discovered})"
    else:  # Decreasing or stable
        status = 'Green'
        explanation = f"Positive trend: Vulnerabilities decreasing {abs(change_pct):.0f}% ({first_discovered} → {last_discovered})"

    return status, explanation


def _compute_cumulative_status(records: List[Dict]) -> tuple:
    """
    Compute status based on cumulative vulnerability backlog.
    Growing backlog = bad, Shrinking backlog = good
    """
    if len(records) < 2:
        point_word = "data point" if len(records) == 1 else "data points"
        return 'Yellow', f"Insufficient data ({len(records)} {point_word})"

    start_val = safe_int(records[0].get('cumulative_open', records[0].get('open_count', records[0].get('net_open', 0))))
    end_val = safe_int(records[-1].get('cumulative_open', records[-1].get('open_count', records[-1].get('net_open', 0))))

    if start_val > 0:
        change_pct = ((end_val - start_val) / start_val) * 100
    else:
        change_pct = 100 if end_val > 0 else 0

    # Growing backlog = bad
    if change_pct > 10:
        status = 'Red'
        explanation = f"Vulnerability backlog growing: {change_pct:.0f}% increase ({start_val} → {end_val} open)"
    elif change_pct > 0:
        status = 'Yellow'
        explanation = f"Backlog slightly increasing: {change_pct:.0f}% change ({start_val} → {end_val} open)"
    else:
        status = 'Green'
        explanation = f"Backlog shrinking: {abs(change_pct):.0f}% decrease ({start_val} → {end_val} open)"

    return status, explanation


def _compute_informational_status(records: List[Dict], metric_name: str) -> tuple:
    """
    Simple status for informational queries (CMDB assets, weighted footprint, forecast).
    """
    if records and len(records) > 0:
        status = 'Green'
        explanation = f"{metric_name} data retrieved: {len(records)} records"
    else:
        status = 'Yellow'
        explanation = f"No {metric_name.lower()} data found for specified criteria"

    return status, explanation


def _format_for_frontend_chart(
    records: List[Dict],
    x_key: str = "period",
    y_keys: List[str] = None,
    chart_type: str = "line"
):
    """
    Converts query results into a chart-ready format.
    Example output for a line chart:
    {
        "format": "chart",
        "chartType": "line",
        "xKey": "period",
        "yKeys": ["discovered_count"],
        "data": [
            {"period": "2025-01-01", "discovered_count": 10},
            {"period": "2025-02-01", "discovered_count": 15}
        ]
    }
    """
    if not records:
        return {"format": "chart", "chartType": chart_type, "xKey": x_key, "yKeys": y_keys or [], "data": []}

    if not y_keys:
        y_keys = [k for k in records[0].keys() if k != x_key]

    return {
        "format": "chart",
        "chartType": chart_type,
        "xKey": x_key,
        "yKeys": y_keys,
        "data": records
    }




# ------------------------------
# Vulnerabilities - Get Records (with AWS normalization)
# ------------------------------
# ------------------------------
# Vulnerabilities - Get Records (with AWS filter support)
# ------------------------------
def get_vulnerabilities_impl(
    raw_query: str = None,
    server_types: list[str] = None,
    severities: list[str] = None,
    statuses: list[str] = None,
    sources: list[str] = None,
    hosting_locations: list[str] = None,
    lookback_period: str = None,
    install_status: str = "Installed",
    vulnerability_types: list[str] = None,  # ✅ Added: Filter for OS/non-OS vulnerabilities
    aging: str = None,  # ✅ Added: Filter by age bucket (0-60, 60-90, 90+)
) -> APIResponseModel:
    """
    Enhanced Qualys vulnerability query:
    ✅ Handles all hosting filters (AWS, Oracle, Ashburn, Syntax, InVia, OnPrem)
    ✅ Prevents OnPrem showing up for other filters
    ✅ Restores OnPrem visibility when directly requested
    ✅ Fixes malformed array literal & tuple alignment issues
    ✅ Normalizes hosting variants (on-prem / OnPrem / onprem → OnPrem)
    ✅ Filters deleted records (deleted_at IS NULL)
    ✅ Default status includes Active, New, Re-Opened
    ✅ Supports vulnerability_type filtering (OS vulnerabilities)
    """
    trace_id = str(uuid.uuid4())

    # -------------------------------
    # Normalize input filters
    # -------------------------------
    server_types = normalize_server_types(server_types)
    severities = normalize_severities(severities)
    statuses = normalize_statuses(statuses)
    sources = normalize_sources(sources)
    lookback_period = normalize_interval(lookback_period)

    if isinstance(statuses, list):
        status_label = ", ".join(statuses)
    elif statuses:
        status_label = statuses
    else:
        status_label = "Active, New, Re-Opened"  # ✅ Fixed: Reflect the actual default status filter

    # -------------------------------
    # Base Query
    # -------------------------------
    query = f"""
        SELECT
            v.server_type AS "ServerType",
            v.severity AS "Severity",
            COALESCE(NULLIF(TRIM(COALESCE(v.details->>'hosted_at', '')), ''), 'OnPrem') AS "HostedAt",
            COALESCE(a.location, 'Unknown') AS "RawLocation",
            '{status_label}' AS "VulnerabilityStatus",
            COALESCE(COUNT(*) FILTER (WHERE v.first_found_at >= NOW() - INTERVAL '60 days'), 0) AS "<60 days",
            COALESCE(COUNT(*) FILTER (WHERE v.first_found_at >= NOW() - INTERVAL '90 days' AND v.first_found_at < NOW() - INTERVAL '60 days'), 0) AS "60-90 days",
            COALESCE(COUNT(*) FILTER (WHERE v.first_found_at < NOW() - INTERVAL '90 days'), 0) AS ">90 days"
        FROM vulnerability_findings v
        LEFT JOIN (
            SELECT DISTINCT ON (name) name, location, hosted_at
            FROM assets
            WHERE deleted_at IS NULL
            ORDER BY name, created_at DESC
        ) a ON v.configuration_item = a.name
        WHERE v.deleted_at IS NULL
          AND v.install_status NOT IN ('Retired', 'Disposed')
          AND LOWER(v.configuration_item) NOT IN (
              SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true
          )
    """
    params = []

    # -------------------------------
    # ✅ Dynamic Filters
    # -------------------------------
    if server_types:
        if isinstance(server_types, (list, tuple)):
            query += " AND v.server_type = ANY(%s)"
            params.append(server_types)
        else:
            query += " AND v.server_type = %s"
            params.append(server_types)

    if severities:
        if isinstance(severities, (list, tuple)):
            query += " AND v.severity = ANY(%s)"
            params.append(severities)
        else:
            query += " AND v.severity = %s"
            params.append(severities)

    if sources:
        if isinstance(sources, (list, tuple)):
            query += " AND v.source = ANY(%s)"
            params.append(sources)
        else:
            query += " AND v.source = %s"
            params.append(sources)

    if statuses:
        if isinstance(statuses, (list, tuple)):
            query += " AND v.status = ANY(%s)"
            params.append(statuses)
        else:
            query += " AND v.status = %s"
            params.append(statuses)
    else:
        # ✅ Fixed: Default to all open statuses (Active, New, Re-Opened) instead of just Active
        query += " AND v.status IN ('Active', 'New', 'Re-Opened')"

    # -------------------------------
    # ✅ Vulnerability Type Filter (OS/non-OS)
    # -------------------------------
    # Only filter if explicitly requested:
    # - "os" mentioned → OS vulnerabilities only
    # - "non-os" mentioned → non-OS vulnerabilities only
    # - Neither mentioned → include BOTH (no filter)
    if vulnerability_types:
        if isinstance(vulnerability_types, (list, tuple)):
            type_clauses = []
            for vt in vulnerability_types:
                if vt.lower() == 'os':
                    type_clauses.append("(LOWER(v.vulnerability_type) LIKE '%%os%%' AND LOWER(v.vulnerability_type) NOT LIKE '%%non%%os%%')")
                else:
                    type_clauses.append(f"LOWER(v.vulnerability_type) LIKE '%%{vt.lower()}%%'")
            if type_clauses:
                query += " AND (" + " OR ".join(type_clauses) + ")"
        else:
            if vulnerability_types.lower() == 'os':
                query += " AND (LOWER(v.vulnerability_type) LIKE '%%os%%' AND LOWER(v.vulnerability_type) NOT LIKE '%%non%%os%%')"
            else:
                query += f" AND LOWER(v.vulnerability_type) LIKE '%%{vulnerability_types.lower()}%%'"

    # -------------------------------
    # ✅ Hosting Filters (with safe params)
    # -------------------------------
    if hosting_locations:
        sub_clauses = []
        for loc in hosting_locations:
            l = str(loc).strip().lower()
            if l in ["aws", "amazon", "amazon aws", "us-east-1", "us-west-2"]:
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s)")
                params.extend(["%aws%", "%aws%"])
            elif l in ["oracle", "oracle cloud"]:
                # ✅ Oracle handling:
                # - Windows: uses hosted_at field
                # - Linux: encoded in vulnerability_type as "Linux Oracle OS", "Linux Oracle NON-OS"
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s OR v.vulnerability_type ILIKE %s)")
                params.extend(["%oracle%", "%oracle%", "%linux oracle%"])
            elif l in ["ashburn", "equnix", "equinix", "da11"]:
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s)")
                params.extend(["%ashburn%", "%ashburn%"])
            elif l in ["invia", "in-via"]:
                # ✅ InVia handling:
                # - Windows: uses hosted_at field
                # - Linux: encoded in vulnerability_type as "inVia OS", "inVia NON-OS"
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s OR v.vulnerability_type ILIKE %s)")
                params.extend(["%invia%", "%invia%", "%invia%"])
            elif l in ["syntax"]:
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s)")
                params.extend(["%syntax%", "%syntax%"])
            elif l in ["onprem", "on-prem"]:
                # ✅ OnPrem handling (aligned with right-side TypeScript logic):
                # - Windows: uses details->>'hosted_at' JSONB field (null, empty, 'onprem', 'on-prem', 'unknown', vcenter)
                # - Linux: encoded in vulnerability_type as "Linux OnPrem OS", "Linux OnPrem NON-OS"
                # CRITICAL: NULL/empty hosted_at only means OnPrem for Windows, NOT for Linux
                sub_clauses.append(
                    "("
                    "  ("
                    "    (LOWER(TRIM(COALESCE(v.details->>'hosted_at', ''))) IN ('onprem', 'on-prem', 'unknown', '')"
                    "     OR LOWER(TRIM(COALESCE(v.details->>'hosted_at', ''))) LIKE '%%vcenter%%'"
                    "     OR v.details->>'hosted_at' IS NULL)"
                    "    AND LOWER(v.vulnerability_type) NOT LIKE 'linux%%'"
                    "    AND LOWER(v.vulnerability_type) NOT LIKE 'hadoop%%'"
                    "    AND LOWER(v.vulnerability_type) NOT LIKE 'invia%%'"
                    "  )"
                    "  OR LOWER(v.vulnerability_type) LIKE '%%onprem%%'"
                    ")"
                )
            elif l in ["hadoop"]:
                # ✅ Hadoop is typically encoded in vulnerability_type, not hosted_at
                # Match via location field or vulnerability_type pattern
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s OR v.vulnerability_type ILIKE %s)")
                params.extend(["%hadoop%", "%hadoop%", "%hadoop%"])
            elif l in ["appliance"]:
                # ✅ Appliance is Linux-specific
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s OR v.vulnerability_type ILIKE %s)")
                params.extend(["%appliance%", "%appliance%", "%appliance%"])
            else:
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s)")
                params.extend([f"%{l}%", f"%{l}%"])

        if sub_clauses:
            query += " AND (" + " OR ".join(sub_clauses) + ")"
            # ✅ exclude nulls only for non-onprem hosting filters
            if not any(str(h).strip().lower() in ["onprem", "on-prem"] for h in hosting_locations):
                query += " AND (a.hosted_at IS NOT NULL AND a.hosted_at <> '')"

    # -------------------------------
    # Optional lookback filter
    # -------------------------------
    if lookback_period:
        query += " AND v.first_found_at >= NOW() - %s::interval"
        params.append(lookback_period)

    # -------------------------------
    # ✅ Aging filter (0-60, 60-90, 90+ days)
    # -------------------------------
    if aging:
        aging_normalized = aging.strip().lower()
        if aging_normalized in ['0-60', '0_60', '<60']:
            query += " AND v.first_found_at >= NOW() - INTERVAL '60 days'"
            logger.info(f"[Trace {trace_id}] Applied aging filter: 0-60 days")
        elif aging_normalized in ['60-90', '60_90']:
            query += " AND v.first_found_at >= NOW() - INTERVAL '90 days' AND v.first_found_at < NOW() - INTERVAL '60 days'"
            logger.info(f"[Trace {trace_id}] Applied aging filter: 60-90 days")
        elif aging_normalized in ['90+', '90_plus', '>90']:
            query += " AND v.first_found_at < NOW() - INTERVAL '90 days'"
            logger.info(f"[Trace {trace_id}] Applied aging filter: 90+ days")

    # -------------------------------
    # Grouping
    # -------------------------------
    query += """
        GROUP BY v.server_type, v.severity, "HostedAt", "RawLocation"
        ORDER BY v.server_type, v.severity, "HostedAt";
    """

    # -------------------------------
    # Execute Query
    # -------------------------------
    try:
        pool = DatabaseClient.from_pool()
        rows, runtime_ms = pool.execute_query(
            sql=query,
            params=tuple(params),
            timeout_seconds=30
        )
        logger.info(f"[Trace {trace_id}] Query executed: {len(rows)} rows in {runtime_ms:.2f}ms")

        # ✅ Normalize HostedAt (unify variants)
        for r in rows:
            hosted_val = str(r.get("HostedAt", "")).strip().lower()

            if hosted_val in ["onprem", "on-prem", "on prem", "prem", "on premise", "on-premise"]:
                r["HostedAt"] = "OnPrem"
            elif hosted_val in ["aws", "amazon", "amazon aws", "us-east-1", "us-west-2"]:
                r["HostedAt"] = "AWS"
            elif hosted_val in ["oracle", "oracle cloud"]:
                r["HostedAt"] = "Oracle"
            elif hosted_val in ["ashburn", "equinix", "equnix", "da11"]:
                r["HostedAt"] = "Ashburn"
            elif hosted_val in ["syntax"]:
                r["HostedAt"] = "Syntax"
            elif hosted_val in ["invia", "in-via"]:
                r["HostedAt"] = "InVia"
            elif not hosted_val or hosted_val in ["", "na", "nan", "none"]:
                r["HostedAt"] = "OnPrem" if not hosting_locations else "Unknown"
            else:
                r["HostedAt"] = (r.get("HostedAt") or '').strip()

        # ✅ Aggregate results
        grouped = {}
        for r in rows:
            key = (r["ServerType"], r["Severity"], r["HostedAt"], r["VulnerabilityStatus"])
            if key not in grouped:
                grouped[key] = {"<60 days": 0, "60-90 days": 0, ">90 days": 0}
            grouped[key]["<60 days"] += int(r["<60 days"])
            grouped[key]["60-90 days"] += int(r["60-90 days"])
            grouped[key][">90 days"] += int(r[">90 days"])

        final_rows = []
        for (stype, sev, hosted, status), counts in grouped.items():
            final_rows.append({
                "ServerType": stype,
                "Severity": sev,
                "HostedAt": hosted,
                "VulnerabilityStatus": status,
                "<60 days": counts["<60 days"],
                "60-90 days": counts["60-90 days"],
                ">90 days": counts[">90 days"],
            })

        # ✅ Compute status color
        status_array = compute_qualys_status(final_rows, raw_query or "Qualys")

        return APIResponseModel(
            status="success",
            projectsData=_format_for_frontend_table(final_rows),
            totalProjectCount=len(final_rows),
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=status_array,
        )

    except Exception as e:
        logger.error("[Trace %s] ❌ Error executing query: %s", trace_id, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg=f"Error fetching vulnerabilities: {str(e)}"
        )



# ------------------------------
# Vulnerabilities - Group
# ------------------------------
def group_vulnerabilities_impl(
    raw_query: str = None,
    group_by_columns: list = None,
    statuses: list = None,
    sources: list = None,
    severities: list = None,   # ✅ Added severity filter
    install_status: str = "Installed"
) -> APIResponseModel:
    trace_id = str(uuid.uuid4())

    if not group_by_columns:
        logger.error("[Trace %s] group_by_columns missing", trace_id)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg="Validation error: group_by_columns parameter is required"
        )

    statuses = normalize_statuses(statuses)
    sources = normalize_sources(sources)
    severities = normalize_severities(severities)   # ✅ normalize severities
    group_sql = ", ".join(group_by_columns)

    sql = f"""
        SELECT {group_sql},
            CASE
                WHEN v.first_found_at >= NOW() - INTERVAL '60 days' THEN '<60 days'
                WHEN v.first_found_at >= NOW() - INTERVAL '90 days' THEN '60-90 days'
                ELSE '>90 days'
            END AS age_group,
            COUNT(*) AS vuln_count
        FROM vulnerability_findings v
        WHERE v.deleted_at IS NULL
          AND LOWER(v.configuration_item) NOT IN (
              SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true
          )
    """
    params = []

    if statuses:
        if isinstance(statuses, str):
            sql += " AND v.status = %s"
            params.append(statuses)
        elif isinstance(statuses, (list, tuple)):
            sql += " AND v.status = ANY(%s)"
            params.append(statuses)

    if sources:
        if isinstance(sources, str):
            sql += " AND v.source = %s"
            params.append(sources)
        else:
            sql += " AND v.source = ANY(%s)"
            params.append(sources)

    if severities:   # ✅ Apply severity filter
        if isinstance(severities, str):
            sql += " AND v.severity = %s"
            params.append(severities)
        else:
            sql += " AND v.severity = ANY(%s)"
            params.append(severities)

    if install_status:
        sql += " AND v.install_status = %s"
        params.append(install_status)

    sql += f" GROUP BY {group_sql}, age_group ORDER BY vuln_count DESC;"

    try:
        pool = DatabaseClient.from_pool()
        results, runtime_ms = pool.execute_query(
            sql=sql,
            params=tuple(params),
            timeout_seconds=30
        )
        logger.info(f"[Trace {trace_id}] Query executed: {len(results)} rows in {runtime_ms:.2f}ms")

        # Compute status based on vulnerability severity
        status_val, explanation = _compute_qualys_group_status(results)

        return APIResponseModel(
            status="success",
            projectsData=_format_for_frontend_table(results),
            totalProjectCount=len(results),
                    issueCount=None,
                    failedProjects=None,
                    projectName_fromUser=raw_query or "",
                    statusNExplanation=[StatusNExplanation(
                        status=status_val,
                        explanation=explanation
                    )]
                )
    except Exception as e:
        logger.error("[Trace %s] ❌ Error grouping vulnerabilities: %s", trace_id, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg=f"Error grouping vulnerabilities: {str(e)}"
        )


# ------------------------------
# Vulnerabilities - Trends
# ------------------------------
# ------------------------------
# Vulnerabilities - Trends (status-based, consistent with Fix Rate)
# ------------------------------
def get_vulnerability_trends_impl(
    raw_query: str = None,
    lookback_period: str = "180 days",
    unit: str = "week",
    server_types: list = None,
    severities: list = None,
    install_status: str = "Installed",
    hosting_locations: list = None  # ✅ Added parameter
) -> APIResponseModel:
    trace_id = str(uuid.uuid4())

    server_types = normalize_server_types(server_types)
    severities = normalize_severities(severities)
    lookback_period = normalize_interval(lookback_period)

    # Build base SQL with optional JOIN if hosting_locations provided
    if hosting_locations:
        sql = """
            WITH discovered AS (
                SELECT DATE_TRUNC(%s, v.first_found_at) AS period,
                       COUNT(*) AS discovered_count
                FROM vulnerability_findings v
                LEFT JOIN assets a ON v.configuration_item = a.name
                WHERE v.deleted_at IS NULL
                  AND v.first_found_at >= NOW() - %s::interval
                  AND v.install_status = %s
                  AND LOWER(v.configuration_item) NOT IN (
                      SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true
                  )
        """
    else:
        sql = """
            WITH discovered AS (
                SELECT DATE_TRUNC(%s, v.first_found_at) AS period,
                       COUNT(*) AS discovered_count
                FROM vulnerability_findings v
                WHERE v.deleted_at IS NULL
                  AND v.first_found_at >= NOW() - %s::interval
                  AND v.install_status = %s
                  AND LOWER(v.configuration_item) NOT IN (
                      SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true
                  )
        """

    params = [unit, lookback_period, install_status]

    # Add server_types filter
    if server_types:
        if isinstance(server_types, (list, tuple)):
            sql += " AND v.server_type = ANY(%s)"
            params.append(server_types)
        else:
            sql += " AND v.server_type = %s"
            params.append(server_types)

    # Add severities filter
    if severities:
        if isinstance(severities, (list, tuple)):
            sql += " AND v.severity = ANY(%s)"
            params.append(severities)
        else:
            sql += " AND v.severity = %s"
            params.append(severities)

    # Add hosting_locations filter (same logic as get_vulnerabilities_impl)
    if hosting_locations:
        sub_clauses = []
        for loc in hosting_locations:
            l = str(loc).strip().lower()
            if l in ["onprem", "on-prem"]:
                sub_clauses.append(
                    "("
                    "  ((a.hosted_at IS NULL OR a.hosted_at = '') AND v.vulnerability_type NOT ILIKE 'Linux%%')"
                    "  OR a.hosted_at ILIKE %s"
                    "  OR v.vulnerability_type ILIKE %s"
                    ")"
                )
                params.extend(["%onprem%", "%onprem%"])
            else:
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s)")
                params.extend([f"%{l}%", f"%{l}%"])

        if sub_clauses:
            sql += " AND (" + " OR ".join(sub_clauses) + ")"

    # Close discovered CTE and add fixed CTE
    sql += """
                GROUP BY period
            ),
            fixed AS (
                SELECT DATE_TRUNC(%s, v.last_found_at) AS period,
                       COUNT(*) AS fixed_count
                FROM vulnerability_findings v
    """

    if hosting_locations:
        sql += " LEFT JOIN assets a ON v.configuration_item = a.name"

    sql += """
                WHERE v.deleted_at IS NULL
                  AND v.status = 'Fixed'
                  AND v.last_found_at >= NOW() - %s::interval
                  AND v.install_status = %s
                  AND LOWER(v.configuration_item) NOT IN (
                      SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true
                  )
    """

    params.extend([unit, lookback_period, install_status])

    # Add same filters to fixed CTE
    if server_types:
        if isinstance(server_types, (list, tuple)):
            sql += " AND v.server_type = ANY(%s)"
            params.append(server_types)
        else:
            sql += " AND v.server_type = %s"
            params.append(server_types)

    if severities:
        if isinstance(severities, (list, tuple)):
            sql += " AND v.severity = ANY(%s)"
            params.append(severities)
        else:
            sql += " AND v.severity = %s"
            params.append(severities)

    if hosting_locations:
        sub_clauses = []
        for loc in hosting_locations:
            l = str(loc).strip().lower()
            if l in ["onprem", "on-prem"]:
                sub_clauses.append(
                    "("
                    "  ((a.hosted_at IS NULL OR a.hosted_at = '') AND v.vulnerability_type NOT ILIKE 'Linux%%')"
                    "  OR a.hosted_at ILIKE %s"
                    "  OR v.vulnerability_type ILIKE %s"
                    ")"
                )
                params.extend(["%onprem%", "%onprem%"])
            else:
                sub_clauses.append("(a.hosted_at ILIKE %s OR a.location ILIKE %s)")
                params.extend([f"%{l}%", f"%{l}%"])

        if sub_clauses:
            sql += " AND (" + " OR ".join(sub_clauses) + ")"

    # Complete the query
    sql += """
                GROUP BY period
            ),
            combined AS (
                SELECT COALESCE(d.period, f.period) AS period,
                       COALESCE(d.discovered_count, 0) AS discovered_count,
                       COALESCE(f.fixed_count, 0) AS fixed_count
                FROM discovered d
                FULL OUTER JOIN fixed f ON d.period = f.period
            )
            SELECT period,
                   discovered_count,
                   fixed_count,
                   SUM(discovered_count) OVER (ORDER BY period)
                     - SUM(fixed_count) OVER (ORDER BY period) AS net_open
            FROM combined
            ORDER BY period;
    """

    try:
        pool = DatabaseClient.from_pool()
        rows, runtime_ms = pool.execute_query(
            sql=sql,
            params=tuple(params),
            timeout_seconds=30
        )
        logger.info(f"[Trace {trace_id}] Query executed: {len(rows)} rows in {runtime_ms:.2f}ms")

        # Compute status based on vulnerability trend direction
        status_val, explanation = _compute_trend_status(rows)

        return APIResponseModel(
            status="success",
            projectsData=_format_for_frontend_table(rows),
            totalProjectCount=len(rows),
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=[StatusNExplanation(
                status=status_val,
                explanation=explanation
            )]
        )

    except Exception as e:
        logger.error("[Trace %s] ❌ Error fetching vulnerability trends: %s", trace_id, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg=f"Error fetching vulnerability trends: {str(e)}"
        )


# ------------------------------
# Vulnerabilities - Fix Rate
# ------------------------------

    

#---------------------------------

# ------------------------------
# CMDB - Assets
# ------------------------------
def get_cmdb_assets_impl(
    raw_query: str = None,
    server_types: list = None,
    hosting_locations: list = None,
    asset_owners: list = None,
    install_status: str = "Installed"
) -> APIResponseModel:
    trace_id = str(uuid.uuid4())
    sql = """
        SELECT a.type AS asset_type,
               a.location,
               COALESCE(a.application_owner, a.owner, 'Unknown') AS asset_owner,
               COUNT(*) AS asset_count
        FROM assets a
        WHERE a.install_status = %s
    """
    params = [install_status]

    if server_types:
        sql += " AND a.type = ANY(%s)"
        params.append(server_types)
    if hosting_locations:
        sql += " AND a.location = ANY(%s)"
        params.append(hosting_locations)
    if asset_owners:
        sql += " AND COALESCE(a.application_owner, a.owner, 'Unknown') = ANY(%s)"
        params.append(asset_owners)

    sql += " GROUP BY a.type, a.location, asset_owner;"

    try:
        pool = DatabaseClient.from_pool()
        rows, runtime_ms = pool.execute_query(
            sql=sql,
            params=tuple(params),
            timeout_seconds=30
        )
        logger.info(f"[Trace {trace_id}] CMDB Assets query: {len(rows)} rows in {runtime_ms:.2f}ms")

        # Compute status for informational query
        status_val, explanation = _compute_informational_status(rows, "CMDB Assets")

        return APIResponseModel(
            status="success",
            projectsData={"records": rows},
            totalProjectCount=len(rows),
            issueCount=None,
            failedProjects=None,
                    projectName_fromUser=raw_query or "",
                    statusNExplanation=[StatusNExplanation(
                        status=status_val,
                        explanation=explanation
                    )]
                )
    except Exception as e:
        logger.error("[Trace %s] ❌ Error CMDB assets: %s", trace_id, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg=f"Error fetching CMDB assets: {str(e)}"
        )


# ------------------------------
# CMDB - Weighted Footprint
# ------------------------------
def get_cmdb_weighted_asset_footprint_impl(
    raw_query: str = None
) -> APIResponseModel:
    trace_id = str(uuid.uuid4())
    sql = """
        SELECT a.type AS "AssetType",
               a.location AS "HostingLocation",
               COUNT(*)::decimal / SUM(COUNT(*)) OVER () AS "WeightedShare"
        FROM assets a
        WHERE a.install_status = 'Installed'
        GROUP BY a.type, a.location;
    """
    try:
        pool = DatabaseClient.from_pool()
        rows, runtime_ms = pool.execute_query(
            sql=sql,
            params=None,
            timeout_seconds=30
        )
        logger.info(f"[Trace {trace_id}] Weighted Footprint query: {len(rows)} rows in {runtime_ms:.2f}ms")

        # Compute status for informational query
        status_val, explanation = _compute_informational_status(rows, "Weighted Asset Footprint")

        return APIResponseModel(
            status="success",
            projectsData=_format_for_frontend_table(rows),
            totalProjectCount=len(rows),
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
                statusNExplanation=[StatusNExplanation(
                    status=status_val,
                    explanation=explanation
                )]
            )
    except Exception as e:
        logger.error("[Trace %s] ❌ Error CMDB footprint: %s", trace_id, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg=f"Error fetching CMDB weighted asset footprint: {str(e)}"
        )

# ------------------------------
# Supportability
# ------------------------------
# ------------------------------
# Supportability
# ------------------------------
def get_supportability_distribution_impl(
    raw_query: str = None, 
    server_types: list = None, 
    hosting_locations: list = None,
    install_status: str = "Installed"
) -> APIResponseModel:
    trace_id = str(uuid.uuid4())

    sql = """
        SELECT a.type AS "ServerType",
               a.location AS "HostingLocation",
               CASE
                   WHEN a.os_end_of_support_at < NOW() THEN 'OutOfSupport'
                   WHEN a.os_end_of_support_at BETWEEN NOW() AND NOW() + INTERVAL '90 days' THEN '<90Days'
                   ELSE 'Supported'
               END AS support_bucket,
               COUNT(*) AS asset_count
        FROM assets a
        WHERE a.install_status = %s
    """
    params = [install_status]

    if server_types:
        sql += " AND a.type = ANY(%s)"
        params.append(server_types)

    if hosting_locations:
        sql += " AND a.location = ANY(%s)"
        params.append(hosting_locations)

    sql += """
        GROUP BY a.type, a.location, support_bucket
        ORDER BY a.type, a.location, support_bucket;
    """

    try:
        pool = DatabaseClient.from_pool()
        rows, runtime_ms = pool.execute_query(
            sql=sql,
            params=tuple(params),
            timeout_seconds=30
        )
        logger.info(f"[Trace {trace_id}] Supportability query: {len(rows)} rows in {runtime_ms:.2f}ms")

        # Compute status based on asset support lifecycle
        status_val, explanation = _compute_supportability_status(rows)

        return APIResponseModel(
            status="success",
            projectsData=_format_for_frontend_table(rows),
            totalProjectCount=len(rows),
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
                statusNExplanation=[StatusNExplanation(
                    status=status_val,
                    explanation=explanation
                )]
            )
    except Exception as e:
        logger.error("[Trace %s] ❌ Error supportability: %s", trace_id, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg=f"Error fetching supportability distribution: {str(e)}"
        )

# ------------------------------
# Cumulative Open Vulnerabilities
# ------------------------------
def get_cumulative_open_vulnerabilities_impl(
    raw_query: str = None,
    lookback_period: str = "180 days",
    unit: str = "week"
) -> APIResponseModel:
    trace_id = str(uuid.uuid4())
    lookback_period = normalize_interval(lookback_period)

    sql = """
        WITH discovered AS (
            SELECT DATE_TRUNC(%s, v.first_found_at) AS period,
                   COUNT(*) AS discovered_count
            FROM vulnerability_findings v
            WHERE v.deleted_at IS NULL
              AND v.first_found_at >= NOW() - %s::interval
              AND v.install_status = 'Installed'
              AND LOWER(v.configuration_item) NOT IN (
                  SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true
              )
            GROUP BY period
        ),
        fixed AS (
            SELECT DATE_TRUNC(%s, v.last_found_at) AS period,
                   COUNT(*) AS fixed_count
            FROM vulnerability_findings v
            WHERE v.deleted_at IS NULL
              AND v.status = 'Fixed'
              AND v.last_found_at >= NOW() - %s::interval
              AND v.install_status = 'Installed'
              AND LOWER(v.configuration_item) NOT IN (
                  SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true
              )
            GROUP BY period
        ),
        combined AS (
            SELECT COALESCE(d.period, f.period) AS period,
                   COALESCE(d.discovered_count, 0) AS discovered_count,
                   COALESCE(f.fixed_count, 0) AS fixed_count
            FROM discovered d
            FULL OUTER JOIN fixed f ON d.period = f.period
        )
        SELECT period,
               SUM(discovered_count) OVER (ORDER BY period) AS cumulative_discovered,
               SUM(fixed_count) OVER (ORDER BY period) AS cumulative_fixed,
               SUM(discovered_count) OVER (ORDER BY period)
                 - SUM(fixed_count) OVER (ORDER BY period) AS cumulative_open
        FROM combined
        ORDER BY period;
    """
    params = [unit, lookback_period, unit, lookback_period]

    try:
        pool = DatabaseClient.from_pool()
        rows, runtime_ms = pool.execute_query(
            sql=sql,
            params=tuple(params),
            timeout_seconds=30
        )
        logger.info(f"[Trace {trace_id}] Cumulative vulnerabilities query: {len(rows)} rows in {runtime_ms:.2f}ms")

        # Compute status based on cumulative vulnerability backlog
        status_val, explanation = _compute_cumulative_status(rows)

        return APIResponseModel(
            status="success",
            projectsData=_format_for_frontend_chart(
                rows,
                x_key="period",
                y_keys=["cumulative_open", "cumulative_discovered", "cumulative_fixed"],
                chart_type="line"
                ),
                totalProjectCount=len(rows),
                issueCount=None,
                failedProjects=None,
                projectName_fromUser=raw_query or "",
                statusNExplanation=[StatusNExplanation(
                    status=status_val,
                    explanation=explanation
                )]
            )
    except Exception as e:
        logger.error("[Trace %s] ❌ Error cumulative open trend: %s", trace_id, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg=f"Error fetching cumulative open vulnerabilities: {str(e)}"
        )

# ------------------------------
# Vulnerability Summary
# ------------------------------
def get_vulnerability_summary_impl(
    raw_query: str = None,
    server_types: list = None,
    severities: list = None,
    hosting_locations: list = None
) -> APIResponseModel:
    trace_id = str(uuid.uuid4())
    sql = """
        SELECT v.server_type AS "ServerType",
               v.severity AS "Severity",
               COUNT(*) FILTER (WHERE v.status = 'Active') AS "OpenVulns",
               COUNT(*) FILTER (WHERE v.status = 'Fixed') AS "FixedVulns",
               COUNT(DISTINCT a.id) AS "TotalAssets"
        FROM vulnerability_findings v
        LEFT JOIN (
            SELECT DISTINCT ON (name) id, name, location, hosted_at
            FROM assets
            WHERE deleted_at IS NULL
            ORDER BY name, created_at DESC
        ) a ON v.configuration_item = a.name
        WHERE v.deleted_at IS NULL
          AND v.install_status = 'Installed'
          AND LOWER(v.configuration_item) NOT IN (
              SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true
          )
    """
    params = []
    if server_types:
        sql += " AND v.server_type = ANY(%s)"
        params.append(server_types)
    if severities:
        sql += " AND v.severity = ANY(%s)"
        params.append(severities)
    if hosting_locations:
        sql += " AND a.location = ANY(%s)"
        params.append(hosting_locations)

    sql += " GROUP BY v.server_type, v.severity;"

    try:
        pool = DatabaseClient.from_pool()
        rows, runtime_ms = pool.execute_query(
            sql=sql,
            params=tuple(params),
            timeout_seconds=30
        )
        logger.info(f"[Trace {trace_id}] Vulnerability summary query: {len(rows)} rows in {runtime_ms:.2f}ms")

        # Compute status based on open vulnerability counts by severity
        status_val, explanation = _compute_vuln_summary_status(rows)

        return APIResponseModel(
            status="success",
            projectsData=_format_for_frontend_table(rows),
            totalProjectCount=len(rows),
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
                statusNExplanation=[StatusNExplanation(
                    status=status_val,
                    explanation=explanation
                )]
            )
    except Exception as e:
        logger.error("[Trace %s] ❌ Error summary: %s", trace_id, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg=f"Error fetching vulnerability summary: {str(e)}"
        )

# ------------------------------
# Forecast Data
# ------------------------------
def get_forecast_data_impl(
    raw_query: str = None,
    lookback_period: str = "180 days",
    unit: str = "week",
    forecast_periods: int = 12
) -> APIResponseModel:
    trace_id = str(uuid.uuid4())
    lookback_period = normalize_interval(lookback_period)
    sql = """
        SELECT DATE_TRUNC(%s, v.first_found_at) AS period,
               COUNT(*) AS discovered_count
        FROM vulnerability_findings v
        WHERE v.deleted_at IS NULL
          AND v.status = 'Active'
          AND v.first_found_at >= NOW() - %s::interval
          AND LOWER(v.configuration_item) NOT IN (
              SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true
          )
        GROUP BY period
        ORDER BY period;
    """
    params = [unit, lookback_period]

    try:
        pool = DatabaseClient.from_pool()
        rows, runtime_ms = pool.execute_query(
            sql=sql,
            params=tuple(params),
            timeout_seconds=30
        )
        logger.info(f"[Trace {trace_id}] Forecast query: {len(rows)} rows in {runtime_ms:.2f}ms")

        if not rows:
            return APIResponseModel(
                status="success",
                projectsData={"records": []},
                totalProjectCount=0,
                issueCount=None,
                failedProjects=None,
                projectName_fromUser=raw_query or "",
                statusNExplanation=[StatusNExplanation(
                    status='Yellow',
                    explanation='No historical data available for forecast'
                )]
            )

        # simple linear extrapolation
        forecast_records = []
        if len(rows) > 1:
            y_first = rows[0]["discovered_count"]
            y_last = rows[-1]["discovered_count"]
            slope = (y_last - y_first) / (len(rows) - 1)
            last_date = rows[-1]["period"]

            for i in range(1, forecast_periods + 1):
                if unit == "week":
                    future_date = last_date + timedelta(weeks=i)
                else:
                    future_date = last_date + timedelta(days=30 * i)
                forecast_records.append({
                    "period": future_date,
                    "discovered_count": None,
                    "yhat": y_last + slope * i,
                    "yhat_lower": None,
                    "yhat_upper": None
                })

        all_records = [
            {**r, "yhat": None, "yhat_lower": None, "yhat_upper": None} for r in rows
        ] + forecast_records

        # Compute status for forecast data
        status_val, explanation = _compute_informational_status(all_records, "Vulnerability Forecast")

        return APIResponseModel(
            status="success",
            projectsData=_format_for_frontend_table(all_records),
            totalProjectCount=len(all_records),
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=[StatusNExplanation(
                status=status_val,
                explanation=explanation
            )]
        )
    except Exception as e:
        logger.error("[Trace %s] ❌ Error forecast: %s", trace_id, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=raw_query or "",
            statusNExplanation=None,
            errorMsg=f"Error fetching forecast data: {str(e)}"
        )


# =============================================================
# CONSOLIDATED IMPL — query_vulnerabilities_impl (snapshot + trends)
# Replaces: get_vulnerabilities_impl, group_vulnerabilities_impl,
#           get_vulnerability_trends_impl, get_cumulative_open_vulnerabilities_impl,
#           get_vulnerability_summary_impl, get_forecast_data_impl
# =============================================================

def _to_list(val):
    """Ensure a value (possibly single string from normalize_*) is always a list or None."""
    if val is None:
        return None
    return val if isinstance(val, list) else [val]


def _worst_status(s1: str, s2: str) -> str:
    """Return the worst (highest severity) of two Red/Yellow/Green status values."""
    order = {'Red': 3, 'Yellow': 2, 'Green': 1, 'Unknown': 0}
    return s1 if order.get(s1, 0) >= order.get(s2, 0) else s2


# Normalized hosted_at label expression for comparison-mode GROUP BY.
# Mirrors the CASE expression used in snapshot SELECT (lines ~1880-1886).
# Use %% for literal % because this string is embedded in psycopg2 SQL f-strings.
_HOSTED_AT_LABEL_EXPR = (
    "CASE"
    " WHEN LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) IN ('', 'on-prem', 'jcvcenter01')"
    "   OR LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE 'jcvcenter01.%%'"
    "   OR details->>'hosted_at' IS NULL THEN 'OnPrem'"
    " WHEN LOWER(details->>'hosted_at') LIKE '%%aws%%'"
    "   OR details->>'hosted_at' ~ E'^(us|ap|eu|sa|ca|me|af)-[a-z]+-\\\\d' THEN 'AWS'"
    " WHEN LOWER(details->>'hosted_at') LIKE '%%oracle%%' THEN 'Oracle'"
    " WHEN LOWER(details->>'hosted_at') LIKE '%%ashburn%%'"
    "   OR LOWER(details->>'hosted_at') LIKE '%%equinix%%' THEN 'Ashburn'"
    " WHEN LOWER(details->>'hosted_at') LIKE '%%invia%%' THEN 'InVia'"
    " ELSE COALESCE(NULLIF(TRIM(details->>'hosted_at'), ''), 'OnPrem') END"
)


def _build_hosted_at_clause(hosting_locations: list) -> tuple:
    """
    Build SQL WHERE clause and params for hosted_at filtering on vulnerability_findings.
    Uses details->>'hosted_at' JSONB field directly (no assets join needed).
    Returns (clause_str, params_list).
    """
    sub_clauses = []
    params = []
    for loc in hosting_locations:
        l = str(loc).strip().lower()
        if l in ('onprem', 'on-prem', 'on_prem', 'on prem'):
            sub_clauses.append(
                "(LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) IN ('', 'on-prem', 'jcvcenter01')"
                " OR LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE 'jcvcenter01.%%'"
                " OR details->>'hosted_at' IS NULL)"
            )
        elif l in ('aws', 'amazon'):
            sub_clauses.append(
                "(LOWER(details->>'hosted_at') LIKE '%%aws%%'"
                " OR details->>'hosted_at' ~ E'^(us|ap|eu|sa|ca|me|af)-[a-z]+-\\\\d')"
            )
        elif l in ('oracle', 'oracle cloud'):
            sub_clauses.append("LOWER(details->>'hosted_at') LIKE '%%oracle%%'")
        elif l in ('ashburn', 'equinix', 'da11'):
            sub_clauses.append(
                "(LOWER(details->>'hosted_at') LIKE '%%ashburn%%'"
                " OR LOWER(details->>'hosted_at') LIKE '%%equinix%%')"
            )
        elif l in ('hadoop', 'hadoop cluster'):
            # Hadoop assets have details->>'hosted_at' = 'Oracle';
            # platform is encoded in vulnerability_type (e.g. "Hadoop OS", "Hadoop NON-OS")
            sub_clauses.append("LOWER(vulnerability_type) LIKE '%%hadoop%%'")
        elif l in ('appliance',):
            # Appliance is Linux-specific; encoded in vulnerability_type, not hosted_at
            sub_clauses.append("LOWER(vulnerability_type) LIKE '%%appliance%%'")
        elif l in ('invia', 'in-via'):
            # InVia: some records have details->>'hosted_at'='InVia', others encode in vulnerability_type
            sub_clauses.append(
                "(LOWER(details->>'hosted_at') LIKE '%%invia%%'"
                " OR LOWER(vulnerability_type) LIKE '%%invia%%')"
            )
        else:
            sub_clauses.append("LOWER(details->>'hosted_at') LIKE %s")
            params.append(f"%{l}%")
    if not sub_clauses:
        return "", []
    return " AND (" + " OR ".join(sub_clauses) + ")", params


def query_vulnerabilities_impl(
    mode: str = "snapshot",
    server_types: list = None,
    severities: list = None,
    hosting_locations: list = None,
    sources: list = None,
    vulnerability_types: list = None,
    aging: str = None,
    lookback_period: str = "12 months",
    unit: str = "month",
    install_status: str = "all",
    forecast_periods: int = 6,
    top_n: int = 20,
) -> APIResponseModel:
    """
    Consolidated multi-mode vulnerability query.

    mode='snapshot': Returns current vulnerability posture grouped by
                     Source × ServerType × Severity × HostedAt with age buckets.
    mode='trends':   Returns time-series of discovered/fixed/net_open with forecast rows.
    """
    trace_id = str(uuid.uuid4())

    # Log raw input params
    logger.info(
        "[Trace %s] query_vulnerabilities_impl CALLED | mode=%s | raw params: "
        "server_types=%s, severities=%s, hosting_locations=%s, sources=%s, "
        "vulnerability_types=%s, aging=%s, lookback_period=%s, unit=%s, "
        "install_status=%s, forecast_periods=%s, top_n=%s",
        trace_id, mode, server_types, severities, hosting_locations, sources,
        vulnerability_types, aging, lookback_period, unit,
        install_status, forecast_periods, top_n,
    )

    # Normalize filters
    server_types = _to_list(normalize_server_types(server_types))
    severities = _to_list(normalize_severities(severities))
    sources = _to_list(normalize_sources(sources))
    # install_status logic:
    #   "all" (default) → NOT IN ('Retired', 'Disposed')  (matches client VulnerabilityMetricsClient.ts)
    #   explicit value like "Installed" → = 'Installed'
    install_status_filter = install_status if install_status and install_status.lower() != "all" else None

    # Separate virtual platforms (Hadoop, Appliance, MS SQL, ESXi/VCenter) from real server_types.
    # These are encoded in vulnerability_type column, not server_type.
    _virtual_platform_clauses = []
    if server_types:
        real_server_types = []
        for st in server_types:
            st_l = st.lower().strip()
            if 'hadoop' in st_l:
                _virtual_platform_clauses.append("LOWER(vulnerability_type) LIKE '%%hadoop%%'")
            elif 'appliance' in st_l:
                _virtual_platform_clauses.append("LOWER(vulnerability_type) LIKE '%%appliance%%'")
            elif st_l in ('windows - ms sql', 'ms sql', 'mssql'):
                _virtual_platform_clauses.append("LOWER(vulnerability_type) = 'ms sql'")
            elif st_l in ('esxi/vcenter',):
                real_server_types.append('ESX Server')
                real_server_types.append('VMware vCenter Server Object')
            else:
                real_server_types.append(st)
        server_types = real_server_types if real_server_types else None

    # Log normalized params
    logger.info(
        "[Trace %s] NORMALIZED filters: server_types=%s, severities=%s, "
        "sources=%s, hosting_locations=%s, vulnerability_types=%s, aging=%s, "
        "install_status_filter=%s",
        trace_id, server_types, severities, sources, hosting_locations,
        vulnerability_types, aging, install_status_filter,
    )

    try:
        pool = DatabaseClient.from_pool()

        # ------------------------------------------------------------------
        # SNAPSHOT MODE
        # ------------------------------------------------------------------
        if mode == "snapshot":
            sql = """
                SELECT
                    source                                                        AS "Source",
                    server_type                                                   AS "ServerType",
                    severity                                                      AS "Severity",
                    CASE
                        WHEN LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) IN ('', 'on-prem', 'jcvcenter01')
                          OR LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE 'jcvcenter01.%%'
                          OR details->>'hosted_at' IS NULL THEN 'OnPrem'
                        WHEN LOWER(details->>'hosted_at') LIKE '%%aws%%'
                          OR details->>'hosted_at' ~ E'^(us|ap|eu|sa|ca|me|af)-[a-z]+-\\\\d' THEN 'AWS'
                        WHEN LOWER(details->>'hosted_at') LIKE '%%oracle%%' THEN 'Oracle'
                        WHEN LOWER(details->>'hosted_at') LIKE '%%ashburn%%'
                          OR LOWER(details->>'hosted_at') LIKE '%%equinix%%' THEN 'Ashburn'
                        WHEN LOWER(details->>'hosted_at') LIKE '%%invia%%' THEN 'InVia'
                        ELSE COALESCE(NULLIF(TRIM(details->>'hosted_at'), ''), 'OnPrem')
                    END                                                           AS "HostedAt",
                    CASE
                        WHEN LOWER(vulnerability_type) LIKE '%%non%%os%%'
                             OR vulnerability_type IN ('LIBRARY', 'FILE_PATH')
                        THEN 'NON-OS'
                        WHEN LOWER(vulnerability_type) LIKE '%%os%%'
                        THEN 'OS'
                        ELSE 'Others'
                    END                                                           AS "VulnCategory",
                    COUNT(*) FILTER (
                        WHERE status IN ('Active','New','Re-Opened')
                          AND first_found_at >= NOW() - INTERVAL '60 days'
                    )                                                             AS "<60 days",
                    COUNT(*) FILTER (
                        WHERE status IN ('Active','New','Re-Opened')
                          AND first_found_at >= NOW() - INTERVAL '90 days'
                          AND first_found_at <  NOW() - INTERVAL '60 days'
                    )                                                             AS "60-90 days",
                    COUNT(*) FILTER (
                        WHERE status IN ('Active','New','Re-Opened')
                          AND first_found_at < NOW() - INTERVAL '90 days'
                    )                                                             AS ">90 days",
                    COUNT(*) FILTER (WHERE status IN ('Active','New','Re-Opened')) AS "OpenVulns",
                    COUNT(*) FILTER (WHERE status = 'Fixed')                     AS "FixedVulns"
                FROM vulnerability_findings
                WHERE deleted_at IS NULL
            """
            params = []

            if install_status_filter:
                sql += " AND install_status = %s"
                params.append(install_status_filter)
            else:
                sql += " AND install_status NOT IN ('Retired', 'Disposed')"

            # is_exempt_from_patch exclusion
            sql += (
                " AND LOWER(configuration_item) NOT IN ("
                "SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true"
                ")"
            )

            if sources:
                sql += " AND source = ANY(%s)"
                params.append(sources)
            if server_types and _virtual_platform_clauses:
                vp_or = " OR ".join(_virtual_platform_clauses)
                sql += f" AND (server_type = ANY(%s) OR {vp_or})"
                params.append(server_types)
                st_lower = [s.lower() for s in server_types]
                if any('linux' in s for s in st_lower):
                    sql += " AND LOWER(vulnerability_type) NOT LIKE '%%hadoop%%'"
                    sql += " AND LOWER(vulnerability_type) NOT LIKE '%%appliance%%'"
                    sql += " AND LOWER(vulnerability_type) NOT LIKE 'windows%%'"
                if any('windows' in s and 'ms sql' not in s for s in st_lower):
                    sql += " AND LOWER(vulnerability_type) != 'ms sql'"
            elif server_types:
                sql += " AND server_type = ANY(%s)"
                params.append(server_types)
                st_lower = [s.lower() for s in (server_types if isinstance(server_types, list) else [server_types])]
                if any('linux' in s for s in st_lower):
                    sql += " AND LOWER(vulnerability_type) NOT LIKE '%%hadoop%%'"
                    sql += " AND LOWER(vulnerability_type) NOT LIKE '%%appliance%%'"
                    sql += " AND LOWER(vulnerability_type) NOT LIKE 'windows%%'"
                if any('windows' in s and 'ms sql' not in s for s in st_lower):
                    sql += " AND LOWER(vulnerability_type) != 'ms sql'"
            elif _virtual_platform_clauses:
                sql += " AND (" + " OR ".join(_virtual_platform_clauses) + ")"
            if severities:
                sql += " AND severity = ANY(%s)"
                params.append(severities)

            # Hosting location filter
            if hosting_locations:
                hl_clause, hl_params = _build_hosted_at_clause(hosting_locations)
                if hl_clause:
                    sql += hl_clause
                    params.extend(hl_params)

            # Vulnerability type filter
            if vulnerability_types:
                type_clauses = []
                type_params = []
                for vt in vulnerability_types:
                    if vt.lower() == 'os':
                        type_clauses.append(
                            "(LOWER(vulnerability_type) LIKE '%%os%%' AND LOWER(vulnerability_type) NOT LIKE '%%non%%os%%')"
                        )
                    else:
                        type_clauses.append("LOWER(vulnerability_type) LIKE %s")
                        type_params.append(f"%{vt.lower()}%")
                if type_clauses:
                    sql += " AND (" + " OR ".join(type_clauses) + ")"
                    params.extend(type_params)

            # Aging bucket filter
            if aging:
                if aging == '0-60':
                    sql += " AND first_found_at >= NOW() - INTERVAL '60 days'"
                elif aging == '60-90':
                    sql += " AND first_found_at >= NOW() - INTERVAL '90 days' AND first_found_at < NOW() - INTERVAL '60 days'"
                elif aging == '90+':
                    sql += " AND first_found_at < NOW() - INTERVAL '90 days'"

            sql += """
                GROUP BY "Source", "ServerType", "Severity", "HostedAt", "VulnCategory"
                ORDER BY ">90 days" DESC NULLS LAST
                LIMIT 300
            """

            logger.info("[Trace %s] SNAPSHOT RAW SQL:\n%s\nPARAMS: %s", trace_id, sql, tuple(params))
            rows, runtime_ms = pool.execute_query(sql=sql, params=tuple(params), timeout_seconds=30)
            logger.info("[Trace %s] snapshot query: %d rows in %.2fms", trace_id, len(rows), runtime_ms)

            # Dual status: age-based + severity-based
            age_status_list = compute_qualys_status(rows, "Qualys")
            age_status_obj = age_status_list[0] if age_status_list else StatusNExplanation(status="Green", explanation="No data")

            sev_status, sev_expl = _compute_vuln_summary_status(rows)
            sev_status_obj = StatusNExplanation(
                status=sev_status,
                explanation=sev_expl,
                metric_name="Vulnerability Severity"
            )
            # Attach metric_name to age entry
            age_status_obj = StatusNExplanation(
                status=age_status_obj.status,
                explanation=age_status_obj.explanation,
                metric_name="Vulnerability Age"
            )

            primary_status = _worst_status(age_status_obj.status, sev_status_obj.status)

            aggregated = _aggregate_snapshot_rows(rows)
            aggregated["primary_status"] = primary_status

            table_data = _format_for_frontend_table(rows)

            # Build rollup rows from raw data (before formatting)
            rollup_rows = _build_rollup_rows(rows)

            # Build summary row (grand total)
            summary_row = {
                "Source": "ALL (Summary)", "ServerType": "ALL", "Severity": "ALL",
                "HostedAt": "ALL", "VulnCategory": "ALL",
                "<60 days": str(aggregated["by_age"]["lt60_days"]),
                "60-90 days": str(aggregated["by_age"]["60_90_days"]),
                ">90 days": str(aggregated["by_age"]["gt90_days"]),
                "OpenVulns": str(aggregated["total_open"]),
                "FixedVulns": str(aggregated["total_fixed"]),
            }

            # Prepend: summary + rollups + detail rows
            table_data["rows"] = [summary_row] + rollup_rows + table_data["rows"]

            return APIResponseModel(
                status="success",
                projectsData=table_data,
                totalProjectCount=len(rows),
                issueCount={"total_count_dict": aggregated},
                failedProjects=None,
                projectName_fromUser="qualys_query_vulnerabilities (snapshot)",
                statusNExplanation=[age_status_obj, sev_status_obj]
            )

        # ------------------------------------------------------------------
        # INSTANCES MODE — per-server weighted risk scoring
        # ------------------------------------------------------------------
        elif mode == "instances":
            top_n_capped = min(max(int(top_n), 1), 300)

            inst_sql = """
                SELECT
                    configuration_item                                              AS "InstanceName",
                    server_type                                                     AS "ServerType",
                    CASE
                        WHEN LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) IN ('', 'on-prem', 'jcvcenter01')
                          OR LOWER(TRIM(COALESCE(details->>'hosted_at', ''))) LIKE 'jcvcenter01.%%'
                          OR details->>'hosted_at' IS NULL THEN 'OnPrem'
                        WHEN LOWER(details->>'hosted_at') LIKE '%%aws%%'
                          OR details->>'hosted_at' ~ E'^(us|ap|eu|sa|ca|me|af)-[a-z]+-\\\\d' THEN 'AWS'
                        WHEN LOWER(details->>'hosted_at') LIKE '%%oracle%%' THEN 'Oracle'
                        WHEN LOWER(details->>'hosted_at') LIKE '%%ashburn%%'
                          OR LOWER(details->>'hosted_at') LIKE '%%equinix%%' THEN 'Ashburn'
                        WHEN LOWER(details->>'hosted_at') LIKE '%%invia%%' THEN 'InVia'
                        ELSE COALESCE(NULLIF(TRIM(details->>'hosted_at'), ''), 'OnPrem')
                    END                                                             AS "HostedAt",
                    SUM(
                        CASE severity
                            WHEN '5 - Critical' THEN 10
                            WHEN '4 - High'     THEN 5
                            WHEN '3 - Medium'   THEN 2
                            WHEN '2 - Low'      THEN 1
                            ELSE 0
                        END
                        *
                        CASE
                            WHEN first_found_at < NOW() - INTERVAL '90 days' THEN 3
                            WHEN first_found_at < NOW() - INTERVAL '60 days' THEN 2
                            ELSE 1
                        END
                    )                                                               AS "RiskScore",
                    COUNT(*) FILTER (
                        WHERE severity = '5 - Critical'
                          AND first_found_at < NOW() - INTERVAL '90 days'
                    )                                                               AS "Critical90plus",
                    COUNT(*) FILTER (
                        WHERE severity = '4 - High'
                          AND first_found_at < NOW() - INTERVAL '90 days'
                    )                                                               AS "High90plus",
                    COUNT(*) FILTER (WHERE severity = '5 - Critical')              AS "TotalCritical",
                    COUNT(*) FILTER (WHERE severity = '4 - High')                  AS "TotalHigh"
                FROM vulnerability_findings
                WHERE deleted_at IS NULL
                  AND status IN ('Active','New','Re-Opened')
                  AND configuration_item IS NOT NULL
            """
            inst_params = []

            if install_status_filter:
                inst_sql += " AND install_status = %s"
                inst_params.append(install_status_filter)
            else:
                inst_sql += " AND install_status NOT IN ('Retired', 'Disposed')"

            inst_sql += (
                " AND LOWER(configuration_item) NOT IN ("
                "SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true"
                ")"
            )

            if sources:
                inst_sql += " AND source = ANY(%s)"
                inst_params.append(sources)
            if server_types and _virtual_platform_clauses:
                vp_or = " OR ".join(_virtual_platform_clauses)
                inst_sql += f" AND (server_type = ANY(%s) OR {vp_or})"
                inst_params.append(server_types)
                st_lower = [s.lower() for s in server_types]
                if any('linux' in s for s in st_lower):
                    inst_sql += " AND LOWER(vulnerability_type) NOT LIKE '%%hadoop%%'"
                    inst_sql += " AND LOWER(vulnerability_type) NOT LIKE '%%appliance%%'"
                    inst_sql += " AND LOWER(vulnerability_type) NOT LIKE 'windows%%'"
                if any('windows' in s and 'ms sql' not in s for s in st_lower):
                    inst_sql += " AND LOWER(vulnerability_type) != 'ms sql'"
            elif server_types:
                inst_sql += " AND server_type = ANY(%s)"
                inst_params.append(server_types)
                st_lower = [s.lower() for s in (server_types if isinstance(server_types, list) else [server_types])]
                if any('linux' in s for s in st_lower):
                    inst_sql += " AND LOWER(vulnerability_type) NOT LIKE '%%hadoop%%'"
                    inst_sql += " AND LOWER(vulnerability_type) NOT LIKE '%%appliance%%'"
                    inst_sql += " AND LOWER(vulnerability_type) NOT LIKE 'windows%%'"
                if any('windows' in s and 'ms sql' not in s for s in st_lower):
                    inst_sql += " AND LOWER(vulnerability_type) != 'ms sql'"
            elif _virtual_platform_clauses:
                inst_sql += " AND (" + " OR ".join(_virtual_platform_clauses) + ")"
            if severities:
                inst_sql += " AND severity = ANY(%s)"
                inst_params.append(severities)

            if hosting_locations:
                hl_clause, hl_params = _build_hosted_at_clause(hosting_locations)
                if hl_clause:
                    inst_sql += hl_clause
                    inst_params.extend(hl_params)

            if vulnerability_types:
                type_clauses = []
                type_params = []
                for vt in vulnerability_types:
                    if vt.lower() == 'os':
                        type_clauses.append(
                            "(LOWER(vulnerability_type) LIKE '%%os%%' AND LOWER(vulnerability_type) NOT LIKE '%%non%%os%%')"
                        )
                    else:
                        type_clauses.append("LOWER(vulnerability_type) LIKE %s")
                        type_params.append(f"%{vt.lower()}%")
                if type_clauses:
                    inst_sql += " AND (" + " OR ".join(type_clauses) + ")"
                    inst_params.extend(type_params)

            if aging:
                if aging == '0-60':
                    inst_sql += " AND first_found_at >= NOW() - INTERVAL '60 days'"
                elif aging == '60-90':
                    inst_sql += " AND first_found_at >= NOW() - INTERVAL '90 days' AND first_found_at < NOW() - INTERVAL '60 days'"
                elif aging == '90+':
                    inst_sql += " AND first_found_at < NOW() - INTERVAL '90 days'"

            inst_sql += f"""
                GROUP BY "InstanceName", "ServerType", "HostedAt"
                ORDER BY "RiskScore" DESC NULLS LAST
                LIMIT {top_n_capped}
            """

            logger.info("[Trace %s] INSTANCES RAW SQL:\n%s\nPARAMS: %s", trace_id, inst_sql, tuple(inst_params))
            rows, runtime_ms = pool.execute_query(sql=inst_sql, params=tuple(inst_params), timeout_seconds=30)
            logger.info("[Trace %s] instances query: %d rows in %.2fms", trace_id, len(rows), runtime_ms)

            # Status: Red if any Critical90plus > 0, Yellow if any High90plus > 0, Green otherwise
            has_critical90 = any(safe_int(r.get("Critical90plus", 0)) > 0 for r in rows)
            has_high90 = any(safe_int(r.get("High90plus", 0)) > 0 for r in rows)
            if has_critical90:
                inst_status = "Red"
                inst_expl = "One or more instances have Critical vulnerabilities older than 90 days — escalate immediately."
            elif has_high90:
                inst_status = "Yellow"
                inst_expl = "One or more instances have High vulnerabilities older than 90 days — plan urgent remediation."
            else:
                inst_status = "Green"
                inst_expl = "No Critical or High vulnerabilities past 90-day SLA threshold in top instances."

            inst_status_obj = StatusNExplanation(
                status=inst_status,
                explanation=inst_expl,
                metric_name="Instance Risk"
            )

            aggregated = _aggregate_instances_rows(rows)
            aggregated["primary_status"] = inst_status

            return APIResponseModel(
                status="success",
                projectsData=_format_for_frontend_table(rows),
                totalProjectCount=len(rows),
                issueCount={"total_count_dict": aggregated},
                failedProjects=None,
                projectName_fromUser="qualys_query_vulnerabilities (instances)",
                statusNExplanation=[inst_status_obj]
            )

        # ------------------------------------------------------------------
        # TRENDS MODE
        # ------------------------------------------------------------------
        else:  # mode == "trends"
            lookback = normalize_interval(lookback_period) or "12 months"

            # Detect comparison mode: when a single filter dimension has multiple values,
            # split the time series by that dimension (mirrors Jira/SonarQube per-project pattern).
            # compare_dim: 'server_type' | 'hosted_at' | None
            compare_dim = None
            if server_types and len(server_types) > 1:
                compare_dim = 'server_type'
            elif hosting_locations and len(hosting_locations) > 1:
                compare_dim = 'hosted_at'

            disc_filters = ""
            disc_params = []
            if install_status_filter:
                disc_filters += " AND install_status = %s"
                disc_params.append(install_status_filter)
            else:
                disc_filters += " AND install_status NOT IN ('Retired', 'Disposed')"
            disc_filters += (
                " AND LOWER(configuration_item) NOT IN ("
                "SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true"
                ")"
            )
            if sources:
                disc_filters += " AND source = ANY(%s)"
                disc_params.append(sources)
            if server_types and _virtual_platform_clauses:
                vp_or = " OR ".join(_virtual_platform_clauses)
                disc_filters += f" AND (server_type = ANY(%s) OR {vp_or})"
                disc_params.append(server_types)
                st_lower = [s.lower() for s in server_types]
                if any('linux' in s for s in st_lower):
                    disc_filters += " AND LOWER(vulnerability_type) NOT LIKE '%%hadoop%%'"
                    disc_filters += " AND LOWER(vulnerability_type) NOT LIKE '%%appliance%%'"
                    disc_filters += " AND LOWER(vulnerability_type) NOT LIKE 'windows%%'"
                if any('windows' in s and 'ms sql' not in s for s in st_lower):
                    disc_filters += " AND LOWER(vulnerability_type) != 'ms sql'"
            elif server_types:
                disc_filters += " AND server_type = ANY(%s)"
                disc_params.append(server_types)
                st_lower = [s.lower() for s in (server_types if isinstance(server_types, list) else [server_types])]
                if any('linux' in s for s in st_lower):
                    disc_filters += " AND LOWER(vulnerability_type) NOT LIKE '%%hadoop%%'"
                    disc_filters += " AND LOWER(vulnerability_type) NOT LIKE '%%appliance%%'"
                    disc_filters += " AND LOWER(vulnerability_type) NOT LIKE 'windows%%'"
                if any('windows' in s and 'ms sql' not in s for s in st_lower):
                    disc_filters += " AND LOWER(vulnerability_type) != 'ms sql'"
            elif _virtual_platform_clauses:
                disc_filters += " AND (" + " OR ".join(_virtual_platform_clauses) + ")"
            if severities:
                disc_filters += " AND severity = ANY(%s)"
                disc_params.append(severities)
            # hosting_locations (was completely missing from trends disc CTE)
            if hosting_locations:
                hl_clause, hl_p = _build_hosted_at_clause(hosting_locations)
                if hl_clause:
                    disc_filters += hl_clause
                    disc_params.extend(hl_p)
            # vulnerability_types (was completely missing from trends disc CTE)
            if vulnerability_types:
                type_clauses = []
                type_params = []
                for vt in vulnerability_types:
                    if vt.lower() == 'os':
                        type_clauses.append(
                            "(LOWER(vulnerability_type) LIKE '%%os%%'"
                            " AND LOWER(vulnerability_type) NOT LIKE '%%non%%os%%')"
                        )
                    else:
                        type_clauses.append("LOWER(vulnerability_type) LIKE %s")
                        type_params.append(f"%{vt.lower()}%")
                if type_clauses:
                    disc_filters += " AND (" + " OR ".join(type_clauses) + ")"
                    disc_params.extend(type_params)

            fixed_filters = ""
            fixed_params = []
            if install_status_filter:
                fixed_filters += " AND install_status = %s"
                fixed_params.append(install_status_filter)
            else:
                fixed_filters += " AND install_status NOT IN ('Retired', 'Disposed')"
            # is_exempt_from_patch (was in disc but missing from fixed — fix asymmetry)
            fixed_filters += (
                " AND LOWER(configuration_item) NOT IN ("
                "SELECT LOWER(name) FROM assets WHERE deleted_at IS NULL AND is_exempt_from_patch = true"
                ")"
            )
            if sources:
                fixed_filters += " AND source = ANY(%s)"
                fixed_params.append(sources)
            if server_types and _virtual_platform_clauses:
                vp_or = " OR ".join(_virtual_platform_clauses)
                fixed_filters += f" AND (server_type = ANY(%s) OR {vp_or})"
                fixed_params.append(server_types)
                st_lower = [s.lower() for s in server_types]
                if any('linux' in s for s in st_lower):
                    fixed_filters += " AND LOWER(vulnerability_type) NOT LIKE '%%hadoop%%'"
                    fixed_filters += " AND LOWER(vulnerability_type) NOT LIKE '%%appliance%%'"
                    fixed_filters += " AND LOWER(vulnerability_type) NOT LIKE 'windows%%'"
                if any('windows' in s and 'ms sql' not in s for s in st_lower):
                    fixed_filters += " AND LOWER(vulnerability_type) != 'ms sql'"
            elif server_types:
                fixed_filters += " AND server_type = ANY(%s)"
                fixed_params.append(server_types)
                st_lower = [s.lower() for s in (server_types if isinstance(server_types, list) else [server_types])]
                if any('linux' in s for s in st_lower):
                    fixed_filters += " AND LOWER(vulnerability_type) NOT LIKE '%%hadoop%%'"
                    fixed_filters += " AND LOWER(vulnerability_type) NOT LIKE '%%appliance%%'"
                    fixed_filters += " AND LOWER(vulnerability_type) NOT LIKE 'windows%%'"
                if any('windows' in s and 'ms sql' not in s for s in st_lower):
                    fixed_filters += " AND LOWER(vulnerability_type) != 'ms sql'"
            elif _virtual_platform_clauses:
                fixed_filters += " AND (" + " OR ".join(_virtual_platform_clauses) + ")"
            # severities (was in disc but missing from fixed — fix asymmetry)
            if severities:
                fixed_filters += " AND severity = ANY(%s)"
                fixed_params.append(severities)
            # hosting_locations (was completely missing from trends fixed CTE)
            if hosting_locations:
                hl_clause, hl_p = _build_hosted_at_clause(hosting_locations)
                if hl_clause:
                    fixed_filters += hl_clause
                    fixed_params.extend(hl_p)
            # vulnerability_types (was completely missing from trends fixed CTE)
            if vulnerability_types:
                type_clauses = []
                type_params = []
                for vt in vulnerability_types:
                    if vt.lower() == 'os':
                        type_clauses.append(
                            "(LOWER(vulnerability_type) LIKE '%%os%%'"
                            " AND LOWER(vulnerability_type) NOT LIKE '%%non%%os%%')"
                        )
                    else:
                        type_clauses.append("LOWER(vulnerability_type) LIKE %s")
                        type_params.append(f"%{vt.lower()}%")
                if type_clauses:
                    fixed_filters += " AND (" + " OR ".join(type_clauses) + ")"
                    fixed_params.extend(type_params)

            # Build SQL conditionally based on compare_dim
            if compare_dim == 'server_type':
                dim_col = "server_type"
                dim_sel = "server_type"
                dim_grp = "server_type"
            elif compare_dim == 'hosted_at':
                dim_col = "hosted_at"
                dim_sel = f"{_HOSTED_AT_LABEL_EXPR} AS hosted_at"
                dim_grp = _HOSTED_AT_LABEL_EXPR
            else:
                dim_col = dim_sel = dim_grp = None

            if compare_dim:
                sql = f"""
                    WITH disc AS (
                        SELECT DATE_TRUNC(%s, first_found_at)::date AS period,
                               {dim_sel},
                               COUNT(*) AS discovered,
                               COUNT(*) FILTER (WHERE severity = '5 - Critical') AS critical_disc,
                               COUNT(*) FILTER (WHERE severity = '4 - High')     AS high_disc
                        FROM vulnerability_findings
                        WHERE deleted_at IS NULL
                          AND first_found_at >= NOW() - %s::interval
                          {disc_filters}
                        GROUP BY period, {dim_grp}
                    ),
                    fixed AS (
                        SELECT DATE_TRUNC(%s, last_found_at)::date AS period,
                               {dim_sel},
                               COUNT(*) AS fixed,
                               COUNT(*) FILTER (WHERE severity = '5 - Critical') AS critical_fix,
                               COUNT(*) FILTER (WHERE severity = '4 - High')     AS high_fix
                        FROM vulnerability_findings
                        WHERE deleted_at IS NULL
                          AND status = 'Fixed'
                          AND last_found_at >= NOW() - %s::interval
                          {fixed_filters}
                        GROUP BY period, {dim_grp}
                    ),
                    combined AS (
                        SELECT COALESCE(d.period, f.period)                 AS period,
                               COALESCE(d.{dim_col}, f.{dim_col})           AS {dim_col},
                               COALESCE(d.discovered, 0)                    AS discovered_count,
                               COALESCE(d.critical_disc, 0)                 AS critical_discovered,
                               COALESCE(d.high_disc, 0)                     AS high_discovered,
                               COALESCE(f.fixed, 0)                         AS fixed_count,
                               COALESCE(f.critical_fix, 0)                  AS critical_fixed,
                               COALESCE(f.high_fix, 0)                      AS high_fixed
                        FROM disc d
                        FULL OUTER JOIN fixed f
                          ON d.period = f.period AND d.{dim_col} = f.{dim_col}
                    )
                    SELECT period, {dim_col},
                           discovered_count, critical_discovered, high_discovered,
                           fixed_count, critical_fixed, high_fixed,
                           SUM(discovered_count) OVER (PARTITION BY {dim_col} ORDER BY period)
                             - SUM(fixed_count) OVER (PARTITION BY {dim_col} ORDER BY period) AS net_open
                    FROM combined
                    ORDER BY period, {dim_col}
                """
            else:
                sql = f"""
                    WITH disc AS (
                        SELECT DATE_TRUNC(%s, first_found_at)::date AS period,
                               COUNT(*) AS discovered,
                               COUNT(*) FILTER (WHERE severity = '5 - Critical') AS critical_disc,
                               COUNT(*) FILTER (WHERE severity = '4 - High')     AS high_disc
                        FROM vulnerability_findings
                        WHERE deleted_at IS NULL
                          AND first_found_at >= NOW() - %s::interval
                          {disc_filters}
                        GROUP BY period
                    ),
                    fixed AS (
                        SELECT DATE_TRUNC(%s, last_found_at)::date AS period,
                               COUNT(*) AS fixed,
                               COUNT(*) FILTER (WHERE severity = '5 - Critical') AS critical_fix,
                               COUNT(*) FILTER (WHERE severity = '4 - High')     AS high_fix
                        FROM vulnerability_findings
                        WHERE deleted_at IS NULL
                          AND status = 'Fixed'
                          AND last_found_at >= NOW() - %s::interval
                          {fixed_filters}
                        GROUP BY period
                    ),
                    combined AS (
                        SELECT COALESCE(d.period, f.period)         AS period,
                               COALESCE(d.discovered, 0)            AS discovered_count,
                               COALESCE(d.critical_disc, 0)         AS critical_discovered,
                               COALESCE(d.high_disc, 0)             AS high_discovered,
                               COALESCE(f.fixed, 0)                 AS fixed_count,
                               COALESCE(f.critical_fix, 0)          AS critical_fixed,
                               COALESCE(f.high_fix, 0)              AS high_fixed
                        FROM disc d
                        FULL OUTER JOIN fixed f ON d.period = f.period
                    )
                    SELECT period,
                           discovered_count,
                           critical_discovered,
                           high_discovered,
                           fixed_count,
                           critical_fixed,
                           high_fixed,
                           SUM(discovered_count) OVER (ORDER BY period)
                             - SUM(fixed_count) OVER (ORDER BY period) AS net_open
                    FROM combined
                    ORDER BY period
                """

            all_params = [unit, lookback] + disc_params + [unit, lookback] + fixed_params
            logger.info("[Trace %s] TRENDS RAW SQL:\n%s\nPARAMS: %s", trace_id, sql, tuple(all_params))
            rows, runtime_ms = pool.execute_query(sql=sql, params=tuple(all_params), timeout_seconds=30)
            logger.info("[Trace %s] trends query: %d rows in %.2fms", trace_id, len(rows), runtime_ms)

            # Convert date objects to ISO strings for JSON serialisation.
            # Also track raw date objects per dimension value for forecast arithmetic.
            historical = []
            rows_by_dim = {}  # dim_val -> list of rows (with raw period for forecast)
            raw_last_period = None  # for non-comparison forecast
            for r in rows:
                row = dict(r)
                raw_period = row.get("period")  # date object from DB (before isoformat)
                if hasattr(raw_period, "isoformat"):
                    row["period"] = raw_period.isoformat()
                    raw_last_period = raw_period  # updated each iteration; last row wins
                row.setdefault("critical_discovered", 0)
                row.setdefault("high_discovered", 0)
                row.setdefault("critical_fixed", 0)
                row.setdefault("high_fixed", 0)
                row.update({"yhat": None, "yhat_lower": None, "yhat_upper": None})
                if compare_dim:
                    dim_val = row.get(dim_col)
                    if dim_val not in rows_by_dim:
                        rows_by_dim[dim_val] = []
                    rows_by_dim[dim_val].append({"_raw_period": raw_period, **row})
                historical.append(row)

            # Simple linear forecast (per-dimension in comparison mode)
            forecast_rows = []
            if forecast_periods > 0:
                if compare_dim:
                    for dim_val, dim_rows in rows_by_dim.items():
                        if len(dim_rows) < 2:
                            continue
                        disc_vals = [safe_int(r["discovered_count"]) for r in dim_rows]
                        slope = (disc_vals[-1] - disc_vals[0]) / (len(disc_vals) - 1)
                        last_val = disc_vals[-1]
                        last_period = dim_rows[-1]["_raw_period"]
                        for i in range(1, forecast_periods + 1):
                            if unit == "week":
                                future_date = last_period + timedelta(weeks=i)
                            else:
                                _m = last_period.month - 1 + i
                                future_date = last_period.replace(
                                    year=last_period.year + _m // 12,
                                    month=_m % 12 + 1,
                                    day=1
                                )
                            forecast_rows.append({
                                "period": future_date.isoformat(),
                                dim_col: dim_val,
                                "discovered_count": None,
                                "critical_discovered": None,
                                "high_discovered": None,
                                "fixed_count": None,
                                "critical_fixed": None,
                                "high_fixed": None,
                                "net_open": None,
                                "yhat": round(max(0, last_val + slope * i)),
                                "yhat_lower": None,
                                "yhat_upper": None,
                            })
                elif len(historical) >= 2 and raw_last_period is not None:
                    disc_vals = [safe_int(r["discovered_count"]) for r in historical]
                    slope = (disc_vals[-1] - disc_vals[0]) / (len(disc_vals) - 1)
                    last_val = disc_vals[-1]
                    for i in range(1, forecast_periods + 1):
                        if unit == "week":
                            future_date = raw_last_period + timedelta(weeks=i)
                        else:
                            _m = raw_last_period.month - 1 + i
                            future_date = raw_last_period.replace(
                                year=raw_last_period.year + _m // 12,
                                month=_m % 12 + 1,
                                day=1
                            )
                        forecast_rows.append({
                            "period": future_date.isoformat(),
                            "discovered_count": None,
                            "critical_discovered": None,
                            "high_discovered": None,
                            "fixed_count": None,
                            "critical_fixed": None,
                            "high_fixed": None,
                            "net_open": None,
                            "yhat": round(max(0, last_val + slope * i)),
                            "yhat_lower": None,
                            "yhat_upper": None,
                        })

            all_records = (historical + forecast_rows)[:300]

            # Compute status — one entry per dimension value in comparison mode
            if compare_dim:
                dim_values = sorted(rows_by_dim.keys(), key=lambda v: str(v))
                status_list = []
                for dim_val in dim_values:
                    dim_records = [r for r in historical if r.get(dim_col) == dim_val]
                    t_status, t_expl = _compute_trend_status(dim_records)
                    c_status, c_expl = _compute_cumulative_status(dim_records)
                    worst = ('Red' if 'Red' in (t_status, c_status)
                             else ('Yellow' if 'Yellow' in (t_status, c_status) else 'Green'))
                    status_list.append(StatusNExplanation(
                        status=worst,
                        explanation=f"{t_expl}. {c_expl}",
                        metric_name=str(dim_val)
                    ))
                # Sort worst first so LLM leads with most critical
                status_list.sort(key=lambda s: {'Red': 0, 'Yellow': 1, 'Green': 2}.get(s.status, 3))
            else:
                trend_status, trend_expl = _compute_trend_status(historical)
                cumul_status, cumul_expl = _compute_cumulative_status(historical)
                status_list = [
                    StatusNExplanation(status=trend_status, explanation=trend_expl, metric_name="Discovery Trend"),
                    StatusNExplanation(status=cumul_status, explanation=cumul_expl, metric_name="Net Backlog"),
                ]

            # Build descriptive label for projectName_fromUser
            if compare_dim == 'server_type':
                proj_label = " vs ".join(server_types)
            elif compare_dim == 'hosted_at':
                proj_label = " vs ".join(hosting_locations)
            else:
                filter_parts = []
                if server_types:
                    filter_parts.append(", ".join(server_types))
                if hosting_locations:
                    filter_parts.append(", ".join(hosting_locations))
                if sources:
                    filter_parts.append(", ".join(sources))
                if severities:
                    filter_parts.append(", ".join(severities))
                proj_label = " | ".join(filter_parts) if filter_parts else "All Infrastructure"

            # Return table format for comparison (one row per period×dimension),
            # chart format for single-dimension (unchanged behaviour).
            if compare_dim:
                headers = ["period", dim_col, "discovered_count", "critical_discovered",
                           "high_discovered", "fixed_count", "critical_fixed", "high_fixed",
                           "net_open", "yhat", "yhat_lower", "yhat_upper"]
                projects_data = {"format": "table", "headers": headers, "rows": all_records}
            else:
                projects_data = _format_for_frontend_chart(
                    all_records,
                    x_key="period",
                    y_keys=["discovered_count", "critical_discovered", "high_discovered",
                            "fixed_count", "critical_fixed", "high_fixed",
                            "net_open", "yhat", "yhat_lower", "yhat_upper"],
                    chart_type="line"
                )

            worst_status = status_list[0].status if status_list else "Green"
            aggregated = _aggregate_trends_rows(historical, compare_dim)
            aggregated["primary_status"] = worst_status

            return APIResponseModel(
                status="success",
                projectsData=projects_data,
                totalProjectCount=len(all_records),
                issueCount={"total_count_dict": aggregated},
                failedProjects=None,
                projectName_fromUser=f"qualys vulnerability trends — {proj_label}",
                statusNExplanation=status_list
            )

    except Exception as e:
        logger.error("[Trace %s] ❌ Error query_vulnerabilities_impl mode=%s: %s", trace_id, mode, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=f"qualys_query_vulnerabilities ({mode})",
            statusNExplanation=None,
            errorMsg=f"Error in query_vulnerabilities_impl ({mode}): {str(e)}"
        )


# =============================================================
# CONSOLIDATED IMPL — query_infrastructure_impl (assets + footprint + supportability)
# Replaces: get_cmdb_assets_impl, get_cmdb_weighted_asset_footprint_impl,
#           get_supportability_distribution_impl
# =============================================================

def query_infrastructure_impl(
    mode: str = "assets",
    server_types: list = None,
    hosting_locations: list = None,
    install_status: str = "all",
) -> APIResponseModel:
    """
    Consolidated multi-mode infrastructure query.

    mode='assets':         Asset count grouped by ServerType × Location from public.assets.
    mode='footprint':      Hosting distribution (Location, AssetCount, Percentage).
    mode='supportability': OS lifecycle status (ServerType, support_bucket, asset_count).
    """
    trace_id = str(uuid.uuid4())

    logger.info(
        "[Trace %s] query_infrastructure_impl CALLED | mode=%s | raw params: "
        "server_types=%s, hosting_locations=%s, install_status=%s",
        trace_id, mode, server_types, hosting_locations, install_status,
    )

    install_status_filter = install_status if install_status and install_status.lower() != "all" else None

    try:
        pool = DatabaseClient.from_pool()
        params = []

        # ------------------------------------------------------------------
        # ASSETS MODE
        # ------------------------------------------------------------------
        if mode == "assets":
            sql = """
                SELECT a.type                          AS "ServerType",
                       CASE
                           WHEN a.hosted_at IS NULL
                                OR LOWER(TRIM(a.hosted_at)) IN ('', 'on-prem', 'syntax', 'invia', 'jcvcenter01')
                                OR LOWER(TRIM(a.hosted_at)) LIKE 'jcvcenter01.%%'
                           THEN 'OnPrem'
                           ELSE a.hosted_at
                       END                             AS "Location",
                       COUNT(*)                        AS asset_count
                FROM assets a
                WHERE a.deleted_at IS NULL
            """
            if install_status_filter:
                sql += " AND a.install_status = %s"
                params.append(install_status_filter)
            else:
                sql += " AND a.install_status NOT IN ('Retired', 'Disposed')"
            if server_types:
                st_list = _to_list(normalize_server_types(server_types))
                if st_list:
                    sql += " AND a.type = ANY(%s)"
                    params.append(st_list)
            if hosting_locations:
                hl_list = [str(l).strip() for l in hosting_locations]
                sql += """
                    AND CASE
                            WHEN a.hosted_at IS NULL
                                 OR LOWER(TRIM(a.hosted_at)) IN ('', 'on-prem', 'syntax', 'invia', 'jcvcenter01')
                                 OR LOWER(TRIM(a.hosted_at)) LIKE 'jcvcenter01.%%'
                            THEN 'OnPrem'
                            ELSE a.hosted_at
                        END = ANY(%s)"""
                params.append(hl_list)
            sql += ' GROUP BY "ServerType", "Location" ORDER BY asset_count DESC LIMIT 300'

            logger.info("[Trace %s] ASSETS RAW SQL:\n%s\nPARAMS: %s", trace_id, sql, tuple(params))
            rows, runtime_ms = pool.execute_query(sql=sql, params=tuple(params), timeout_seconds=30)
            logger.info("[Trace %s] assets query: %d rows in %.2fms", trace_id, len(rows), runtime_ms)

            status_val, explanation = _compute_informational_status(rows, "CMDB Assets")
            return APIResponseModel(
                status="success",
                projectsData=_format_for_frontend_table(rows),
                totalProjectCount=len(rows),
                issueCount=None,
                failedProjects=None,
                projectName_fromUser="qualys_query_infrastructure (assets)",
                statusNExplanation=[StatusNExplanation(status=status_val, explanation=explanation)]
            )

        # ------------------------------------------------------------------
        # FOOTPRINT MODE
        # ------------------------------------------------------------------
        elif mode == "footprint":
            sql = """
                SELECT CASE
                           WHEN a.hosted_at IS NULL
                                OR LOWER(TRIM(a.hosted_at)) IN ('', 'on-prem', 'syntax', 'invia', 'jcvcenter01')
                                OR LOWER(TRIM(a.hosted_at)) LIKE 'jcvcenter01.%%'
                           THEN 'OnPrem'
                           ELSE a.hosted_at
                       END                                        AS "Location",
                       COUNT(*)                                   AS asset_count,
                       ROUND(
                           100.0 * COUNT(*) / NULLIF(SUM(COUNT(*)) OVER (), 0),
                           1
                       )                                          AS "Percentage"
                FROM assets a
                WHERE a.deleted_at IS NULL
            """
            if install_status_filter:
                sql += " AND a.install_status = %s"
                params.append(install_status_filter)
            else:
                sql += " AND a.install_status NOT IN ('Retired', 'Disposed')"
            if server_types:
                st_list = _to_list(normalize_server_types(server_types))
                if st_list:
                    sql += " AND a.type = ANY(%s)"
                    params.append(st_list)
            if hosting_locations:
                hl_list = [str(l).strip() for l in hosting_locations]
                sql += """
                    AND CASE
                            WHEN a.hosted_at IS NULL
                                 OR LOWER(TRIM(a.hosted_at)) IN ('', 'on-prem', 'syntax', 'invia', 'jcvcenter01')
                                 OR LOWER(TRIM(a.hosted_at)) LIKE 'jcvcenter01.%%'
                            THEN 'OnPrem'
                            ELSE a.hosted_at
                        END = ANY(%s)"""
                params.append(hl_list)
            sql += ' GROUP BY "Location" ORDER BY asset_count DESC LIMIT 300'

            logger.info("[Trace %s] FOOTPRINT RAW SQL:\n%s\nPARAMS: %s", trace_id, sql, tuple(params))
            rows, runtime_ms = pool.execute_query(sql=sql, params=tuple(params), timeout_seconds=30)
            logger.info("[Trace %s] footprint query: %d rows in %.2fms", trace_id, len(rows), runtime_ms)

            status_val, explanation = _compute_informational_status(rows, "Asset Footprint")
            return APIResponseModel(
                status="success",
                projectsData=_format_for_frontend_table(rows),
                totalProjectCount=len(rows),
                issueCount=None,
                failedProjects=None,
                projectName_fromUser="qualys_query_infrastructure (footprint)",
                statusNExplanation=[StatusNExplanation(status=status_val, explanation=explanation)]
            )

        # ------------------------------------------------------------------
        # SUPPORTABILITY MODE
        # ------------------------------------------------------------------
        else:  # mode == "supportability"
            sql = """
                SELECT a.type AS "ServerType",
                       CASE
                           WHEN a.is_os_supported = false          THEN 'OutOfSupport'
                           WHEN a.os_end_of_support_at IS NOT NULL
                                AND a.os_end_of_support_at <= NOW() + INTERVAL '90 days'
                                                                   THEN '<90Days'
                           ELSE 'Supported'
                       END AS support_bucket,
                       COUNT(*) AS asset_count
                FROM assets a
                WHERE a.deleted_at IS NULL
            """
            if install_status_filter:
                sql += " AND a.install_status = %s"
                params.append(install_status_filter)
            else:
                sql += " AND a.install_status NOT IN ('Retired', 'Disposed')"
            if server_types:
                st_list = _to_list(normalize_server_types(server_types))
                if st_list:
                    sql += " AND a.type = ANY(%s)"
                    params.append(st_list)
            sql += """
                GROUP BY "ServerType", support_bucket
                ORDER BY
                    CASE support_bucket
                        WHEN 'OutOfSupport' THEN 1
                        WHEN '<90Days'      THEN 2
                        ELSE 3
                    END,
                    asset_count DESC
                LIMIT 300
            """

            logger.info("[Trace %s] SUPPORTABILITY RAW SQL:\n%s\nPARAMS: %s", trace_id, sql, tuple(params))
            rows, runtime_ms = pool.execute_query(sql=sql, params=tuple(params), timeout_seconds=30)
            logger.info("[Trace %s] supportability query: %d rows in %.2fms", trace_id, len(rows), runtime_ms)

            status_val, explanation = _compute_supportability_status(rows)
            return APIResponseModel(
                status="success",
                projectsData=_format_for_frontend_table(rows),
                totalProjectCount=len(rows),
                issueCount=None,
                failedProjects=None,
                projectName_fromUser="qualys_query_infrastructure (supportability)",
                statusNExplanation=[StatusNExplanation(status=status_val, explanation=explanation)]
            )

    except Exception as e:
        logger.error("[Trace %s] ❌ Error query_infrastructure_impl mode=%s: %s", trace_id, mode, e, exc_info=True)
        return APIResponseModel(
            status="error",
            projectsData={"records": []},
            totalProjectCount=0,
            issueCount=None,
            failedProjects=None,
            projectName_fromUser=f"qualys_query_infrastructure ({mode})",
            statusNExplanation=None,
            errorMsg=f"Error in query_infrastructure_impl ({mode}): {str(e)}"
        )