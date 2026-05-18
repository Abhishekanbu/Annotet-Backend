/**
 * Test Fixtures for MCP Client Test Suite
 *
 * Provides mock data and utilities for unit testing without external dependencies.
 */

// ============================================================================
// PROJECT MAPPING FIXTURES
// ============================================================================

export const MOCK_PROJECT_MAPPING = {
  "schl cmdm": {
    datadog_apm: "cmdm-org-wrapper-data-synch,cmdm-org-api-wrapper,cmdm-location-apis",
    datadog_rum: "7dc7d8b8-e6fc-4f01-afb4-cde36d93beef",
    snyk: [{ orgID: "9ff8b71b-f962-4d3b-a1a7-2c9e3f8b4c6d", projectID: "3ed125f1-a2b3-4c5d-6e7f-8a9b0c1d2e3f" }],
    jira: "CDI",
    sonarqube: "com.demo.cmdm:cmdm-api",
    servicenow: "Customer Data Services",
    synonyms: ["schl cmdm", "cmdm", "customer mdm", "customer engineering mdm"]
  },
  "demo/bookfairs-cptk": {
    datadog_apm: "cptk-api,cptk-frontend",
    datadog_rum: "abc123-rum-id",
    snyk: [{ orgID: "org-cptk", projectID: "proj-cptk-1,proj-cptk-2" }],
    jira: "BOOK",
    jira_jql: "labels = BFCA",
    sonarqube: "com.demo.ds.bookfairs.bookfairs-cptk",
    servicenow: "Bookfairs Toolkit",
    synonyms: ["demo/bookfairs-cptk", "cptk", "chair person tool kit", "bookfairs toolkit"]
  },
  "sfdc": {
    datadog_apm: "crmbf-cptk-proxy,crmbf-customer-proxy",
    snyk: [{ orgID: "org-sfdc", projectID: "proj-sfdc" }],
    jira: "SFDC,BFCCRM",
    sonarqube: "com.demo.crm.bf:crm-salesforce-api",
    servicenow: "CRM Salesforce Platform",
    synonyms: ["sfdc", "schl crm bf", "salesforce", "crm"]
  }
};

export const MOCK_NORMALIZATION_MAP: Record<string, string> = {
  "schl cmdm": "schl cmdm",
  "cmdm": "schl cmdm",
  "customer mdm": "schl cmdm",
  "customer engineering mdm": "schl cmdm",
  "demo/bookfairs-cptk": "demo/bookfairs-cptk",
  "cptk": "demo/bookfairs-cptk",
  "chair person tool kit": "demo/bookfairs-cptk",
  "bookfairs toolkit": "demo/bookfairs-cptk",
  "sfdc": "sfdc",
  "schl crm bf": "sfdc",
  "salesforce": "sfdc",
  "crm": "sfdc"
};

// ============================================================================
// LATENCY DATA FIXTURES (for Datadog/Performance tests)
// ============================================================================

export const MOCK_LATENCY_ROWS_INCREASING = [
  { date: '2025-01-01', avg_latency_ms: '1000' },
  { date: '2025-01-02', avg_latency_ms: '1050' },
  { date: '2025-01-03', avg_latency_ms: '1100' },
  { date: '2025-01-04', avg_latency_ms: '1150' },
  { date: '2025-01-05', avg_latency_ms: '1200' },
  { date: '2025-01-06', avg_latency_ms: '1250' },
  { date: '2025-01-07', avg_latency_ms: '1300' },
];

export const MOCK_LATENCY_ROWS_DECREASING = [
  { date: '2025-01-01', avg_latency_ms: '2000' },
  { date: '2025-01-02', avg_latency_ms: '1900' },
  { date: '2025-01-03', avg_latency_ms: '1800' },
  { date: '2025-01-04', avg_latency_ms: '1700' },
  { date: '2025-01-05', avg_latency_ms: '1600' },
  { date: '2025-01-06', avg_latency_ms: '1500' },
  { date: '2025-01-07', avg_latency_ms: '1400' },
];

