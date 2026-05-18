# Database Table Questions

Generated from the live Postgres schema. Total base tables: 67. Populated tables: 29. Empty tables: 38.

Each table has five candidate natural-language questions that can be used for demos, testing, dashboards, or agent evaluation.

## `annotetreporting.card_cache` (74 rows)
Columns: id, card_type, project_name, platform, cache_data, created_at, expires_at, hit_count, time_period
1. Which user questions are most common and most reusable from cache or session history?
2. What cache hit rate or reuse pattern is visible by question type and time period?
3. Which cached answers are expired, stale, or rarely used?
4. What feedback patterns appear across user sessions and conversations?
5. Which sessions or cached responses should be reviewed to improve answer quality?

## `annotetreporting.permission_policy` (0 rows)
Columns: id, policy_data, updated_by, updated_at, created_at
1. Which users, profiles, roles, or groups are active and fully configured?
2. Which users or groups have access to which tool servers or policies?
3. Which profile records are missing display name, email, phone, or Teams identity?
4. How are users distributed by department, role, or ownership responsibility?
5. Which access records need cleanup because they are inactive, incomplete, or stale?

## `annotetreporting.scorecard_config_history` (0 rows)
Columns: id, scorecard_type, config, replaced_at, replaced_by
1. Which scorecard config history records are enabled, current, and recently updated?
2. Which configuration values are missing, invalid, duplicated, or still using defaults?
3. Who last updated the configuration and when?
4. Which policies or settings affect alerts, imports, retention, or notification behavior?
5. What changes are needed before these configurations are production-ready?

## `annotetreporting.scorecard_configs` (0 rows)
Columns: scorecard_type, config, updated_by, updated_at
1. Which scorecard configs records are enabled, current, and recently updated?
2. Which configuration values are missing, invalid, duplicated, or still using defaults?
3. Who last updated the configuration and when?
4. Which policies or settings affect alerts, imports, retention, or notification behavior?
5. What changes are needed before these configurations are production-ready?

## `annotetreporting.user_cache` (84 rows)
Columns: id, user_question, user_answer, cache_used, ts_last_used, ts_epoch_expired, ts_epoch_created, dt_last_used, dt_created, cache_answer_id_used, metadata
1. Which user questions are most common and most reusable from cache or session history?
2. What cache hit rate or reuse pattern is visible by question type and time period?
3. Which cached answers are expired, stale, or rarely used?
4. What feedback patterns appear across user sessions and conversations?
5. Which sessions or cached responses should be reviewed to improve answer quality?

## `annotetreporting.user_cache_prod` (0 rows)
Columns: id, user_question, user_answer, cache_used, ts_last_used, ts_epoch_expired, ts_epoch_created, dt_last_used, dt_created, cache_answer_id_used
1. Which user questions are most common and most reusable from cache or session history?
2. What cache hit rate or reuse pattern is visible by question type and time period?
3. Which cached answers are expired, stale, or rarely used?
4. What feedback patterns appear across user sessions and conversations?
5. Which sessions or cached responses should be reviewed to improve answer quality?

## `annotetreporting.user_role_groups` (0 rows)
Columns: id, group_name, allowed_tool_servers, group_active, created_at, last_updated_at
1. Which users, profiles, roles, or groups are active and fully configured?
2. Which users or groups have access to which tool servers or policies?
3. Which profile records are missing display name, email, phone, or Teams identity?
4. How are users distributed by department, role, or ownership responsibility?
5. Which access records need cleanup because they are inactive, incomplete, or stale?

## `annotetreporting.user_sessions` (280 rows)
Columns: id, session_id, user_email, conversation_id, question, answer, created_at, feedback, session_expire_ts, metadata
1. Which user questions are most common and most reusable from cache or session history?
2. What cache hit rate or reuse pattern is visible by question type and time period?
3. Which cached answers are expired, stale, or rarely used?
4. What feedback patterns appear across user sessions and conversations?
5. Which sessions or cached responses should be reviewed to improve answer quality?

## `public.actual_applications` (8 rows)
Columns: application_id, application_name, jira_team_name
1. Which applications exist by owner, domain, criticality, hosting location, and status?
2. Which applications are missing ownership, classification, mapping, or source metadata?
3. How do application records connect to Jira teams, performance data, quality data, and vulnerabilities?
4. Which applications are inactive, deleted, archived, or potentially duplicated?
5. Which applications should be prioritized based on business criticality and risk signals?

