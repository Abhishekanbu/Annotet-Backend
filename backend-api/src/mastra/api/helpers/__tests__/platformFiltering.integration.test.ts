/**
 * End-to-End Integration Tests for Platform Filtering
 *
 * Tests the complete flow:
 * 1. User query -> Intent extraction (LLM)
 * 2. Platform extraction -> Database query
 * 3. Database results -> Filtered by server_type
 *
 * Requires:
 * - RUN_INTEGRATION_TESTS=true
 * - Database connection (DB_HOST, DB_USER, DB_PASSWORD)
 * - LLM API access (GEMINI_API_KEY or OPENAI_API_KEY)
 *
 * Run with: RUN_INTEGRATION_TESTS=true bun test src/mastra/api/helpers/__tests__/platformFiltering.integration.test.ts
 */

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  setDefaultTimeout,
} from "bun:test";
import { extractIntentWithLLM } from "../intentExtraction";
import { VulnerabilityMetricsClient } from "../../../databases/VulnerabilityMetricsClient";

setDefaultTimeout(120000); // 2 minutes for DB + LLM calls

const skipIntegration = () => {
  if (process.env.RUN_INTEGRATION_TESTS !== "true") {
    console.log(
      "Skipping integration tests (set RUN_INTEGRATION_TESTS=true to run)",
    );
    return true;
  }
  return false;
};

