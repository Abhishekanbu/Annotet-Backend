package annotetpulse.authz

import future.keywords.if
import future.keywords.in
import future.keywords.contains

# Defaults
default allow := false

# Main allow rule
allow if {
    count(user_groups) > 0
    count(allowed_mcp_servers_set) > 0
}

# Extract valid groups from token (case-insensitive matching)
# Kong/Okta JWT may send groups with different casing than data.json keys.
# e.g. JWT: "SSO_ANNOTETPULSE_ADMIN" vs data.json: "SSO_AnnotetPulse_Admin"
# We match case-insensitively and return the DATA.JSON key (canonical casing).
user_groups := [key |
    g := input.token.groups[_]
    some key
    data.group_permissions[key]
    lower(g) == lower(key)
]

# Valid groups in data
valid_groups := {group | data.group_permissions[group]}

# Allowed MCP servers (deduplicated)
allowed_mcp_servers_set contains server if {
    group := user_groups[_]
    server := data.group_permissions[group].mcp_servers[_]
}

# Allowed features (deduplicated)
allowed_features_set contains feature if {
    group := user_groups[_]
    feature := data.group_permissions[group].features[_]
}

# Domain: "all" wins over specific
allowed_domain := "all" if {
    some group in user_groups
    data.group_permissions[group].domain == "all"
}

allowed_domain := domain if {
    not has_all_domain
    domains := {d | group := user_groups[_]; d := data.group_permissions[group].domain}
    count(domains) == 1
    domain := [d | d := domains[_]][0]
}

allowed_domain := "multiple" if {
    not has_all_domain
    domains := {d | group := user_groups[_]; d := data.group_permissions[group].domain}
    count(domains) > 1
}

has_all_domain if {
    some group in user_groups
    data.group_permissions[group].domain == "all"
}

# Specific domains (when not "all")
allowed_domains := domains if {
    not has_all_domain
    domains := {d | group := user_groups[_]; d := data.group_permissions[group].domain}
}

allowed_domains := {"all"} if {
    has_all_domain
}

# MCP server access check
mcp_server_allowed(server) if {
    server in allowed_mcp_servers_set
}

# Full authorization response
authorization := {
    "allow": allow,
    "user_id": input.token.sub,
    "groups": user_groups,
    "mcp_servers": [s | s := allowed_mcp_servers_set[_]],
    "features": [f | f := allowed_features_set[_]],
    "domain": allowed_domain,
    "domains": [d | d := allowed_domains[_]]
}

# Tool-specific authorization
tool_authorization := {
    "allow": tool_allow,
    "mcp_server": input.mcp_server,
    "domain": allowed_domain,
    "reason": tool_reason
}

tool_allow if {
    allow
    mcp_server_allowed(input.mcp_server)
}

tool_reason := "Authorized" if { tool_allow }
tool_reason := sprintf("MCP server '%s' not allowed. Permitted: %v", [input.mcp_server, allowed_mcp_servers_set]) if {
    allow
    not mcp_server_allowed(input.mcp_server)
}
tool_reason := "User not authorized" if { not allow }