## `public.alembic_version` (1 rows)
Columns: version_num
1. What is the current row count and freshness of `public.alembic_version`?
2. what are the most important dimensions to group `public.alembic_version` by from its columns?
3. which records in `public.alembic_version` look incomplete, stale, duplicated, or inconsistent?
4. what dashboard metric or KPI should be created from `public.alembic_version`?
5. how does `public.alembic_version` connect to related application, project, user, or sync tables?

## `public.alert_app_project_mapping` (30 rows)
Columns: app_name, display_name, sonarqube_keys
1. Which alert metrics and dashboards are configured, enabled, and actively monitored?
2. Which thresholds, operators, and cooldowns are most likely to create noisy alerts?
3. Which channels are enabled for alert delivery, and where are notification failures happening?
4. Which alerts have no conditions, scopes, or owners configured yet?
5. How often do alert evaluations breach thresholds by dashboard and scope?

## `public.alert_channel_configs` (4 rows)
Columns: channel, enabled, vault_path, config, updated_at
1. Which alert metrics and dashboards are configured, enabled, and actively monitored?
2. Which thresholds, operators, and cooldowns are most likely to create noisy alerts?
3. Which channels are enabled for alert delivery, and where are notification failures happening?
4. Which alerts have no conditions, scopes, or owners configured yet?
5. How often do alert evaluations breach thresholds by dashboard and scope?

## `public.alert_conditions` (0 rows)
Columns: id, alert_config_id, metric_key, operator, threshold, sort_order, created_at, updated_at
1. Which alert metrics and dashboards are configured, enabled, and actively monitored?
2. Which thresholds, operators, and cooldowns are most likely to create noisy alerts?
3. Which channels are enabled for alert delivery, and where are notification failures happening?
4. Which alerts have no conditions, scopes, or owners configured yet?
5. How often do alert evaluations breach thresholds by dashboard and scope?

## `public.alert_configs` (0 rows)
Columns: id, metric_key, dashboard_key, display_name, scope, operator, threshold, eval_interval_min, cooldown_min, is_active, channels, version ...
1. Which alert metrics and dashboards are configured, enabled, and actively monitored?
2. Which thresholds, operators, and cooldowns are most likely to create noisy alerts?
3. Which channels are enabled for alert delivery, and where are notification failures happening?
4. Which alerts have no conditions, scopes, or owners configured yet?
5. How often do alert evaluations breach thresholds by dashboard and scope?

## `public.alert_dashboard_configs` (1 rows)
Columns: dashboard_key, label, icon, color, source_label, scopes, is_framework, created_at, updated_at
1. Which alert metrics and dashboards are configured, enabled, and actively monitored?
2. Which thresholds, operators, and cooldowns are most likely to create noisy alerts?
3. Which channels are enabled for alert delivery, and where are notification failures happening?
4. Which alerts have no conditions, scopes, or owners configured yet?
5. How often do alert evaluations breach thresholds by dashboard and scope?

## `public.alert_metric_definitions` (12 rows)
Columns: metric_key, dashboard_key, label, icon, unit, handler_type, handler_config, default_operator, default_threshold, version, created_at
1. Which alert metrics and dashboards are configured, enabled, and actively monitored?
2. Which thresholds, operators, and cooldowns are most likely to create noisy alerts?
3. Which channels are enabled for alert delivery, and where are notification failures happening?
4. Which alerts have no conditions, scopes, or owners configured yet?
5. How often do alert evaluations breach thresholds by dashboard and scope?

## `public.alert_notification_log` (0 rows)
Columns: id, alert_config_id, metric_key, dashboard_key, scope, display_name, evaluated_at, metric_value, threshold, operator, outcome, channels_sent ...
1. Which alert metrics and dashboards are configured, enabled, and actively monitored?
2. Which thresholds, operators, and cooldowns are most likely to create noisy alerts?
3. Which channels are enabled for alert delivery, and where are notification failures happening?
4. Which alerts have no conditions, scopes, or owners configured yet?
5. How often do alert evaluations breach thresholds by dashboard and scope?

