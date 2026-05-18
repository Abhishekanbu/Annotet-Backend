# Tool Data Table Questions

Filtered to populated tables that back the product/tool domains: Datadog, SonarQube, Jira/functional/sprint, and ServiceNow/CMDB. Excludes cache/session tables, alert/admin config, migrations, settings, and empty tool-ingestion tables.

Total tables: 19. Total questions: 95.

## Datadog
### `public.application_performance_metrics` (14287 rows)
Columns: source, app_identifier, page_path, metric_type, percentile, value_ms, value_reqs, value_rate, recorded_at
1. Which applications have the highest average and p95 latency in the latest Datadog data?
2. How do page load time, service latency, request volume, and error-rate-style metrics trend over time by application?
3. Which app identifiers show the biggest performance degradation compared with earlier recorded periods?
4. Which metric types or percentiles are most useful for identifying slow user journeys or backend services?
5. Which applications have high traffic and high latency at the same time, making them the best optimization targets?

## SonarQube / Code Quality
### `public.code_quality_metrics` (3094 rows)
Columns: source, source_identifier, app_identifier, metric_type, metric_value, recorded_at
1. Which applications or SonarQube projects have the weakest code coverage?
2. How are code quality metrics trending over time for each application?
3. Which metric types are driving the biggest quality risk: coverage, bugs, smells, vulnerabilities, or duplicated code?
4. Which projects improved or regressed the most between the oldest and newest recorded metrics?
5. Are there applications with missing or stale SonarQube metrics that could make quality reporting incomplete?

## Jira / Functional Quality
### `public.functional_quality_metrics` (150 rows)
Columns: source, app_identifier, issue_key, summary, priority, status, resolution, issue_type, bug_severity, bug_detected_environment, recorded_at
1. Which applications have the most open functional defects by priority and severity?
2. How many defects were found in QA, UAT, production, or other environments?
3. Which defects have stayed open the longest since their source creation date?
4. What is the distribution of defects by status, resolution, priority, and issue type?
5. Which applications or teams are accumulating new defects faster than they are resolving them?

## Jira Reference
### `public.jira_projects` (6 rows)
Columns: project_id, name, key, created_at
1. Which Jira projects exist in the dataset and when were they created?
2. Which projects have the highest number of linked Jira issues?
3. Which Jira projects have the most open P1 or high-priority work?
4. Which projects have no recent issues or activity and may be inactive?
5. How do project-level issue counts compare across status, priority, and assignee workload?

### `public.jira_users` (12 rows)
Columns: user_id, name, email, role
1. Which users own the most open Jira issues?
2. How is Jira workload distributed by user role?
3. Which users are assigned the highest-priority issues?
4. Which users are active in both issue ownership and comments?
5. Are there unassigned or overloaded ownership patterns that need cleanup?

## Jira Work Items
### `public.jira_issues` (88 rows)
Columns: issue_id, project_id, title, description, status, priority, assignee_id, created_at, updated_at
1. How many Jira issues are open, in progress, resolved, or closed by project?
2. Which Jira issues have the highest priority and have been open the longest?
3. Which projects have the largest active issue backlog?
4. Which assignees have the most P1 or high-priority issues?
5. What issues were updated most recently, and do they indicate active progress or stale work?

## Jira Collaboration
### `public.jira_comments` (4 rows)
Columns: comment_id, issue_id, user_id, comment, created_at
1. Which Jira issues have recent comments indicating investigation, blockers, or next steps?
2. Which users are contributing comments to active issues?
3. Which high-priority issues have no recent comments and may need follow-up?
4. What themes appear in comments across incidents, bugs, or project issues?
5. How long after issue creation do comments typically appear?

## Jira Teams
### `public.jira_teams` (6 rows)
Columns: team_name
1. Which Jira teams are represented in the tool dataset?
2. Which teams map to the most applications?
3. Which teams have the highest sprint, defect, or code-quality risk?
4. Which teams have the strongest delivery completion metrics across sprints?
5. Which teams need follow-up because they appear in issues but not application mappings?

## Application Mapping
### `public.actual_applications` (8 rows)
Columns: application_id, application_name, jira_team_name
1. Which applications are available for tool questions and which Jira team owns each one?
2. Which applications have Datadog, SonarQube, Jira, or sprint data coverage?
3. Which Jira teams own multiple applications?
4. Which applications have performance or quality data but no clear team mapping?
5. Which applications should be prioritized based on combined performance, defect, and code-quality signals?

## Sprint Reference
### `public.sprints` (36 rows)
Columns: id, jira_team_name, sprint_name, end_date
1. What sprints are available by Jira team and end date?
2. Which teams have the longest or most complete sprint history?
3. What are the latest completed sprints for each team?
4. Which sprint periods should be used for current versus historical comparisons?
5. Are any sprint names or dates duplicated or inconsistent across teams?

