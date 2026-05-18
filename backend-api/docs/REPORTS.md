# Report Generation Endpoint Documentation

This document provides a detailed explanation of the `generate_report` endpoint, its dependent methods, and the overall workflow for generating and sending performance reports.

NOTE: Before working and testing in Local setup, it'll be best to disable email and only console.log() the final Reports. Line 260 to 272.

## Endpoint: `POST /generate_report`

This endpoint, located in `src/mastra/api/reportsApi.ts`, is responsible for generating a comprehensive performance report for a given list of projects and sending it to a specified email address.

### Input Schema (`ReportInputSchema`)

The endpoint expects a JSON body with the following structure:

```typescript
const ReportInputSchema = z.object({
  projectNames: z.array(z.string()),
  last_n_days: z.number(),
  teamName: z.string(),
  channelEmail: z.string(),
});
```

- `projectNames`: An array of project names to include in the report.
- `last_n_days`: The number of days to look back for time-sensitive data (e.g., Jira tickets, SonarQube issues).
- `teamName`: The name of the team for which the report is generated. This is used in the report title.
- `channelEmail`: The email address to which the final report will be sent.

### High-Level Workflow

1.  **Receive Request**: The endpoint receives a POST request with the project names, time frame, team name, and email address.
2.  **Iterate Through Projects**: It iterates through each `projectName` provided in the request.
3.  **Execute Tools in Parallel**: For each project, it concurrently executes a predefined list of tools (`relevantToolNames`) to gather performance metrics.
4.  **Process Tool Results**: The results from the tools are processed to generate a summary table and aggregate issue counts.
5.  **Aggregate Data**: The data from all projects is aggregated to create a portfolio-level view.
6.  **Generate HTML Report**: A detailed HTML report is generated using the aggregated data.
7.  **Send Email**: The HTML report is sent as an email to the specified `channelEmail`.

## Core Components and Logic

The main logic for the report generation is handled by functions in `src/mastra/api/handler_reports.ts`.

### `createToolPromises(relevantToolNames, allMCPTools, projectName, last_n_days)`

This function creates an array of promises, where each promise represents the execution of a specific tool for a given project.

- It takes the list of `relevantToolNames`, all available MCP tools, the current `projectName`, and `last_n_days` as input.
- For each `toolName`, it finds the corresponding tool in `allMCPTools` and prepares the execution context with the appropriate input data (e.g., `projectID`, `created_after`).
- It handles the specific input requirements for each tool, such as calculating `fromDate` for time-sensitive queries.
- It returns an array of functions that, when called, return a promise that resolves with the tool's execution result.

### `summaryTable(toolResults, projectName)`

This function processes the results of all tool executions for a single project and generates a summary table row and a record of issue counts.

- It iterates through the `toolResults` and extracts the relevant data, such as issue counts and status explanations.
- It calculates various grades (functional, performance, operational, code quality, security) based on the metrics from different tools.
- The grading logic is based on predefined thresholds and the `getWorstGrade` helper function.
- It returns an object containing the `summaryTableData` for the project and the `projectIssueCounts`.

### `handleMergeForTools(toolName, newToolResult, currentToolResult)`

This function is responsible for merging the issue counts from a single project into the total aggregated issue counts for all projects.

- It defines different merging strategies for different types of tools.
- For issue-based tools (e.g., Jira, Sonar), it sums up the counts for each severity level.
- For metric-based tools (e.g., Sonar metrics, Datadog), it calculates weighted averages or simple averages, depending on the metric.
- This ensures that the aggregated data accurately reflects the overall performance across all projects.

### `formatReport(summaryTableArray, totalIssueCountsRecord, issueCountByProject, teamName)`

This is the final step in the report generation process. It takes all the aggregated data and formats it into a comprehensive HTML report.

- It calls a series of `format...Grade` functions (e.g., `formatFunctionalGrade`, `formatPerformanceGrade`) to create the deep-dive sections of the report.
- Each `format...Grade` function calculates the overall status for that pillar and provides a detailed breakdown of the relevant metrics.
- It uses `getWorstPerformer` and `getBestPerformer` to highlight the best and worst-performing applications for each metric.
- It uses the `AgentQnA.generate` function to create an AI-generated executive summary based on the `totalIssueCountsRecord`.
- Finally, it assembles the entire HTML structure, including the executive summary, the enterprise application portfolio overview, and the deep-dive sections for each quality pillar.

## Data Transformation

### `transformProjectDataByTool(projectRecords)`

This function, located in `src/mastra/api/reportsApi.ts`, plays a crucial role in restructuring the data for the deep-dive analysis.

- It takes an array of `projectRecords`, where each record contains the issue counts for a single project.
- It transforms this data into a `TransformedByTool` object, where the primary keys are the tool names. This structure makes it easier to compare the performance of different projects for a specific tool or metric.

## How to Add a New `relevantToolNames`

To add a new tool to the report generation process, you need to update the following sections of the codebase:

1.  **`relevantToolNames` Array in `reportsApi.ts`**:
    - Add the new `toolName` to the `relevantToolNames` array in the `generate_report` endpoint.

2.  **`createToolPromises` Function in `handler_reports.ts`**:
    - Add a new `else if` block for the new `toolName`.
    - In this block, define the specific input data required for the tool (e.g., `projectID`, `created_after`).

3.  **`summaryTable` Function in `handler_reports.ts`**:
    - Add a new `else if` block to process the results from the new tool.
    - Extract the relevant metrics and statuses from the tool's response.
    - Update the grading logic if the new tool's metrics contribute to any of the quality pillars.

4.  **`handleMergeForTools` Function in `handler_reports.ts`**:
    - Add a new `else if` block to define the merging strategy for the new tool's data.
    - This is crucial for ensuring that the aggregated data is calculated correctly.

5.  **`format...Grade` Functions in `handler_reports.ts`**:
    - If the new tool's metrics are part of a quality pillar's deep-dive, update the corresponding `format...Grade` function to include the new data.
    - This may involve adding new rows to the deep-dive table and updating the overall status calculation for that pillar.
    - For a completely new metric, you will have to create a new format...Grade logic

6.  **`formatReport` Function in `handler_reports.ts`**:
    - Update this method to add new sections or formatting to the Report

By following these steps, you can seamlessly integrate a new tool into the report generation workflow and ensure that its data is accurately reflected in the final report.