export const MOCK_LATENCY_ROWS_FLAT = [
  { date: '2025-01-01', avg_latency_ms: '1500' },
  { date: '2025-01-02', avg_latency_ms: '1502' },
  { date: '2025-01-03', avg_latency_ms: '1498' },
  { date: '2025-01-04', avg_latency_ms: '1501' },
  { date: '2025-01-05', avg_latency_ms: '1499' },
  { date: '2025-01-06', avg_latency_ms: '1500' },
  { date: '2025-01-07', avg_latency_ms: '1501' },
];

export const MOCK_LATENCY_ROWS_GREEN = [
  { date: '2025-01-01', avg_latency_ms: '1000' },
  { date: '2025-01-02', avg_latency_ms: '1200' },
  { date: '2025-01-03', avg_latency_ms: '1100' },
];

export const MOCK_LATENCY_ROWS_YELLOW = [
  { date: '2025-01-01', avg_latency_ms: '2800' },
  { date: '2025-01-02', avg_latency_ms: '3000' },
  { date: '2025-01-03', avg_latency_ms: '2900' },
];

export const MOCK_LATENCY_ROWS_RED = [
  { date: '2025-01-01', avg_latency_ms: '4500' },
  { date: '2025-01-02', avg_latency_ms: '5000' },
  { date: '2025-01-03', avg_latency_ms: '4800' },
];

// With load time column (for RUM tests)
export const MOCK_LATENCY_ROWS_WITH_LOAD = [
  { date: '2025-01-01', avg_latency_ms: '1000', average_load_ms: '2500' },
  { date: '2025-01-02', avg_latency_ms: '1100', average_load_ms: '2600' },
  { date: '2025-01-03', avg_latency_ms: '1050', average_load_ms: '2550' },
];

// ============================================================================
// CVSS/VULNERABILITY DATA FIXTURES (for Snyk tests)
// ============================================================================

export const MOCK_CVSS_ROWS_INCREASING = [
  { week_start: '2025-01-01', avg_cvss: '6.5', critical_count: '1', high_count: '3' },
  { week_start: '2025-01-08', avg_cvss: '6.8', critical_count: '2', high_count: '4' },
  { week_start: '2025-01-15', avg_cvss: '7.0', critical_count: '2', high_count: '5' },
  { week_start: '2025-01-22', avg_cvss: '7.3', critical_count: '3', high_count: '5' },
];

export const MOCK_CVSS_ROWS_DECREASING = [
  { week_start: '2025-01-01', avg_cvss: '8.0', critical_count: '3', high_count: '6' },
  { week_start: '2025-01-08', avg_cvss: '7.5', critical_count: '2', high_count: '5' },
  { week_start: '2025-01-15', avg_cvss: '7.0', critical_count: '1', high_count: '4' },
  { week_start: '2025-01-22', avg_cvss: '6.5', critical_count: '1', high_count: '3' },
];

export const MOCK_CVSS_ROWS_FLAT = [
  { week_start: '2025-01-01', avg_cvss: '7.0', critical_count: '2', high_count: '4' },
  { week_start: '2025-01-08', avg_cvss: '7.02', critical_count: '2', high_count: '4' },
  { week_start: '2025-01-15', avg_cvss: '6.98', critical_count: '2', high_count: '4' },
  { week_start: '2025-01-22', avg_cvss: '7.01', critical_count: '2', high_count: '4' },
];

export const MOCK_VULNERABILITY_COUNTS_GREEN = {
  blocker: 0,
  critical: 0,
  major: 0,
  minor: 3,
  low: 10,
};

export const MOCK_VULNERABILITY_COUNTS_YELLOW = {
  blocker: 0,
  critical: 0,
  major: 3,
  minor: 8,
  low: 15,
};

export const MOCK_VULNERABILITY_COUNTS_RED = {
  blocker: 0,
  critical: 2,
  major: 5,
  minor: 8,
  low: 10,
};

// ============================================================================
// TABLE DATA FIXTURES (for helpers and chart tests)
// ============================================================================