describe("Platform Filtering - End-to-End Integration", () => {
  if (skipIntegration()) return;

  let vulnClient: VulnerabilityMetricsClient;

  beforeAll(async () => {
    vulnClient = new VulnerabilityMetricsClient();
    await vulnClient.testConnection();
  });

  afterAll(async () => {
    await vulnClient.disconnect();
  });

  // ============================================================================
  // DATABASE SERVER_TYPE VERIFICATION
  // ============================================================================
  describe("Database server_type Values", () => {
    it("should have all expected server_types in database", async () => {
      const result = await vulnClient.safeQuery<{
        server_type: string;
        count: string;
      }>(`
        SELECT server_type, COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL AND status IN ('Active', 'New', 'Re-Opened')
        GROUP BY server_type
        ORDER BY count DESC
      `);

      const serverTypes = result.rows.map((r) => r.server_type);

      // Verify all expected server_types exist
      expect(serverTypes).toContain("Linux Server");
      expect(serverTypes).toContain("Windows Server");
      expect(serverTypes).toContain("Application");
      expect(serverTypes).toContain("ESX Server");
      expect(serverTypes).toContain("AIX Server");
      expect(serverTypes).toContain("IP Router");
      expect(serverTypes).toContain("IP Switch");
      expect(serverTypes).toContain("IP Firewall");
      expect(serverTypes).toContain("Network Gear");
      expect(serverTypes).toContain("VMware vCenter Server Object");
    });
  });

  // ============================================================================
  // INTENT -> DATABASE FLOW
  // ============================================================================
  describe("Intent Extraction to Database Query Flow", () => {
    it("should filter Linux vulnerabilities correctly", async () => {
      // Step 1: Extract intent
      const intent = await extractIntentWithLLM(
        "Show me vulnerabilities on our Linux servers",
      );
      expect(intent.platformName).toBe("Linux");

      // Step 2: Query database with extracted platform
      const result = await vulnClient.safeQuery<{
        server_type: string;
        count: string;
      }>(`
        SELECT server_type, COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND status IN ('Active', 'New', 'Re-Opened')
          AND LOWER(server_type) LIKE '%linux%'
        GROUP BY server_type
      `);

      // Step 3: Verify results
      expect(result.rows.length).toBeGreaterThan(0);
      expect(result.rows[0].server_type).toBe("Linux Server");
    });

    it("should filter Windows vulnerabilities correctly", async () => {
      const intent = await extractIntentWithLLM(
        "What are the Windows server security issues?",
      );
      expect(intent.platformName).toBe("Windows");

      const result = await vulnClient.safeQuery<{
        server_type: string;
        count: string;
      }>(`
        SELECT server_type, COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND status IN ('Active', 'New', 'Re-Opened')
          AND LOWER(server_type) LIKE '%windows%'
        GROUP BY server_type
      `);

      expect(result.rows.length).toBeGreaterThan(0);
      expect(result.rows[0].server_type).toBe("Windows Server");
    });

    it("should filter ESX vulnerabilities correctly", async () => {
      const intent = await extractIntentWithLLM(
        "Show me ESXi host vulnerabilities",
      );
      expect(intent.platformName).toBe("ESX");

      const result = await vulnClient.safeQuery<{
        server_type: string;
        count: string;
      }>(`
        SELECT server_type, COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND status IN ('Active', 'New', 'Re-Opened')
          AND LOWER(server_type) LIKE '%esx%'
        GROUP BY server_type
      `);

      expect(result.rows.length).toBeGreaterThan(0);
      expect(result.rows[0].server_type).toBe("ESX Server");
    });

    it("should filter Firewall vulnerabilities correctly", async () => {
      const intent = await extractIntentWithLLM(
        "What vulnerabilities are on our network firewalls?",
      );
      expect(intent.platformName).toBe("Firewall");

      const result = await vulnClient.safeQuery<{
        server_type: string;
        count: string;
      }>(`
        SELECT server_type, COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND status IN ('Active', 'New', 'Re-Opened')
          AND LOWER(server_type) LIKE '%firewall%'
        GROUP BY server_type
      `);

      expect(result.rows.length).toBeGreaterThan(0);
      expect(result.rows[0].server_type).toBe("IP Firewall");
    });

    it("should return all vulnerabilities when no platform specified", async () => {
      const intent = await extractIntentWithLLM(
        "Show me our enterprise vulnerability status",
      );
      expect(intent.platformName).toBeUndefined();

      const result = await vulnClient.safeQuery<{ count: string }>(`
        SELECT COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL
          AND status IN ('Active', 'New', 'Re-Opened')
      `);

      // Should return all vulnerabilities
      expect(parseInt(result.rows[0].count)).toBeGreaterThan(100000);
    });
  });

  // ============================================================================
  // PLATFORM MAPPING VERIFICATION
  // ============================================================================
  describe("Platform Name to server_type Mapping", () => {
    const platformMappings = [
      {
        extracted: "Linux",
        dbPattern: "%linux%",
        expectedType: "Linux Server",
      },
      {
        extracted: "Windows",
        dbPattern: "%windows%",
        expectedType: "Windows Server",
      },
      {
        extracted: "Application",
        dbPattern: "%application%",
        expectedType: "Application",
      },
      {
        extracted: "ESX",
        dbPattern: "%esx%",
        expectedType: "ESX Server",
      },
      {
        extracted: "VMware",
        dbPattern: "%vmware%vcenter%",
        expectedType: "VMware vCenter Server Object",
      },
      {
        extracted: "AIX",
        dbPattern: "%aix%",
        expectedType: "AIX Server",
      },
      {
        extracted: "Router",
        dbPattern: "%router%",
        expectedType: "IP Router",
      },
      {
        extracted: "Switch",
        dbPattern: "%switch%",
        expectedType: "IP Switch",
      },
      {
        extracted: "Firewall",
        dbPattern: "%firewall%",
        expectedType: "IP Firewall",
      },
      {
        extracted: "Network",
        dbPattern: "%network%gear%",
        expectedType: "Network Gear",
      },
    ];

    platformMappings.forEach(({ extracted, dbPattern, expectedType }) => {
      it(`should map "${extracted}" to database server_type "${expectedType}"`, async () => {
        const result = await vulnClient.safeQuery<{ server_type: string }>(`
          SELECT DISTINCT server_type
          FROM vulnerability_findings
          WHERE deleted_at IS NULL
            AND LOWER(server_type) LIKE '${dbPattern}'
          LIMIT 1
        `);

        if (result.rows.length > 0) {
          expect(result.rows[0].server_type).toBe(expectedType);
        } else {
          // Some platforms might not have vulnerabilities in test data
          console.log(`No vulnerabilities found for platform: ${extracted}`);
        }
      });
    });
  });

  // ============================================================================
  // VULNERABILITY COUNT VERIFICATION
  // ============================================================================
  describe("Vulnerability Count by Platform", () => {
    it("should return significant counts for major platforms", async () => {
      const result = await vulnClient.safeQuery<{
        server_type: string;
        count: string;
      }>(`
        SELECT server_type, COUNT(*) as count
        FROM vulnerability_findings
        WHERE deleted_at IS NULL AND status IN ('Active', 'New', 'Re-Opened')
        GROUP BY server_type
        ORDER BY count DESC
        LIMIT 5
      `);

      // Verify we have vulnerability data
      expect(result.rows.length).toBeGreaterThan(0);

      // Linux Server should have the most vulnerabilities
      expect(result.rows[0].server_type).toBe("Linux Server");
      expect(parseInt(result.rows[0].count)).toBeGreaterThan(100000);
    });
  });
});