## `public.application_mappings` (0 rows)
Columns: id, created_at, updated_at, deleted_at, application_id, source, app_identifier, app_name, source_url
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.application_operational_metrics` (0 rows)
Columns: id, created_at, updated_at, deleted_at, archived_at, source, source_identifier, app_identifier, metric_type, state, priority, record_number ...
1. Which applications exist by owner, domain, criticality, hosting location, and status?
2. Which applications are missing ownership, classification, mapping, or source metadata?
3. How do application records connect to Jira teams, performance data, quality data, and vulnerabilities?
4. Which applications are inactive, deleted, archived, or potentially duplicated?
5. Which applications should be prioritized based on business criticality and risk signals?

## `public.application_performance_metrics` (14287 rows)
Columns: id, created_at, updated_at, deleted_at, archived_at, source, source_identifier, app_identifier, page_path, metric_type, percentile, value_ms ...
1. Which app_identifier have the highest latency or request metrics, and how do they trend over time?
2. How do performance metrics vary by metric_type, percentile, and page path?
3. Which app_identifier show the biggest degradation between recorded periods?
4. Are any records missing response-time, request-count, or rate values that would affect reporting?
5. What are the best and worst performing app_identifier in the latest available data?

## `public.applications` (0 rows)
Columns: id, created_at, updated_at, deleted_at, name, server_zone, operational_status, install_status, business_criticality, category, asset_name, sponsor ...
1. Which applications exist by owner, domain, criticality, hosting location, and status?
2. Which applications are missing ownership, classification, mapping, or source metadata?
3. How do application records connect to Jira teams, performance data, quality data, and vulnerabilities?
4. Which applications are inactive, deleted, archived, or potentially duplicated?
5. Which applications should be prioritized based on business criticality and risk signals?

## `public.archive_policies` (5 rows)
Columns: id, created_at, updated_at, deleted_at, table, retention, is_enabled
1. What is the current row count and freshness of `public.archive_policies`?
2. How many records exist by `is_enabled`?
3. How has `public.archive_policies` changed over `created_at`?
4. what are the most important dimensions to group `public.archive_policies` by from its columns?
5. which records in `public.archive_policies` look incomplete, stale, duplicated, or inconsistent?

## `public.assets` (0 rows)
Columns: id, created_at, updated_at, deleted_at, source, name, type, short_description, ip_address, install_status, location, application_name ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by severity, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.audit_logs` (0 rows)
Columns: id, created_at, updated_at, deleted_at, resource, resource_id, actor_id, description, details, tags
1. What is the current row count and freshness of `public.audit_logs`?
2. How has `public.audit_logs` changed over `created_at`?
3. Once this table is populated, what are the most important dimensions to group `public.audit_logs` by from its columns?
4. Once this table is populated, which records in `public.audit_logs` look incomplete, stale, duplicated, or inconsistent?
5. Once this table is populated, what dashboard metric or KPI should be created from `public.audit_logs`?

## `public.change_requests` (3 rows)
Columns: change_id, title, status, requested_by, ci_id, created_at, implemented_at
1. How many records are open by status, priority, and owner/team?
2. Which issues or incidents have been open the longest?
3. Which projects, CIs, or assignees have the highest workload?
4. What percentage of records are resolved, closed, approved, or still pending?
5. Which recent comments or updates indicate blockers, escalations, or root-cause progress?

## `public.cloud_accounts` (0 rows)
Columns: id, created_at, updated_at, deleted_at, credential, type, title, options
1. What is the current row count and freshness of `public.cloud_accounts`?
2. How has `public.cloud_accounts` changed over `created_at`?
3. What patterns appear by `type`?
4. Once this table is populated, what are the most important dimensions to group `public.cloud_accounts` by from its columns?
5. Once this table is populated, which records in `public.cloud_accounts` look incomplete, stale, duplicated, or inconsistent?

## `public.cmdb_items` (5 rows)
Columns: ci_id, name, type, status
1. Which CMDB items are active, inactive, decommissioned, or missing key identifiers?
2. What is the distribution of CIs by type, department, OS, location, and status?
3. Which CMDB records are missing FQDN, serial number, IP address, or owner data?
4. Which workstations or servers are unsupported, stale, kiosk, or unmanaged?
5. How do CMDB assets relate to incidents, changes, and security findings?

## `public.cmdb_summary` (1 rows)
Columns: id, generated_at, sync_run_id, total_cis, total_active, total_inactive, total_decommissioned, count_with_fqdn, count_with_serial, count_with_ip, count_with_email, pct_with_fqdn ...
1. Which CMDB items are active, inactive, decommissioned, or missing key identifiers?
2. What is the distribution of CIs by type, department, OS, location, and status?
3. Which CMDB records are missing FQDN, serial number, IP address, or owner data?
4. Which workstations or servers are unsupported, stale, kiosk, or unmanaged?
5. How do CMDB assets relate to incidents, changes, and security findings?