export const MOCK_TABLE_DATA_VALID = {
  format: "table" as const,
  headers: ["application_name", "avg_latency_ms", "metric_type"],
  rows: [
    { application_name: "CMDM API", avg_latency_ms: "1250", metric_type: "service_latency" },
    { application_name: "CPTK Frontend", avg_latency_ms: "890", metric_type: "service_latency" },
    { application_name: "SFDC Proxy", avg_latency_ms: "2100", metric_type: "service_latency" },
  ]
};

export const MOCK_TABLE_DATA_EMPTY = {
  format: "table" as const,
  headers: ["application_name", "avg_latency_ms"],
  rows: []
};

export const MOCK_TABLE_DATA_SINGLE_ROW = {
  format: "table" as const,
  headers: ["name", "value"],
  rows: [
    { name: "Test", value: "100" }
  ]
};

export const MOCK_TABLE_DATA_NO_NUMERIC = {
  format: "table" as const,
  headers: ["name", "description", "status"],
  rows: [
    { name: "Project A", description: "First project", status: "Active" },
    { name: "Project B", description: "Second project", status: "Inactive" },
  ]
};

// ============================================================================
// CHART DATA FIXTURES
// ============================================================================

export const MOCK_CHART_DATA_VALID = {
  format: "chart" as const,
  chartType: "bar" as const,
  labels: ["CMDM", "CPTK", "SFDC"],
  values: [1250, 890, 2100],
  valueColumn: "avg_latency_ms",
  labelColumn: "application_name",
};

export const MOCK_CHART_DATA_EMPTY = {
  format: "chart" as const,
  chartType: "bar" as const,
  labels: [] as string[],
  values: [] as number[],
  valueColumn: "value",
  labelColumn: "name",
};

export const MOCK_CHART_DATA_PIE = {
  format: "chart" as const,
  chartType: "pie" as const,
  labels: ["Critical", "High", "Medium", "Low"],
  values: [2, 5, 8, 10],
  valueColumn: "count",
  labelColumn: "severity",
};

// ============================================================================
// API RESPONSE MODEL FIXTURES
// ============================================================================

export const MOCK_API_RESPONSE_SUCCESS = {
  status: "success",
  projectName_fromUser: "CMDM",
  projectsData: {
    format: "table" as const,
    headers: ["service", "latency_ms"],
    rows: [
      { service: "cmdm-api", latency_ms: "1250" },
      { service: "cmdm-wrapper", latency_ms: "980" },
    ]
  },
  totalProjectCount: 1,
  issueCount: {
    total_count_dict: { critical: 0, major: 2, minor: 5 },
  },
  statusNExplanation: [
    { status: "Green" as const, explanation: "CMDM is performing well with P95 latency under 2500ms" }
  ],
  failedProjects: null,
  errorMsg: null,
};

export const MOCK_API_RESPONSE_ERROR = {
  status: "error",
  projectName_fromUser: "Unknown",
  projectsData: null,
  totalProjectCount: 0,
  issueCount: { total_count_dict: {} },
  statusNExplanation: [
    { status: "Red" as const, explanation: "Failed to fetch data from API" }
  ],
  failedProjects: ["Unknown"],
  errorMsg: "Project not found in mapping",
};

// ============================================================================
// WORKFLOW INPUT/OUTPUT FIXTURES
// ============================================================================

export const MOCK_WORKFLOW_INPUT_VALID = {
  question: "What is the performance of CMDM?",
  tools_dict: {
    "datadog_query_datadog_natural_language": "Query Datadog performance metrics",
    "jira_jira_query_natural_language": "Query Jira bugs and sprint data",
  },
  msgHist: null,
};

export const MOCK_WORKFLOW_INPUT_WITH_HISTORY = {
  question: "Show me the details",
  tools_dict: {
    "datadog_query_datadog_natural_language": "Query Datadog performance metrics",
  },
  msgHist: [
    { question: "What is CMDM?", answer: "CMDM is the Customer Master Data Management system." },
  ],
};

