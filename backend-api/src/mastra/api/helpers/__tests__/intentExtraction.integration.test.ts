/**
 * Integration Tests for Intent Extraction - Platform Keyword Handling
 *
 * Test Coverage:
 * - Platform extraction for all 10 database server_types
 * - Linux distribution variations (RHEL, Ubuntu, CentOS, Debian)
 * - Windows version variations (2019, 2022, Microsoft Server)
 * - Network device variations (Router, Switch, Firewall)
 * - VMware/ESX variations (ESXi, vCenter, vSphere)
 * - Multi-platform query handling
 * - Edge cases (wrong metric, tool names, CVE queries)
 *
 * Run with: RUN_INTEGRATION_TESTS=true bun test src/mastra/api/helpers/__tests__/intentExtraction.integration.test.ts
 */

import { describe, it, expect, setDefaultTimeout } from "bun:test";
import { extractIntentWithLLM } from "../intentExtraction";

// Integration tests require longer timeout for LLM calls
setDefaultTimeout(60000);

// Skip if not running integration tests
const skipIntegration = () => {
  if (process.env.RUN_INTEGRATION_TESTS !== "true") {
    console.log(
      "Skipping integration tests (set RUN_INTEGRATION_TESTS=true to run)",
    );
    return true;
  }
  return false;
};

