/**
 * JiraProjectClient - Fetches project information including team lead from Jira REST API
 *
 * Uses the Jira REST API: /rest/api/2/project/{projectKey}?expand=lead
 */

// Application name to Jira project key mapping
const APP_TO_JIRA_PROJECT: Record<string, string> = {
  // Bookfairs
  "bookfairs us": "SB",
  "bookfairs ca": "AE",

  // Customer/MDM
  "cmdm": "CDI",

  // Salesforce
  "sfdc": "SFDC",

  // AEM
  "aem corp": "AE",
  "aem enterprise": "AE",

  // Digital Services - Baseline
  "nwri": "DSB",
  "teachables": "DSB",

  // Digital Services - Gringotts
  "payment portal": "GG",
  "fatpipe": "GG",

  // Digital Services - MyDemo
  "iam": "TRID",
  "mydemo": "TRID",
  "stateprogram": "TRID",

  // SFCC
  "aso_tcb": "SFCC",
  "stored value": "SFCC",
  "classroom magazine": "SFCC",

  // Reading Clubs
  "reading clubs online us": "DWUS",
  "reading clubs online ca": "RCOCA",

  // Core Services
  "core services": "CORE",

  // Data Engineering
  "data engineering": "SWAT",
  "data lake engineering": "SWAT",

  // ERP Services
  "erp services": "DSE",

  // Back Office
  "otm services": "OTM",
  "fusion": "BF",
  "wmi": "BOW",
  "otc ebs services": "OTCEBS",

  // Product
  "ecms": "PRODENG",
  "pmdm": "PRODENG",
  "royalities": "PRODENG",

  // Integration Services
  "amazon mq": "FOIS",
  "amazon sftp": "FOIS",
  "is common services": "FOIS",
  "kafka": "FOIS",
  "kong": "FOIS",
  "message bridge": "FOIS",
  "mqseries/messagebroker/ics": "FOIS",
};

// Interface for team lead info
export interface TeamLeadInfo {
  displayName: string;
  accountId: string;
  emailAddress?: string;
  active: boolean;
}

// Interface for project info from Jira
export interface JiraProjectInfo {
  projectKey: string;
  projectName: string;
  teamLead: TeamLeadInfo | null;
  error?: string;
}

export class JiraProjectClient {
  private jiraBaseUrl: string;
  private jiraUser: string;
  private jiraApiToken: string;

  constructor() {
    this.jiraBaseUrl = process.env.JIRA_BASE_URL || "https://demo.atlassian.net";
    this.jiraUser = process.env.JIRA_USER || process.env.JIRA_EMAIL || "";
    this.jiraApiToken = process.env.JIRA_API_TOKEN || "";
  }

  /**
   * Get Jira project key for an application name
   */
  getProjectKeyForApp(applicationName: string): string | null {
    const normalizedName = applicationName.toLowerCase().trim();

    // Direct match
    if (APP_TO_JIRA_PROJECT[normalizedName]) {
      return APP_TO_JIRA_PROJECT[normalizedName];
    }

    // Partial match
    for (const [appName, projectKey] of Object.entries(APP_TO_JIRA_PROJECT)) {
      if (normalizedName.includes(appName) || appName.includes(normalizedName)) {
        return projectKey;
      }
    }

    return null;
  }

  /**
   * Fetch team lead information from Jira API
   */
  async getTeamLead(applicationName: string): Promise<JiraProjectInfo> {
    const projectKey = this.getProjectKeyForApp(applicationName);

    if (!projectKey) {
      console.warn(`[JiraProjectClient] No project mapping found for: ${applicationName}`);
      return {
        projectKey: "",
        projectName: "",
        teamLead: null,
        error: `No Jira project mapping found for application: ${applicationName}`,
      };
    }

    // Check if credentials are configured
    if (!this.jiraUser || !this.jiraApiToken) {
      console.warn(`[JiraProjectClient] Jira credentials not configured`);
      return {
        projectKey,
        projectName: "",
        teamLead: null,
        error: "Jira API credentials not configured",
      };
    }

    try {
      const url = `${this.jiraBaseUrl}/rest/api/2/project/${projectKey}?expand=lead`;
      console.log(`[JiraProjectClient] Fetching project info from: ${url}`);

      const authString = Buffer.from(`${this.jiraUser}:${this.jiraApiToken}`).toString("base64");

      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Authorization": `Basic ${authString}`,
          "Content-Type": "application/json",
          "Accept": "application/json",
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[JiraProjectClient] API error: ${response.status} - ${errorText}`);
        return {
          projectKey,
          projectName: "",
          teamLead: null,
          error: `Jira API error: ${response.status}`,
        };
      }

      const data = await response.json();

      console.log(`[JiraProjectClient] Successfully fetched project: ${data.name}, Lead: ${data.lead?.displayName || 'NA'}`);

      return {
        projectKey: data.key,
        projectName: data.name,
        teamLead: data.lead ? {
          displayName: data.lead.displayName,
          accountId: data.lead.accountId,
          emailAddress: data.lead.emailAddress,
          active: data.lead.active,
        } : null,
      };
    } catch (err: any) {
      console.error(`[JiraProjectClient] Error fetching team lead:`, err.message);
      return {
        projectKey,
        projectName: "",
        teamLead: null,
        error: err.message,
      };
    }
  }
}