## `public.cmdb_sync_runs` (0 rows)
Columns: id, run_mode, status, trigger_source, started_at, completed_at, rows_fetched, rows_upserted, rows_skipped, rows_deactivated, filter_query, window_start ...
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.cmdb_workstations` (0 rows)
Columns: id, ci_sys_id, computer_name, serial_number, os_type, asset_class, department, location, install_status, ip_address, mac_address, is_active ...
1. Which CMDB items are active, inactive, decommissioned, or missing key identifiers?
2. What is the distribution of CIs by type, department, OS, location, and status?
3. Which CMDB records are missing FQDN, serial number, IP address, or owner data?
4. Which workstations or servers are unsupported, stale, kiosk, or unmanaged?
5. How do CMDB assets relate to incidents, changes, and security findings?

## `public.code_quality_metrics` (3094 rows)
Columns: id, created_at, updated_at, deleted_at, archived_at, source, source_identifier, app_identifier, metric_type, metric_value, recorded_at
1. Which app_identifier have the highest bug, vulnerability, smell, or coverage risk?
2. How are code quality metrics trending by app_identifier and sprint/date?
3. Which metric_type most frequently exceed acceptable thresholds?
4. Which teams or projects need attention based on severity and open issue aging?
5. Are there gaps in recorded quality metrics that could make dashboards incomplete?

## `public.code_vulnerabilities` (0 rows)
Columns: id, created_at, updated_at, deleted_at, archived_at, source, source_identifier, app_identifier, title, description, severity, exploit_maturity ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by severity, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.data_feeds` (0 rows)
Columns: id, created_at, updated_at, deleted_at, title, type, data_mapping_id, cloud_account_id, storage_folder, skip_error, synchronize_task_id
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.data_mappings` (0 rows)
Columns: id, created_at, updated_at, deleted_at, type, properties, custom_properties
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.external_feeds` (0 rows)
Columns: id, created_at, updated_at, deleted_at, synchronize_task_id, title, source, properties, checkpoint, app_identifiers
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.functional_quality_metrics` (150 rows)
Columns: id, created_at, updated_at, deleted_at, archived_at, source, source_identifier, app_identifier, issue_key, summary, priority, status ...
1. Which app_identifier have the highest bug, vulnerability, smell, or coverage risk?
2. How are code quality metrics trending by app_identifier and sprint/date?
3. Which source most frequently exceed acceptable thresholds?
4. Which teams or projects need attention based on severity and open issue aging?
5. Are there gaps in recorded quality metrics that could make dashboards incomplete?

## `public.import_job_configs` (0 rows)
Columns: id, tool_key, enabled, endpoint, auth_header_vault, auth_token_vault, frequency, interval_days, historical, date_start, date_end, projects ...
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.import_tools` (0 rows)
Columns: tool_key, label, category, description, default_endpoint, color_hex, is_custom, is_active, created_by, created_at, updated_at
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.incidents` (46 rows)
Columns: incident_id, title, description, priority, status, assigned_to, ci_id, created_at, resolved_at
1. How many records are open by status, priority, and owner/team?
2. Which issues or incidents have been open the longest?
3. Which projects, CIs, or assignees have the highest workload?
4. What percentage of records are resolved, closed, approved, or still pending?
5. Which recent comments or updates indicate blockers, escalations, or root-cause progress?

## `public.jira_comments` (4 rows)
Columns: comment_id, issue_id, user_id, comment, created_at
1. How many records are open by status, priority, and owner/team?
2. Which issues or incidents have been open the longest?
3. Which projects, CIs, or assignees have the highest workload?
4. What percentage of records are resolved, closed, approved, or still pending?
5. Which recent comments or updates indicate blockers, escalations, or root-cause progress?

## `public.jira_issues` (88 rows)
Columns: issue_id, project_id, title, description, status, priority, assignee_id, created_at, updated_at
1. How many records are open by status, priority, and owner/team?
2. Which issues or incidents have been open the longest?
3. Which projects, CIs, or assignees have the highest workload?
4. What percentage of records are resolved, closed, approved, or still pending?
5. Which recent comments or updates indicate blockers, escalations, or root-cause progress?

## `public.jira_projects` (6 rows)
Columns: project_id, name, key, created_at
1. How many records are open by status, priority, and owner/team?
2. Which issues or incidents have been open the longest?
3. Which projects, CIs, or assignees have the highest workload?
4. What percentage of records are resolved, closed, approved, or still pending?
5. Which recent comments or updates indicate blockers, escalations, or root-cause progress?

## `public.jira_teams` (6 rows)
Columns: team_name
1. How many records are open by status, priority, and owner/team?
2. Which issues or incidents have been open the longest?
3. Which projects, CIs, or assignees have the highest workload?
4. What percentage of records are resolved, closed, approved, or still pending?
5. Which recent comments or updates indicate blockers, escalations, or root-cause progress?

## `public.jira_users` (12 rows)
Columns: user_id, name, email, role
1. How many records are open by status, priority, and owner/team?
2. Which issues or incidents have been open the longest?
3. Which projects, CIs, or assignees have the highest workload?
4. What percentage of records are resolved, closed, approved, or still pending?
5. Which recent comments or updates indicate blockers, escalations, or root-cause progress?

## `public.silverfort_access_paths` (0 rows)
Columns: id, sync_run_id, sa_guid, identity_name, identity_type, asset_name, asset_type, asset_source, policy_action, policy_name, policy_id, risk_level ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by risk_level, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.silverfort_incidents` (0 rows)
Columns: id, incident_id, kind, severity, status, is_archived, is_hidden, start_time, end_time, last_auth_timestamp, auth_count, main_entity_guid ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by severity, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.silverfort_policies` (0 rows)
Columns: id, policy_id, name, is_enabled, hit_count, raw_payload, last_synced_at, first_seen_at, is_active
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by severity, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.silverfort_policy_details` (0 rows)
Columns: id, sync_run_id, sf_policy_id, policy_name, is_enabled, auth_type, protocols, policy_type, action, mfa_prompt, bridge_type, all_users_and_groups ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by severity, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.silverfort_sa_policies` (0 rows)
Columns: id, sync_run_id, sa_guid, is_enabled, is_block, is_alert, send_to_siem, risk_level_threshold, protocols, allow_all_sources, allow_all_destinations, allowed_sources ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by severity, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.silverfort_server_compliance` (0 rows)
Columns: id, sync_run_id, evaluated_at, cmdb_server_name, cmdb_server_type, cmdb_os, cmdb_ip, cmdb_location, cmdb_install_status, sf_risk_level, sf_risk_reasons, sf_found ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by sf_risk_level, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.silverfort_service_accounts` (0 rows)
Columns: id, sf_guid, display_name, upn, dn, spn, domain, account_type, category, risk_level, is_protected, is_highly_privileged ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by risk_level, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.silverfort_summary` (0 rows)
Columns: id, sync_run_id, generated_at, total_service_accounts, protected_count, unprotected_count, risk_low, risk_medium, risk_high, risk_critical, category_m2m, category_hybrid ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by severity, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.silverfort_sync_runs` (0 rows)
Columns: id, run_mode, status, started_at, completed_at, duration_ms, advisory_lock_acquired, service_accounts_fetched, service_accounts_upserted, policies_fetched, policies_upserted, incidents_fetched ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by severity, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?

## `public.snow_users` (10 rows)
Columns: user_id, name, email, department
1. Which users, profiles, roles, or groups are active and fully configured?
2. Which users or groups have access to which tool servers or policies?
3. Which profile records are missing display name, email, phone, or Teams identity?
4. How are users distributed by department, role, or ownership responsibility?
5. Which access records need cleanup because they are inactive, incomplete, or stale?

## `public.sprint_categorization` (180 rows)
Columns: id, jira_team_name, sprint_name, category_code, category_description, story_count, total_points, resolved_points
1. Which teams have the strongest and weakest sprint completion rates?
2. How do committed points, completed work, and resolved points change across sprints?
3. Which sprint categories consume the most effort for each team?
4. Which sprints introduced or fixed the most defects or vulnerabilities?
5. Are there teams with recurring delivery or quality risk across multiple sprints?

## `public.sprint_jira_defects` (240 rows)
Columns: id, application_id, jira_team_name, sprint_name, severity, existing_qa_defects, new_qa_defects_found, qa_defects_fixed, existing_prod_defects, new_prod_defects, prod_defects_fixed
1. Which teams have the strongest and weakest sprint completion rates?
2. How do committed points, completed work, and resolved points change across sprints?
3. Which sprint categories consume the most effort for each team?
4. Which sprints introduced or fixed the most defects or vulnerabilities?
5. Are there teams with recurring delivery or quality risk across multiple sprints?

## `public.sprint_sonarqube_metrics` (192 rows)
Columns: sonarqube_id, application_id, jira_team_name, sprint_name, severity, existing_sonarqube_vulnerabilities, new_code_sonarqube_vulnerabilities_found, code_sonarqube_vulnerabilities_fixed, open_vulnerabilities_0_60_days, open_vulnerabilities_60_90_days, open_vulnerabilities_90_plus_days
1. Which application_id have the highest bug, vulnerability, smell, or coverage risk?
2. How are code quality metrics trending by application_id and sprint/date?
3. Which metric types most frequently exceed acceptable thresholds?
4. Which teams or projects need attention based on severity and open issue aging?
5. Are there gaps in recorded quality metrics that could make dashboards incomplete?

## `public.sprint_velocity_metrics` (36 rows)
Columns: velocity_id, jira_team_name, sprint_name, final_commitment, completed_work, velocity_change_pct, completed_pct
1. Which teams have the strongest and weakest sprint completion rates?
2. How do committed points, completed work, and resolved points change across sprints?
3. Which sprint categories consume the most effort for each team?
4. Which sprints introduced or fixed the most defects or vulnerabilities?
5. Are there teams with recurring delivery or quality risk across multiple sprints?

## `public.sprints` (36 rows)
Columns: id, jira_team_name, sprint_name, end_date
1. Which teams have the strongest and weakest sprint completion rates?
2. How do committed points, completed work, and resolved points change across sprints?
3. Which sprint categories consume the most effort for each team?
4. Which sprints introduced or fixed the most defects or vulnerabilities?
5. Are there teams with recurring delivery or quality risk across multiple sprints?

## `public.synchronize_histories` (0 rows)
Columns: id, created_at, updated_at, deleted_at, status, schedule_at, modified_count, error_message, details, synchronize_task_id
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.synchronize_history_details` (0 rows)
Columns: id, created_at, updated_at, deleted_at, synchronize_history_id, entity_id, table, is_latest
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.synchronize_scans` (0 rows)
Columns: id, checksum, config_hash, config, errors, status, created_at, updated_at, deleted_at, data_feed_id
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.synchronize_task_triggers` (0 rows)
Columns: id, created_at, updated_at, deleted_at, synchronize_task_id, execute_at, executed_at, status
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.synchronize_tasks` (0 rows)
Columns: id, created_at, updated_at, deleted_at, schedule_time, executed_at, next_execute_at
1. Which sync/import jobs are enabled, scheduled, successful, failed, or pending?
2. Which sources, mappings, or feeds have missing configuration or stale checkpoints?
3. How many rows were fetched, modified, skipped, deactivated, or errored per run?
4. Which jobs have not run recently or have no next execution time?
5. Which import failures should be prioritized based on source, project, and error message?

## `public.system_settings` (2 rows)
Columns: id, created_at, updated_at, deleted_at, key, type, label, value, description, options
1. Which system settings records are enabled, current, and recently updated?
2. Which configuration values are missing, invalid, duplicated, or still using defaults?
3. Who last updated the configuration and when?
4. Which policies or settings affect alerts, imports, retention, or notification behavior?
5. What changes are needed before these configurations are production-ready?

## `public.user_profiles` (0 rows)
Columns: user_id, display_name, email, teams_upn, phone_number, created_at, updated_at
1. Which users, profiles, roles, or groups are active and fully configured?
2. Which users or groups have access to which tool servers or policies?
3. Which profile records are missing display name, email, phone, or Teams identity?
4. How are users distributed by department, role, or ownership responsibility?
5. Which access records need cleanup because they are inactive, incomplete, or stale?

## `public.vulnerability_findings` (0 rows)
Columns: id, created_at, updated_at, deleted_at, source, unique_id, reference_id, vulnerability_code, summary, severity, status, server_type ...
1. Which assets, applications, or identities carry the highest security risk?
2. How many findings are open by severity, status, and source?
3. Which high-risk items are aging the longest without remediation or protection?
4. Which systems are missing scan, patch, protection, or support coverage?
5. What remediation priorities should be assigned based on severity, exposure, and business context?