describe("Intent Extraction - Platform Integration Tests", () => {
  if (skipIntegration()) return;

  // ============================================================================
  // LINUX PLATFORM VARIATIONS
  // ============================================================================
  describe("Linux Platform Extraction", () => {
    const linuxQueries = [
      {
        query: "Can you show me all the vulnerabilities affecting our Linux servers?",
        expected: "Linux",
      },
      {
        query: "Show me the security issues on our RHEL 8 servers",
        expected: "Linux",
      },
      {
        query: "What are the security vulnerabilities affecting our Ubuntu servers in production?",
        expected: "Linux",
      },
      {
        query: "I want to check the vulnerability status of our CentOS machines",
        expected: "Linux",
      },
      {
        query: "Can you pull up the Red Hat Enterprise Linux vulnerability report?",
        expected: "Linux",
      },
      {
        query: "What vulnerabilities exist on our Debian servers?",
        expected: "Linux",
      },
      {
        query: "Show me Fedora server security issues",
        expected: "Linux",
      },
      {
        query: "Oracle Linux vulnerability report please",
        expected: "Linux",
      },
    ];

    linuxQueries.forEach(({ query, expected }) => {
      it(`should extract "${expected}" from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("vulnerability");
        // Fuzzy match: Accept both "Linux" and "Linux Server" formats
        expect(result.platformName?.toLowerCase()).toContain(expected.toLowerCase());
      });
    });
  });

  // ============================================================================
  // WINDOWS PLATFORM VARIATIONS
  // ============================================================================
  describe("Windows Platform Extraction", () => {
    const windowsQueries = [
      {
        query: "I need to see the security vulnerabilities on our Windows servers",
        expected: "Windows",
      },
      {
        query: "Show me all vulnerabilities on Windows Server 2019 machines",
        expected: "Windows",
      },
      {
        query: "What's the security posture of our win2022 servers?",
        expected: "Windows",
      },
      {
        query: "I need the vulnerability count for all Microsoft servers",
        expected: "Windows",
      },
      {
        query: "Windows Server 2016 vulnerability report",
        expected: "Windows",
      },
      {
        query: "What are the security issues on our MS servers?",
        expected: "Windows",
      },
    ];

    windowsQueries.forEach(({ query, expected }) => {
      it(`should extract "${expected}" from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("vulnerability");
        // Fuzzy match: Accept both "Windows" and "Windows Server" formats
        expect(result.platformName?.toLowerCase()).toContain(expected.toLowerCase());
      });
    });
  });

  // ============================================================================
  // APPLICATION PLATFORM
  // ============================================================================
  describe("Application Platform Extraction", () => {
    const appQueries = [
      {
        query: "What application layer vulnerabilities do we currently have?",
        expected: "Application",
      },
      {
        query: "Show me vulnerabilities in our application servers",
        expected: "Application",
      },
      {
        query: "What are the app layer security issues?",
        expected: "Application",
      },
    ];

    appQueries.forEach(({ query, expected }) => {
      it(`should extract "${expected}" from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("vulnerability");
        // Fuzzy match: Accept "Application" format (DB has this exact value)
        expect(result.platformName?.toLowerCase()).toContain(expected.toLowerCase());
      });
    });
  });

  // ============================================================================
  // NETWORK DEVICE VARIATIONS (Router, Switch, Firewall)
  // ============================================================================
  describe("Network Device Platform Extraction", () => {
    const networkDeviceQueries = [
      // Routers
      {
        query: "What vulnerabilities are affecting our network routers?",
        expected: "Router",
      },
      {
        query: "Show me the security issues on our Cisco routers",
        expected: "Router",
      },
      {
        query: "IP router vulnerability report",
        expected: "Router",
      },
      // Switches
      {
        query: "Can you check vulnerabilities on our IP switches?",
        expected: "Switch",
      },
      {
        query: "Cisco switch security issues",
        expected: "Switch",
      },
      {
        query: "Layer 2 switch vulnerabilities",
        expected: "Switch",
      },
      // Firewalls
      {
        query: "What are the current vulnerabilities on our network firewalls?",
        expected: "Firewall",
      },
      {
        query: "Show me security issues on our Palo Alto firewalls",
        expected: "Firewall",
      },
      {
        query: "I need the vulnerability report for our Checkpoint firewalls",
        expected: "Firewall",
      },
      {
        query: "Fortinet firewall security issues",
        expected: "Firewall",
      },
      {
        query: "FortiGate vulnerability report",
        expected: "Firewall",
      },
    ];

    networkDeviceQueries.forEach(({ query, expected }) => {
      it(`should extract "${expected}" from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("vulnerability");
        // Fuzzy match: Accept both "Network" and "Network Gear" formats
        expect(result.platformName?.toLowerCase()).toContain(expected.toLowerCase());
      });
    });
  });

  // ============================================================================
  // VMWARE/ESX VARIATIONS
  // ============================================================================
  describe("VMware/ESX Platform Extraction", () => {
    const vmwareQueries = [
      // ESX (more specific)
      {
        query: "What vulnerabilities do we have on our ESX servers?",
        expected: "ESX",
      },
      {
        query: "Show me the security issues affecting our VMware ESXi hosts",
        expected: "ESX",
      },
      {
        query: "ESXi hypervisor vulnerabilities",
        expected: "ESX",
      },
      // VMware (vCenter/vSphere)
      {
        query: "Can you show me vulnerabilities on our VMware vCenter servers?",
        expected: "VMware",
      },
      {
        query: "What's the security status of our vSphere infrastructure?",
        expected: "VMware",
      },
      {
        query: "vCenter vulnerability report",
        expected: "VMware",
      },
    ];

    vmwareQueries.forEach(({ query, expected }) => {
      it(`should extract "${expected}" from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("vulnerability");
        // Fuzzy match: Accept both "ESX" and "ESX Server", or "VMware" and "VMware vCenter Server Object"
        expect(result.platformName?.toLowerCase()).toContain(expected.toLowerCase());
      });
    });
  });

  // ============================================================================
  // AIX PLATFORM
  // ============================================================================
  describe("AIX Platform Extraction", () => {
    const aixQueries = [
      {
        query: "Show me the vulnerabilities on our AIX servers",
        expected: "AIX",
      },
      {
        query: "What security issues do we have on IBM AIX 7.2 systems?",
        expected: "AIX",
      },
      {
        query: "AIX 7.3 vulnerability report",
        expected: "AIX",
      },
    ];

    aixQueries.forEach(({ query, expected }) => {
      it(`should extract "${expected}" from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("vulnerability");
        // Fuzzy match: Accept both "AIX" and "AIX Server" formats
        expect(result.platformName?.toLowerCase()).toContain(expected.toLowerCase());
      });
    });
  });

  // ============================================================================
  // GENERIC NETWORK (Network Gear/Equipment)
  // ============================================================================
  describe("Network Gear Platform Extraction", () => {
    const networkGearQueries = [
      {
        query: "Can you show me vulnerabilities across all our network gear?",
        expected: "Network",
      },
      {
        query: "What's the vulnerability count on our network equipment?",
        expected: "Network",
      },
      {
        query: "Show me security issues affecting our network infrastructure",
        expected: "Network",
      },
      {
        query: "Network device vulnerability report",
        expected: "Network",
      },
    ];

    networkGearQueries.forEach(({ query, expected }) => {
      it(`should extract "${expected}" from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("vulnerability");
        // Fuzzy match: Accept both "Network" and "Network Gear" formats
        expect(result.platformName?.toLowerCase()).toContain(expected.toLowerCase());
      });
    });
  });

  // ============================================================================
  // MULTI-PLATFORM QUERIES (should return undefined platformName)
  // ============================================================================
  describe("Multi-Platform Queries (undefined platformName)", () => {
    const multiPlatformQueries = [
      "Compare vulnerabilities between Windows and Linux servers",
      "Show me vulnerabilities on either Linux or Windows servers",
      "What are the security issues on both our Windows and Linux infrastructure?",
      "I need a vulnerability overview for all servers including Linux, Windows, and AIX",
      "Vulnerabilities across Windows, Linux, and AIX",
    ];

    multiPlatformQueries.forEach((query) => {
      it(`should return comma-separated platformName for: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("vulnerability");
        // Multi-platform queries should return comma-separated values (e.g., "Windows Server, Linux Server")
        // Fuzzy check: platformName should contain multiple platform keywords
        expect(result.platformName).toBeDefined();
        const platforms = result.platformName?.toLowerCase() || "";
        // Should contain at least 2 different platforms
        const platformCount = [
          platforms.includes("windows"),
          platforms.includes("linux"),
          platforms.includes("aix")
        ].filter(Boolean).length;
        expect(platformCount).toBeGreaterThanOrEqual(2);
      });
    });
  });

  // ============================================================================
  // ALL PLATFORMS / NO PLATFORM (should return undefined platformName)
  // ============================================================================
  describe("All Platforms / No Platform (undefined platformName)", () => {
    const allPlatformQueries = [
      "Show me vulnerabilities across all platforms",
      "What's our current vulnerability status?",
      "I want to see vulnerabilities across all our servers",
      "Give me an enterprise-wide vulnerability report",
      "Overall vulnerability summary",
    ];

    allPlatformQueries.forEach((query) => {
      it(`should return undefined platformName for: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("vulnerability");
        expect(result.platformName).toBeUndefined();
      });
    });
  });

  // ============================================================================
  // EDGE CASES - DO NOT EXTRACT PLATFORM
  // ============================================================================
  describe("Edge Cases - No Platform Extraction", () => {
    it("should not extract platform for Snyk tool queries", async () => {
      const result = await extractIntentWithLLM(
        "What Snyk vulnerabilities does the CPTK project have?",
      );
      expect(result.metricCategory).toBe("quality"); // Snyk = code security, not infrastructure
      expect(result.platformName).toBeUndefined();
      expect(result.projectNames).toContain("CPTK");
    });

    it("should not extract platform for CVE queries", async () => {
      const result = await extractIntentWithLLM(
        "Are there any CVE vulnerabilities affecting eWallet?",
      );
      expect(result.metricCategory).toBe("vulnerability");
      expect(result.platformName).toBeUndefined();
    });

    it("should not extract platform for dependency vulnerability queries", async () => {
      const result = await extractIntentWithLLM(
        "Show me dependency vulnerabilities for CMDM project",
      );
      expect(result.metricCategory).toBe("quality"); // Dependency = code security, not infrastructure
      expect(result.platformName).toBeUndefined();
    });

    it("should not extract platform for performance queries (wrong metric)", async () => {
      const result = await extractIntentWithLLM(
        "How is our application performance looking?",
      );
      expect(result.metricCategory).toBe("performance");
      expect(result.platformName).toBeUndefined();
    });

    it("should not extract platform for Linux performance queries (wrong metric)", async () => {
      const result = await extractIntentWithLLM(
        "What's the performance of our Linux servers?",
      );
      expect(result.metricCategory).toBe("performance");
      expect(result.platformName).toBeUndefined();
    });
  });

  // ============================================================================
  // COMPLEX QUERIES (Platform + Severity + Time)
  // ============================================================================
  describe("Complex Multi-Factor Queries", () => {
    it("should extract platform with severity and time", async () => {
      const result = await extractIntentWithLLM(
        "What are the critical Windows vulnerabilities discovered in the last 90 days?",
      );
      expect(result.metricCategory).toBe("vulnerability");
      // Fuzzy match: Accept both "Windows" and "Windows Server" formats
      expect(result.platformName?.toLowerCase()).toContain("windows");
      expect(result.timePeriodDays).toBe(90);
    });

    it("should extract platform with hosting and time", async () => {
      const result = await extractIntentWithLLM(
        "Show me Linux vulnerabilities at AWS from the last month",
      );
      expect(result.metricCategory).toBe("vulnerability");
      // Fuzzy match: Accept both "Linux" and "Linux Server" formats
      expect(result.platformName?.toLowerCase()).toContain("linux");
      expect(result.timePeriodDays).toBe(30);
    });

    it("should extract platform with severity and hosting", async () => {
      const result = await extractIntentWithLLM(
        "Are there any high severity vulnerabilities on our AWS-hosted ESX servers?",
      );
      expect(result.metricCategory).toBe("vulnerability");
      // Fuzzy match: Accept both "ESX" and "ESX Server" formats
      expect(result.platformName?.toLowerCase()).toContain("esx");
    });

    it("should handle full complex query", async () => {
      const result = await extractIntentWithLLM(
        "I need to see the critical and high severity Windows Server 2019 vulnerabilities discovered in the last 60 days at our AWS data center",
      );
      expect(result.metricCategory).toBe("vulnerability");
      // Fuzzy match: Accept both "Windows" and "Windows Server" formats
      expect(result.platformName?.toLowerCase()).toContain("windows");
      expect(result.timePeriodDays).toBe(60);
    });
  });

  // ============================================================================
  // PERFORMANCE CATEGORY TESTS (NEW - Fix metricCategory omission)
  // ============================================================================
  describe("Performance Query Extraction", () => {
    const performanceQueries = [
      // Basic performance queries
      { query: "P95 latency for CPTK", expected: { category: "performance", hasProject: true } },
      { query: "P50 response time for CMDM", expected: { category: "performance", hasProject: true } },
      { query: "P75 latency for SFDC", expected: { category: "performance", hasProject: true } },
      { query: "P90 response time for eWallet", expected: { category: "performance", hasProject: true } },
      { query: "P99 latency for payment portal", expected: { category: "performance", hasProject: true } },

      // Time-based performance queries
      { query: "Response time for eWallet last 30 days", expected: { category: "performance", hasProject: true, timeDays: 30 } },
      { query: "load time for CPTK last month", expected: { category: "performance", hasProject: true, timeDays: 30 } },
      { query: "latency last week for SFDC", expected: { category: "performance", hasProject: true, timeDays: 7 } },
      { query: "performance last quarter for CMDM", expected: { category: "performance", hasProject: true, timeDays: 90 } },

      // Natural language variations
      { query: "How fast is Bookfairs?", expected: { category: "performance", hasProject: true } },
      { query: "Show me response time for CMDM", expected: { category: "performance", hasProject: true } },
      { query: "speed of eWallet", expected: { category: "performance", hasProject: true } },
      { query: "performance metrics for SFDC", expected: { category: "performance", hasProject: true } },
      { query: "What's the latency for CPTK?", expected: { category: "performance", hasProject: true } },
      { query: "How slow is core services?", expected: { category: "performance", hasProject: true } },

      // APM/RUM specific
      { query: "APM metrics for CPTK", expected: { category: "performance", hasProject: true } },
      { query: "RUM data for eWallet", expected: { category: "performance", hasProject: true } },
      { query: "page load time for Bookfairs", expected: { category: "performance", hasProject: true } },
      { query: "runtime performance for SFDC", expected: { category: "performance", hasProject: true } },
    ];

    performanceQueries.forEach(({ query, expected }) => {
      it(`should extract performance category from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe(expected.category);
        if (expected.hasProject) {
          expect(result.projectNames.length).toBeGreaterThan(0);
        }
        if (expected.timeDays) {
          expect(result.timePeriodDays).toBe(expected.timeDays);
        }
      });
    });
  });

  // ============================================================================
  // FUNCTIONAL CATEGORY TESTS (NEW - Fix metricCategory omission)
  // ============================================================================
  describe("Functional Query Extraction", () => {
    const functionalQueries = [
      // Basic bug/defect queries
      { query: "Bugs in CPTK last week", expected: { category: "functional", hasProject: true, timeDays: 7 } },
      { query: "bugs for CMDM", expected: { category: "functional", hasProject: true } },
      { query: "defects in payment portal", expected: { category: "functional", hasProject: true } },
      { query: "issues in core services", expected: { category: "functional", hasProject: true } },

      // Severity-specific
      { query: "Critical defects for CMDM", expected: { category: "functional", hasProject: true } },
      { query: "Blocker bugs for teachables", expected: { category: "functional", hasProject: true } },
      { query: "High priority issues for SFDC", expected: { category: "functional", hasProject: true } },
      { query: "Major bugs in eWallet", expected: { category: "functional", hasProject: true } },

      // Jira-specific
      { query: "Open Jira tickets for SFDC", expected: { category: "functional", hasProject: true } },
      { query: "Jira issues for CPTK", expected: { category: "functional", hasProject: true } },
      { query: "Jira bug count for Bookfairs", expected: { category: "functional", hasProject: true } },

      // Environment-specific
      { query: "Production issues for eWallet", expected: { category: "functional", hasProject: true } },
      { query: "QA bugs for CMDM", expected: { category: "functional", hasProject: true } },
      { query: "production defects in SFDC", expected: { category: "functional", hasProject: true } },

      // Natural language
      { query: "how many bugs does SFDC have?", expected: { category: "functional", hasProject: true } },
      { query: "What defects are open for CPTK?", expected: { category: "functional", hasProject: true } },
      { query: "Show me open bugs for eWallet", expected: { category: "functional", hasProject: true } },
      { query: "bug count for teachables", expected: { category: "functional", hasProject: true } },

      // Functional posture
      { query: "functional quality posture for CPTK", expected: { category: "functional", hasProject: true } },
      { query: "functional posture for CMDM", expected: { category: "functional", hasProject: true } },
    ];

    functionalQueries.forEach(({ query, expected }) => {
      it(`should extract functional category from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe(expected.category);
        if (expected.hasProject) {
          expect(result.projectNames.length).toBeGreaterThan(0);
        }
        if (expected.timeDays) {
          expect(result.timePeriodDays).toBe(expected.timeDays);
        }
      });
    });
  });

  // ============================================================================
  // CODEQUALITY CATEGORY TESTS (NEW - Includes SonarQube + Snyk)
  // ============================================================================
  describe("CodeQuality Query Extraction", () => {
    const qualityQueries = [
      // SonarQube queries
      { query: "SonarQube analysis for eWallet", expected: { category: "quality", hasProject: true } },
      { query: "SonarQube ratings for CPTK", expected: { category: "quality", hasProject: true } },
      { query: "SonarQube metrics for CMDM", expected: { category: "quality", hasProject: true } },

      // Code quality general
      { query: "Code quality for CPTK", expected: { category: "quality", hasProject: true } },
      { query: "quality posture for SFDC", expected: { category: "quality", hasProject: true } },
      { query: "code quality metrics for eWallet", expected: { category: "quality", hasProject: true } },

      // Specific metrics
      { query: "Technical debt for CMDM", expected: { category: "quality", hasProject: true } },
      { query: "Code coverage for fusion", expected: { category: "quality", hasProject: true } },
      { query: "Maintainability rating for SFDC", expected: { category: "quality", hasProject: true } },
      { query: "Code smells in core services", expected: { category: "quality", hasProject: true } },
      { query: "reliability rating for CPTK", expected: { category: "quality", hasProject: true } },
      { query: "security hotspots in eWallet", expected: { category: "quality", hasProject: true } },
      { query: "code duplication for CMDM", expected: { category: "quality", hasProject: true } },

      // Code security (Snyk - project-specific)
      { query: "Snyk vulnerabilities for CPTK", expected: { category: "quality", hasProject: true } },
      { query: "Snyk analysis for eWallet", expected: { category: "quality", hasProject: true } },
      { query: "code vulnerabilities in eWallet", expected: { category: "quality", hasProject: true } },
      { query: "dependency vulnerabilities for CMDM", expected: { category: "quality", hasProject: true } },
      { query: "npm package vulnerabilities in SFDC", expected: { category: "quality", hasProject: true } },
      { query: "maven vulnerabilities for CPTK", expected: { category: "quality", hasProject: true } },
      { query: "library vulnerabilities in payment portal", expected: { category: "quality", hasProject: true } },
      { query: "external dependency issues for core services", expected: { category: "quality", hasProject: true } },
      { query: "vulnerabilities for CPTK", expected: { category: "quality", hasProject: true } }, // Project-specific = code
      { query: "security issues in CMDM code", expected: { category: "quality", hasProject: true } },
    ];

    qualityQueries.forEach(({ query, expected }) => {
      it(`should extract quality category from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe(expected.category);
        if (expected.hasProject) {
          expect(result.projectNames.length).toBeGreaterThan(0);
        }
      });
    });
  });

  // ============================================================================
  // OPERATIONAL CATEGORY TESTS (NEW - Fix metricCategory omission)
  // ============================================================================
  describe("Operational Query Extraction", () => {
    const operationalQueries = [
      // Uptime/Availability
      { query: "Uptime for eWallet last month", expected: { category: "operational", hasProject: true, timeDays: 30 } },
      { query: "Availability for payment portal", expected: { category: "operational", hasProject: true } },
      { query: "uptime metrics for CPTK", expected: { category: "operational", hasProject: true } },
      { query: "SLA compliance for SFDC", expected: { category: "operational", hasProject: true } },

      // Incidents
      { query: "P1 incidents for CPTK", expected: { category: "operational", hasProject: true } },
      { query: "P2 incidents for CMDM", expected: { category: "operational", hasProject: true } },
      { query: "Incidents for CPTK", expected: { category: "operational", hasProject: true } },
      { query: "incident count for eWallet", expected: { category: "operational", hasProject: true } },

      // Outages
      { query: "Outages for SFDC last quarter", expected: { category: "operational", hasProject: true, timeDays: 90 } },
      { query: "downtime for CPTK", expected: { category: "operational", hasProject: true } },
      { query: "service outages for payment portal", expected: { category: "operational", hasProject: true } },

      // ServiceNow
      { query: "ServiceNow tickets for CMDM", expected: { category: "operational", hasProject: true } },
      { query: "change requests for SFDC", expected: { category: "operational", hasProject: true } },
      { query: "ServiceNow incidents for eWallet", expected: { category: "operational", hasProject: true } },

      // Alerts/Monitoring
      { query: "Alerts for kafka last week", expected: { category: "operational", hasProject: true, timeDays: 7 } },
      { query: "monitoring status for CPTK", expected: { category: "operational", hasProject: true } },
      { query: "alert count for SFDC", expected: { category: "operational", hasProject: true } },

      // Natural language
      { query: "operational status for CMDM", expected: { category: "operational", hasProject: true } },
      { query: "How stable is eWallet?", expected: { category: "operational", hasProject: true } },
      { query: "Is CPTK up?", expected: { category: "operational", hasProject: true } },
    ];

    operationalQueries.forEach(({ query, expected }) => {
      it(`should extract operational category from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe(expected.category);
        if (expected.hasProject) {
          expect(result.projectNames.length).toBeGreaterThan(0);
        }
        if (expected.timeDays) {
          expect(result.timePeriodDays).toBe(expected.timeDays);
        }
      });
    });
  });

  // ============================================================================
  // SPRINTDATA CATEGORY TESTS (NEW - Fix metricCategory omission)
  // ============================================================================
  describe("SprintData Query Extraction", () => {
    const sprintdataQueries = [
      // Velocity queries
      { query: "Sprint velocity for CPTK", expected: { category: "sprintdata", hasProject: true } },
      { query: "Team velocity for SFDC", expected: { category: "sprintdata", hasProject: true } },
      { query: "velocity trend for CMDM", expected: { category: "sprintdata", hasProject: true } },
      { query: "velocity for eWallet", expected: { category: "sprintdata", hasProject: true } },

      // Story points
      { query: "Story points for CMDM", expected: { category: "sprintdata", hasProject: true } },
      { query: "story point completion for CPTK", expected: { category: "sprintdata", hasProject: true } },
      { query: "points delivered by SFDC", expected: { category: "sprintdata", hasProject: true } },

      // Burndown
      { query: "Burndown for eWallet", expected: { category: "sprintdata", hasProject: true } },
      { query: "sprint burndown for teachables", expected: { category: "sprintdata", hasProject: true } },
      { query: "burndown chart for CPTK", expected: { category: "sprintdata", hasProject: true } },

      // Sprint progress/metrics
      { query: "Sprint progress for Bookfairs", expected: { category: "sprintdata", hasProject: true } },
      { query: "sprint metrics for SFDC", expected: { category: "sprintdata", hasProject: true } },
      { query: "sprint data for CPTK", expected: { category: "sprintdata", hasProject: true } },
      { query: "sprint report for CMDM", expected: { category: "sprintdata", hasProject: true } },
      { query: "commitment accuracy for eWallet", expected: { category: "sprintdata", hasProject: true } },

      // Agile metrics
      { query: "Agile metrics for teachables", expected: { category: "sprintdata", hasProject: true } },
      { query: "agile performance for CPTK", expected: { category: "sprintdata", hasProject: true } },

      // Natural language
      { query: "How is the sprint going for SFDC?", expected: { category: "sprintdata", hasProject: true } },
      { query: "Show me sprint stats for CMDM", expected: { category: "sprintdata", hasProject: true } },
    ];

    sprintdataQueries.forEach(({ query, expected }) => {
      it(`should extract sprintdata category from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe(expected.category);
        if (expected.hasProject) {
          expect(result.projectNames.length).toBeGreaterThan(0);
        }
      });
    });
  });

  // ============================================================================
  // TEAMCOMPARISON CATEGORY TESTS (NEW - Fix metricCategory omission)
  // ============================================================================
  describe("TeamComparison Query Extraction", () => {
    const teamcomparisonQueries = [
      // Explicit comparison keywords
      { query: "Compare SFDC vs IAM sprint data", expected: { category: "teamcomparison", projectCount: 2 } },
      { query: "Compare CPTK vs CMDM sprints", expected: { category: "teamcomparison", projectCount: 2 } },
      { query: "comparison of SFDC and eWallet sprint data", expected: { category: "teamcomparison", projectCount: 2 } },
      { query: "SFDC versus CMDM sprint metrics", expected: { category: "teamcomparison", projectCount: 2 } },

      // "X vs Y" format
      { query: "sprint data for CMDM vs CPTK", expected: { category: "teamcomparison", projectCount: 2 } },
      { query: "SFDC vs IAM sprint velocity", expected: { category: "teamcomparison", projectCount: 2 } },
      { query: "eWallet vs payment portal sprint data", expected: { category: "teamcomparison", projectCount: 2 } },

      // "X and Y" format (two explicit projects)
      { query: "sprint data for SFDC and IAM", expected: { category: "teamcomparison", projectCount: 2 } },
      { query: "show me CPTK and CMDM sprint data", expected: { category: "teamcomparison", projectCount: 2 } },
      { query: "SFDC and eWallet sprint metrics", expected: { category: "teamcomparison", projectCount: 2 } },

      // Benchmark
      { query: "benchmark payment portal and core services", expected: { category: "teamcomparison", projectCount: 2 } },
      { query: "benchmark CPTK vs SFDC", expected: { category: "teamcomparison", projectCount: 2 } },

      // Top N teams / Dashboard
      { query: "top 5 sprint teams", expected: { category: "teamcomparison" } },
      { query: "top 3 performing teams", expected: { category: "teamcomparison" } },
      { query: "sprint dashboard", expected: { category: "teamcomparison" } },
      { query: "team dashboard", expected: { category: "teamcomparison" } },
      { query: "all teams sprint data", expected: { category: "teamcomparison" } },
    ];

    teamcomparisonQueries.forEach(({ query, expected }) => {
      it(`should extract teamcomparison category from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe(expected.category);
        if (expected.projectCount) {
          expect(result.projectNames.length).toBe(expected.projectCount);
        }
      });
    });
  });

  // ============================================================================
  // PERFORMANCECOMPARISON CATEGORY TESTS (NEW)
  // ============================================================================
  describe("PerformanceComparison Query Extraction", () => {
    const perfComparisonQueries = [
      { query: "Compare performance CPTK and eWallet", expected: { category: "performancecomparison", projectCount: 2 } },
      { query: "SFDC vs CMDM latency", expected: { category: "performancecomparison", projectCount: 2 } },
    ];

    perfComparisonQueries.forEach(({ query, expected }) => {
      it(`should extract performancecomparison category from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe(expected.category);
        expect(result.projectNames.length).toBe(expected.projectCount);
      });
    });
  });

  // ============================================================================
  // UMBRELLA CATEGORY TESTS (Cisco Umbrella DNS Security - org-wide, no project)
  // ============================================================================
  describe("Umbrella Query Extraction", () => {
    const umbrellaQueries = [
      // Direct umbrella keywords
      { query: "What is the Umbrella endpoint coverage?", expected: { category: "umbrella" } },
      { query: "Show me the Cisco Umbrella deployment status", expected: { category: "umbrella" } },
      { query: "Umbrella compliance status", expected: { category: "umbrella" } },

      // DNS security queries
      { query: "Show me the DNS security posture", expected: { category: "umbrella" } },
      { query: "What is our DNS protection status?", expected: { category: "umbrella" } },
      { query: "DNS security overview", expected: { category: "umbrella" } },

      // SWG (Secure Web Gateway) queries
      { query: "SWG coverage percentage", expected: { category: "umbrella" } },
      { query: "What is our Secure Web Gateway coverage?", expected: { category: "umbrella" } },

      // Blocked domains / threat intelligence
      { query: "How many domains are blocked?", expected: { category: "umbrella" } },
      { query: "Show me the top blocked domains", expected: { category: "umbrella" } },
      { query: "Are there any malicious domains in our block lists?", expected: { category: "umbrella" } },
      { query: "What domains have high DGA scores?", expected: { category: "umbrella" } },

      // Deployment / endpoint coverage
      { query: "How many endpoints have Umbrella installed?", expected: { category: "umbrella" } },
      { query: "Umbrella version compliance", expected: { category: "umbrella" } },
      { query: "Which endpoints are missing the Umbrella client?", expected: { category: "umbrella" } },
      { query: "Roaming computer deployment status", expected: { category: "umbrella" } },

      // Natural language variations
      { query: "What's our Umbrella security posture?", expected: { category: "umbrella" } },
      { query: "Give me the Cisco Umbrella dashboard", expected: { category: "umbrella" } },
      { query: "Umbrella threat intelligence report", expected: { category: "umbrella" } },
    ];

    umbrellaQueries.forEach(({ query, expected }) => {
      it(`should extract umbrella category from: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe(expected.category);
        // Umbrella is org-wide — projectNames must be empty
        expect(result.projectNames).toEqual([]);
      });
    });
  });

  // ============================================================================
  // UMBRELLA vs VULNERABILITY DISAMBIGUATION (Critical edge cases)
  // ============================================================================
  describe("Umbrella vs Vulnerability Disambiguation", () => {
    it("should classify 'umbrella endpoint coverage' as umbrella, NOT vulnerability", async () => {
      const result = await extractIntentWithLLM("What is the umbrella endpoint coverage?");
      expect(result.metricCategory).toBe("umbrella");
      expect(result.projectNames).toEqual([]);
    });

    it("should classify 'DNS blocked domains' as umbrella, NOT vulnerability", async () => {
      const result = await extractIntentWithLLM("Show me DNS blocked domains");
      expect(result.metricCategory).toBe("umbrella");
      expect(result.projectNames).toEqual([]);
    });

    it("should classify 'Linux server vulnerabilities' as vulnerability, NOT umbrella", async () => {
      const result = await extractIntentWithLLM("Show me Linux server vulnerabilities");
      expect(result.metricCategory).toBe("vulnerability");
    });

    it("should classify 'Qualys vulnerability report' as vulnerability, NOT umbrella", async () => {
      const result = await extractIntentWithLLM("Qualys vulnerability report for our servers");
      expect(result.metricCategory).toBe("vulnerability");
    });

    it("should classify 'blocklist domains' as umbrella", async () => {
      const result = await extractIntentWithLLM("Show me the blocklist domains");
      expect(result.metricCategory).toBe("umbrella");
      expect(result.projectNames).toEqual([]);
    });
  });

  // ============================================================================
  // NA CATEGORY TESTS (NEW - Unclear/Greeting queries)
  // ============================================================================
  describe("NA Query Extraction", () => {
    const naQueries = [
      // Greetings
      "Hello, how are you?",
      "Hi there",
      "Good morning",
      "Hey",

      // Help requests
      "what can you do?",
      "help me",
      "How do I use this?",
      "What are your capabilities?",

      // Ambiguous/Unclear
      "Show me stats for SFDC",  // "stats" is too generic
      "Give me information",
      "unclear random query",
      "asdf gibberish",
      "show me stuff",

      // Thank you/Politeness
      "thank you",
      "thanks",
      "appreciate it",
    ];

    naQueries.forEach((query) => {
      it(`should return NA for unclear query: "${query}"`, async () => {
        const result = await extractIntentWithLLM(query);
        expect(result.metricCategory).toBe("NA");
      });
    });
  });
});