// ============================================================================
// CHAT REQUEST FIXTURES
// ============================================================================

export const MOCK_CHAT_REQUEST_VALID = {
  user_input: "What is the performance of CMDM?",
  user_email: "test@demo.com",
  session_id: "session-123",
  user_role: "admin",
  conversation_id: "conv-456",
  model_name: "gemini-2.5-flash" as const,
};

export const MOCK_CHAT_REQUEST_MINIMAL = {
  user_input: "Show me critical bugs",
};

export const MOCK_CHAT_REQUEST_ALL_MODELS = [
  { user_input: "Test", model_name: "gpt-4.1" as const },
  { user_input: "Test", model_name: "gpt-4.1-mini" as const },
  { user_input: "Test", model_name: "gemini-2.5-pro" as const },
  { user_input: "Test", model_name: "gemini-2.5-flash" as const },
  { user_input: "Test", model_name: "claude-sonnet-4" as const },
];

// ============================================================================
// REPORT REQUEST FIXTURES
// ============================================================================

export const MOCK_REPORT_REQUEST_VALID = {
  teamName: "Customer Engineering",
  channelEmail: "ce-team@demo.com",
  projectNames: ["cmdm", "sfdc", "cptk"],
  last_n_days: 30,
};

export const MOCK_REPORT_REQUEST_MINIMAL = {
  teamName: "Test Team",
  channelEmail: "test@example.com",
  projectNames: ["cmdm"],
};

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Creates a delay for async test scenarios
 */
export const delay = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

/**
 * Creates mock timestamps for latency testing
 */
export const createMockTimestamps = (baseTime: number, intervals: number[]): number[] => {
  let currentTime = baseTime;
  return intervals.map(interval => {
    currentTime += interval;
    return currentTime;
  });
};

/**
 * Deep clones an object for test isolation
 */
export const deepClone = <T>(obj: T): T => JSON.parse(JSON.stringify(obj));

// ============================================================================
// PLATFORM EXTRACTION TEST FIXTURES
// ============================================================================

interface PlatformQueryExpectation {
  query: string;
  expected: {
    platformName: string | undefined;
    metricCategory: string;
  };
}