## Sprint Delivery
### `public.sprint_velocity_metrics` (36 rows)
Columns: velocity_id, jira_team_name, sprint_name, final_commitment, completed_work, velocity_change_pct, completed_pct
1. Which teams have the highest and lowest sprint completion percentages?
2. How does completed work compare with final commitment across recent sprints?
3. Which teams show improving or declining velocity change percentages?
4. Which sprints missed commitment by the largest margin?
5. Which teams have consistent delivery versus volatile delivery across the sprint history?

## Sprint Work Mix
### `public.sprint_categorization` (180 rows)
Columns: jira_team_name, sprint_name, category_code, category_description, story_count, total_points, resolved_points
1. What categories of work consume the most story points by team and sprint?
2. Which teams spend the highest share of effort on features, defects, tech debt, or other categories?
3. How many points were resolved versus planned for each work category?
4. Which sprint categories repeatedly carry unresolved work forward?
5. How does work mix change across sprints for each Jira team?

## Sprint Defects
### `public.sprint_jira_defects` (240 rows)
Columns: application_id, jira_team_name, sprint_name, severity, existing_qa_defects, new_qa_defects_found, qa_defects_fixed, existing_prod_defects, new_prod_defects, prod_defects_fixed
1. Which applications and teams have the most QA and production defects by severity?
2. Which sprints introduced the most new QA or production defects?
3. Which teams fixed more defects than they introduced during a sprint?
4. How do blocker, critical, high, and lower-severity defects trend over time?
5. Which applications carry persistent defect backlog across multiple sprints?

## Sprint Code Security
### `public.sprint_sonarqube_metrics` (192 rows)
Columns: application_id, jira_team_name, sprint_name, severity, existing_sonarqube_vulnerabilities, new_code_sonarqube_vulnerabilities_found, code_sonarqube_vulnerabilities_fixed, open_vulnerabilities_0_60_days, open_vulnerabilities_60_90_days, open_vulnerabilities_90_plus_days
1. Which teams have the most open SonarQube vulnerabilities by severity and sprint?
2. Which sprints introduced the most new code vulnerabilities?
3. Which teams are fixing SonarQube vulnerabilities faster than new ones are appearing?
4. How many open vulnerabilities are aging past 60 or 90 days?
5. Which applications should be prioritized because they combine high severity with aging vulnerability backlog?

## ServiceNow / Incidents
### `public.incidents` (46 rows)
Columns: incident_id, title, description, priority, status, assigned_to, ci_id, created_at, resolved_at
1. How many incidents are open by priority and configuration item?
2. Which incidents have been open the longest without a resolved date?
3. Which CIs are associated with the most P1 or high-priority incidents?
4. Which users or owners are assigned the highest incident workload?
5. What is the resolution pattern by priority, status, and age?

## ServiceNow / Changes
### `public.change_requests` (3 rows)
Columns: change_id, title, status, requested_by, ci_id, created_at, implemented_at
1. Which change requests are approved, pending, implemented, or blocked?
2. Which CIs have recent or upcoming change activity?
3. How long does it take from change creation to implementation?
4. Which users requested the most changes?
5. Are any high-impact CIs linked to both open incidents and active changes?

## ServiceNow / CMDB
### `public.cmdb_items` (5 rows)
Columns: ci_id, name, type, status
1. Which CMDB items are active, inactive, or retired?
2. Which CI types have the most associated incidents or changes?
3. Which active CIs have unresolved incidents?
4. Which CIs are missing expected relationships to applications, owners, or assets?
5. Which CMDB items should be prioritized because they appear in both incident and change data?

## ServiceNow / CMDB Summary
### `public.cmdb_summary` (1 rows)
Columns: generated_at, total_cis, total_active, total_inactive, total_decommissioned, pct_with_fqdn, pct_with_serial, pct_with_ip, pct_with_email, by_os_type, by_department
1. What is the overall CMDB completeness score for FQDN, serial, IP, and email coverage?
2. How many CIs are active, inactive, or decommissioned in the latest summary?
3. Which OS types or departments dominate the CMDB population?
4. What data-quality gaps should be fixed before relying on CMDB reporting?
5. When was the CMDB summary generated, and is it fresh enough for dashboard use?

## ServiceNow / Users
### `public.snow_users` (10 rows)
Columns: user_id, name, email, department
1. Which departments have the most ServiceNow users in the dataset?
2. Which users are linked to incidents or change requests?
3. Which departments own the most operational workload?
4. Are there users referenced by incidents or changes that are missing from the user table?
5. How should operational ownership be summarized by user and department?