export const MOCK_PLATFORM_QUERIES: Record<string, PlatformQueryExpectation[]> = {
  // Linux variations
  linux: [
    {
      query: "Show me Linux vulnerabilities",
      expected: { platformName: "Linux", metricCategory: "vulnerability" },
    },
    {
      query: "RHEL 8 server security issues",
      expected: { platformName: "Linux", metricCategory: "vulnerability" },
    },
    {
      query: "Ubuntu vulnerability report",
      expected: { platformName: "Linux", metricCategory: "vulnerability" },
    },
    {
      query: "CentOS security vulnerabilities",
      expected: { platformName: "Linux", metricCategory: "vulnerability" },
    },
    {
      query: "Red Hat Enterprise Linux vulnerabilities",
      expected: { platformName: "Linux", metricCategory: "vulnerability" },
    },
  ],

  // Windows variations
  windows: [
    {
      query: "Windows server vulnerabilities",
      expected: { platformName: "Windows", metricCategory: "vulnerability" },
    },
    {
      query: "Win2019 security issues",
      expected: { platformName: "Windows", metricCategory: "vulnerability" },
    },
    {
      query: "Windows Server 2022 vulnerability report",
      expected: { platformName: "Windows", metricCategory: "vulnerability" },
    },
    {
      query: "Microsoft server vulnerabilities",
      expected: { platformName: "Windows", metricCategory: "vulnerability" },
    },
  ],

  // Network devices
  networkDevices: [
    {
      query: "Router vulnerabilities",
      expected: { platformName: "Router", metricCategory: "vulnerability" },
    },
    {
      query: "Cisco router security issues",
      expected: { platformName: "Router", metricCategory: "vulnerability" },
    },
    {
      query: "IP switch vulnerabilities",
      expected: { platformName: "Switch", metricCategory: "vulnerability" },
    },
    {
      query: "Network firewall vulnerabilities",
      expected: { platformName: "Firewall", metricCategory: "vulnerability" },
    },
    {
      query: "Palo Alto firewall security",
      expected: { platformName: "Firewall", metricCategory: "vulnerability" },
    },
    {
      query: "Checkpoint vulnerabilities",
      expected: { platformName: "Firewall", metricCategory: "vulnerability" },
    },
  ],

  // VMware/ESX
  vmware: [
    {
      query: "ESX server vulnerabilities",
      expected: { platformName: "ESX", metricCategory: "vulnerability" },
    },
    {
      query: "VMware ESXi host security issues",
      expected: { platformName: "ESX", metricCategory: "vulnerability" },
    },
    {
      query: "vCenter vulnerabilities",
      expected: { platformName: "VMware", metricCategory: "vulnerability" },
    },
    {
      query: "vSphere security issues",
      expected: { platformName: "VMware", metricCategory: "vulnerability" },
    },
  ],

  // Other platforms
  other: [
    {
      query: "AIX server vulnerabilities",
      expected: { platformName: "AIX", metricCategory: "vulnerability" },
    },
    {
      query: "IBM AIX 7.2 security issues",
      expected: { platformName: "AIX", metricCategory: "vulnerability" },
    },
    {
      query: "Application layer vulnerabilities",
      expected: { platformName: "Application", metricCategory: "vulnerability" },
    },
    {
      query: "Network gear vulnerabilities",
      expected: { platformName: "Network", metricCategory: "vulnerability" },
    },
  ],

  // Multi-platform (should return undefined)
  multiPlatform: [
    {
      query: "Compare Windows and Linux vulnerabilities",
      expected: { platformName: undefined, metricCategory: "vulnerability" },
    },
    {
      query: "Both Windows and Linux servers",
      expected: { platformName: undefined, metricCategory: "vulnerability" },
    },
    {
      query: "All platforms vulnerability report",
      expected: { platformName: undefined, metricCategory: "vulnerability" },
    },
  ],

  // Edge cases (no platform extraction)
  edgeCases: [
    {
      query: "Snyk vulnerabilities for CPTK",
      expected: { platformName: undefined, metricCategory: "vulnerability" },
    },
    {
      query: "CVE vulnerabilities affecting eWallet",
      expected: { platformName: undefined, metricCategory: "vulnerability" },
    },
    {
      query: "Linux server performance",
      expected: { platformName: undefined, metricCategory: "performance" },
    },
    {
      query: "Application performance metrics",
      expected: { platformName: undefined, metricCategory: "performance" },
    },
  ],
};

// All test queries flattened for iteration
export const ALL_PLATFORM_TEST_QUERIES: PlatformQueryExpectation[] = [
  ...MOCK_PLATFORM_QUERIES.linux,
  ...MOCK_PLATFORM_QUERIES.windows,
  ...MOCK_PLATFORM_QUERIES.networkDevices,
  ...MOCK_PLATFORM_QUERIES.vmware,
  ...MOCK_PLATFORM_QUERIES.other,
  ...MOCK_PLATFORM_QUERIES.multiPlatform,
  ...MOCK_PLATFORM_QUERIES.edgeCases,
];

// Database server_type mapping for verification
export const PLATFORM_TO_SERVER_TYPE_MAP: Record<string, string> = {
  Linux: "Linux Server",
  Windows: "Windows Server",
  Application: "Application",
  ESX: "ESX Server",
  VMware: "VMware vCenter Server Object",
  AIX: "AIX Server",
  Router: "IP Router",
  Switch: "IP Switch",
  Firewall: "IP Firewall",
  Network: "Network Gear",
};

// Valid platform names that the LLM should extract
export const VALID_PLATFORM_NAMES = [
  "Linux",
  "Windows",
  "Application",
  "ESX",
  "VMware",
  "AIX",
  "Router",
  "Switch",
  "Firewall",
  "Network",
];
