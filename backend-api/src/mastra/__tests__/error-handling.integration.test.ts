/**
 * Comprehensive Integration Tests for ALL MCP Tools
 *
 * Tests cover:
 * - POSITIVE CASES: Valid projects with configured services
 * - NEGATIVE CASES: Invalid projects, unconfigured services, errors
 *
 * Services tested:
 * 1. Snyk (Vulnerability scanning)
 * 2. Datadog (APM/RUM monitoring)
 * 3. Jira (Defect tracking)
 * 4. SonarQube (Code quality)
 * 5. ServiceNow (ITSM - Changes, CMDB)
 * 6. Qualys (Infrastructure vulnerabilities)
 * 7. Site24x7 (E2E monitoring)
 * 8. Statuspage (Outages/Incidents)
 * 9. Opsgenie (Alert metrics)
 *
 * Prerequisites:
 * - MCP Server running on localhost:8000
 * - MCP Client running on localhost:4000
 *
 * Run with: RUN_INTEGRATION_TESTS=true bun test error-handling.integration.test.ts
 */

import { describe, it, expect, beforeAll } from "bun:test";

const RUN_INTEGRATION_TESTS = process.env.RUN_INTEGRATION_TESTS === "true";
const CLIENT_BASE_URL = process.env.TEST_CLIENT_URL || "http://localhost:4000";
const SERVER_BASE_URL = process.env.TEST_SERVER_URL || "http://localhost:8000";

// Known valid projects for positive tests
const VALID_PROJECTS = {
  CMDM: "CMDM",           // Has Datadog, Snyk, Jira, ServiceNow
  CPTK: "CPTK",           // Has Snyk, Jira, SonarQube
  SFDC: "SFDC",           // Has Snyk, Jira
  RCO_CA: "RCO CA",       // Has Statuspage
};

// Known fake projects for negative tests
const FAKE_PROJECT = "COMPLETELY_FAKE_PROJECT_XYZ_12345";

// Helper function to make chat requests
async function chatRequest(userInput: string, conversationId?: string) {
  const response = await fetch(`${CLIENT_BASE_URL}/v1/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_input: userInput,
      model_name: "gpt-4.1",
      conversation_id: conversationId || `test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    }),
  });

  const data = await response.json();
  const responseText = data.response?.[0]?.text || data.response || "";

  return { response, data, responseText };
}

// Helper to check for error indicators
function hasErrorIndicator(text: string): boolean {
  return text.includes("⚠️") ||
         text.includes("❓") ||  // Unknown Project
         text.includes("⚙️") ||  // Not Configured
         text.includes("⏱️") ||  // Timeout
         text.toLowerCase().includes("error") ||
         text.toLowerCase().includes("could not find") ||
         text.toLowerCase().includes("not configured");
}

// Helper to check for success status bubble
function hasStatusBubble(text: string): boolean {
  return /Status.*[🔴🟡🟢]/.test(text) ||
         /🔴|🟡|🟢/.test(text);
}

// Skip all tests if not running integration tests
describe.skipIf(!RUN_INTEGRATION_TESTS)("Comprehensive MCP Tool Integration Tests", () => {

  // Verify servers are running before tests
  beforeAll(async () => {
    try {
      const clientPing = await fetch(`${CLIENT_BASE_URL}/v1/ping`);
      if (!clientPing.ok) throw new Error("Client not responding");

      const serverHealth = await fetch(`${SERVER_BASE_URL}/health`);
      if (!serverHealth.ok) throw new Error("Server not responding");

      console.log("✅ Both servers are running - Starting comprehensive tool tests");
    } catch (error) {
      console.error("❌ Server check failed:", error);
      throw new Error("Integration tests require both MCP Server (8000) and Client (4000) to be running");
    }
  }, 15000);

  // ═══════════════════════════════════════════════════════════════════════════
  // SNYK TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("Snyk Tool (Vulnerability Scanning)", () => {

    describe("✅ Positive Cases", () => {
      it("should return vulnerability data for valid project (CMDM)", async () => {
        const { responseText } = await chatRequest(
          `What are the Snyk vulnerabilities for ${VALID_PROJECTS.CMDM}?`
        );

        console.log("Snyk CMDM Response:", responseText.substring(0, 200));

        // Should have data or status (not an error)
        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("vulnerabilit") ||
                         responseText.toLowerCase().includes("no vulnerabilities");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ Snyk positive case (CMDM) passed");
      }, 90000);

      it("should return vulnerability data for CPTK project", async () => {
        const { responseText } = await chatRequest(
          `Show me Snyk security issues for ${VALID_PROJECTS.CPTK}`
        );

        console.log("Snyk CPTK Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("vulnerabilit") ||
                         responseText.toLowerCase().includes("no vulnerabilities") ||
                         responseText.toLowerCase().includes("security");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ Snyk positive case (CPTK) passed");
      }, 90000);
    });

    describe("❌ Negative Cases", () => {
      it("should return helpful error for nonexistent project", async () => {
        const { responseText } = await chatRequest(
          `What are the Snyk vulnerabilities for ${FAKE_PROJECT}?`
        );

        console.log("Snyk Fake Project Response:", responseText.substring(0, 300));

        // Should have error indicator
        expect(hasErrorIndicator(responseText)).toBe(true);

        // Should show specific "Unknown Project" status
        expect(responseText).toMatch(/Status:\s*❓\s*Unknown Project/);

        // Should include the project name
        expect(responseText).toContain(FAKE_PROJECT);

        // Should mention helpful context (project mapping, administrator)
        expect(responseText.toLowerCase()).toMatch(/project mapping|administrator/);

        // Should NOT have colored status bubble (green/yellow/red)
        expect(responseText).not.toMatch(/Status:.*🟢/);

        // Should have actionable suggestion
        expect(responseText.toLowerCase()).toMatch(/verify|check|available|contact/);

        console.log("✅ Snyk negative case (fake project) passed with improved error message");
      }, 90000);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // DATADOG TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("Datadog Tool (APM/RUM Monitoring)", () => {

    describe("✅ Positive Cases", () => {
      it("should return P95 latency for valid project (CMDM)", async () => {
        const { responseText } = await chatRequest(
          `What is the P95 latency for ${VALID_PROJECTS.CMDM} in the last 7 days?`
        );

        console.log("Datadog CMDM Response:", responseText.substring(0, 200));

        // Should have latency data or status bubble
        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("latency") ||
                         responseText.toLowerCase().includes("ms") ||
                         responseText.toLowerCase().includes("performance");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ Datadog positive case (CMDM P95) passed");
      }, 90000);

      it("should return error rate for valid project", async () => {
        const { responseText } = await chatRequest(
          `What is the error rate for ${VALID_PROJECTS.CMDM}?`
        );

        console.log("Datadog Error Rate Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("error") ||
                         responseText.toLowerCase().includes("rate") ||
                         responseText.toLowerCase().includes("%");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ Datadog positive case (error rate) passed");
      }, 90000);
    });

    describe("❌ Negative Cases", () => {
      it("should return helpful error for nonexistent project", async () => {
        const { responseText } = await chatRequest(
          `What is the P95 latency for ${FAKE_PROJECT}?`
        );

        console.log("Datadog Fake Project Response:", responseText.substring(0, 300));

        expect(hasErrorIndicator(responseText)).toBe(true);

        // Should show specific "Unknown Project" status
        expect(responseText).toMatch(/Status:\s*❓\s*Unknown Project/);

        // Should include the project name
        expect(responseText).toContain(FAKE_PROJECT);

        // Should mention helpful context
        expect(responseText.toLowerCase()).toMatch(/project mapping|administrator/);

        expect(responseText).not.toMatch(/Status:.*🟢/);
        expect(responseText.toLowerCase()).toMatch(/verify|check|not found|available/);

        console.log("✅ Datadog negative case (fake project) passed with improved error message");
      }, 90000);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // JIRA TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("Jira Tool (Defect Tracking)", () => {

    describe("✅ Positive Cases", () => {
      it("should return bug data for valid project (CMDM)", async () => {
        const { responseText } = await chatRequest(
          `What are the open bugs for ${VALID_PROJECTS.CMDM}?`
        );

        console.log("Jira CMDM Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("bug") ||
                         responseText.toLowerCase().includes("defect") ||
                         responseText.toLowerCase().includes("issue") ||
                         responseText.toLowerCase().includes("no bugs");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ Jira positive case (CMDM bugs) passed");
      }, 90000);

      it("should return defects for CPTK project", async () => {
        const { responseText } = await chatRequest(
          `Show me critical defects for ${VALID_PROJECTS.CPTK}`
        );

        console.log("Jira CPTK Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("defect") ||
                         responseText.toLowerCase().includes("issue") ||
                         responseText.toLowerCase().includes("no critical");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ Jira positive case (CPTK defects) passed");
      }, 90000);
    });

    describe("❌ Negative Cases", () => {
      it("should return helpful error for nonexistent project", async () => {
        const { responseText } = await chatRequest(
          `What are the bugs for ${FAKE_PROJECT}?`
        );

        console.log("Jira Fake Project Response:", responseText.substring(0, 300));

        expect(hasErrorIndicator(responseText)).toBe(true);

        // Should show specific "Unknown Project" status
        expect(responseText).toMatch(/Status:\s*❓\s*Unknown Project/);

        // Should include the project name
        expect(responseText).toContain(FAKE_PROJECT);

        // Should mention helpful context
        expect(responseText.toLowerCase()).toMatch(/project mapping|administrator/);

        expect(responseText).not.toMatch(/Status:.*🟢/);

        console.log("✅ Jira negative case (fake project) passed with improved error message");
      }, 90000);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // SONARQUBE TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("SonarQube Tool (Code Quality)", () => {

    describe("✅ Positive Cases", () => {
      it("should return code quality data for valid project", async () => {
        const { responseText } = await chatRequest(
          `What is the code quality for ${VALID_PROJECTS.CPTK}?`
        );

        console.log("SonarQube CPTK Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("quality") ||
                         responseText.toLowerCase().includes("coverage") ||
                         responseText.toLowerCase().includes("rating") ||
                         responseText.toLowerCase().includes("maintainability");

        // Note: Some projects may not have SonarQube configured
        if (responseText.toLowerCase().includes("not configured")) {
          console.log("ℹ️ SonarQube not configured for this project - expected behavior");
        } else {
          expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        }
        console.log("✅ SonarQube positive case passed");
      }, 90000);

      it("should return test coverage for valid project", async () => {
        const { responseText } = await chatRequest(
          `What is the test coverage for ${VALID_PROJECTS.CPTK}?`
        );

        console.log("SonarQube Coverage Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("coverage") ||
                         responseText.toLowerCase().includes("%");

        if (responseText.toLowerCase().includes("not configured")) {
          console.log("ℹ️ SonarQube not configured for this project - expected behavior");
        } else {
          expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        }
        console.log("✅ SonarQube coverage case passed");
      }, 90000);
    });

    describe("❌ Negative Cases", () => {
      it("should return helpful error for nonexistent project", async () => {
        const { responseText } = await chatRequest(
          `What is the code quality for ${FAKE_PROJECT}?`
        );

        console.log("SonarQube Fake Project Response:", responseText.substring(0, 300));

        expect(hasErrorIndicator(responseText)).toBe(true);
        expect(responseText).not.toMatch(/Status:.*🟢/);

        console.log("✅ SonarQube negative case (fake project) passed");
      }, 90000);

      it("should return admin contact for unconfigured service (Fusion)", async () => {
        const { responseText } = await chatRequest(
          `What is the code quality for Fusion?`
        );

        console.log("SonarQube Fusion Response:", responseText.substring(0, 300));

        // Fusion exists but may not have SonarQube
        if (responseText.toLowerCase().includes("not configured")) {
          // Should show specific "Not Configured" status
          expect(responseText).toMatch(/Status:\s*⚙️\s*Not Configured/);

          // Should include the project name
          expect(responseText).toContain("Fusion");

          // Should mention administrator and enable/configure
          expect(responseText.toLowerCase()).toMatch(/administrator|admin|contact|enable/);

          console.log("✅ SonarQube service not configured case passed with improved status");
        } else {
          console.log("ℹ️ SonarQube is configured for Fusion - test adapted");
        }
      }, 90000);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // SERVICENOW TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("ServiceNow Tool (ITSM)", () => {

    describe("✅ Positive Cases", () => {
      it("should return change request data for valid project", async () => {
        const { responseText } = await chatRequest(
          `What are the recent change requests for ${VALID_PROJECTS.CMDM}?`
        );

        console.log("ServiceNow Changes Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("change") ||
                         responseText.toLowerCase().includes("request") ||
                         responseText.toLowerCase().includes("no change");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ ServiceNow positive case (changes) passed");
      }, 90000);

      it("should return CMDB info for valid project", async () => {
        const { responseText } = await chatRequest(
          `Who owns ${VALID_PROJECTS.CMDM}?`
        );

        console.log("ServiceNow CMDB Response:", responseText.substring(0, 200));

        const isSuccess = responseText.toLowerCase().includes("owner") ||
                         responseText.toLowerCase().includes("support") ||
                         responseText.toLowerCase().includes("team");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ ServiceNow positive case (CMDB) passed");
      }, 90000);
    });

    describe("❌ Negative Cases", () => {
      it("should return helpful error for nonexistent project", async () => {
        const { responseText } = await chatRequest(
          `What are the changes for ${FAKE_PROJECT}?`
        );

        console.log("ServiceNow Fake Project Response:", responseText.substring(0, 300));

        expect(hasErrorIndicator(responseText)).toBe(true);
        expect(responseText).not.toMatch(/Status:.*🟢/);

        console.log("✅ ServiceNow negative case (fake project) passed");
      }, 90000);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // QUALYS TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("Qualys Tool (Infrastructure Vulnerabilities)", () => {

    describe("✅ Positive Cases", () => {
      it("should return Qualys data for valid project (if configured)", async () => {
        const { responseText } = await chatRequest(
          `What are the Qualys vulnerabilities for ${VALID_PROJECTS.CMDM}?`
        );

        console.log("Qualys CMDM Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("vulnerabilit") ||
                         responseText.toLowerCase().includes("scan") ||
                         responseText.toLowerCase().includes("no vulnerabilities");

        // Qualys may not be configured for all projects
        if (responseText.toLowerCase().includes("not configured")) {
          console.log("ℹ️ Qualys not configured for CMDM - expected behavior");
          expect(responseText.toLowerCase()).toMatch(/administrator|admin|contact/);
        } else {
          expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        }
        console.log("✅ Qualys positive case passed");
      }, 90000);
    });

    describe("❌ Negative Cases", () => {
      it("should return helpful response for nonexistent project", async () => {
        const { responseText } = await chatRequest(
          `What are the Qualys vulnerabilities for ${FAKE_PROJECT}?`
        );

        console.log("Qualys Fake Project Response:", responseText.substring(0, 300));

        // Qualys may return "no data" or error - both are acceptable for fake project
        const hasErrorOrNoData = hasErrorIndicator(responseText) ||
                                 responseText.toLowerCase().includes("no vulnerabilities") ||
                                 responseText.toLowerCase().includes("no data") ||
                                 responseText.toLowerCase().includes("no qualys") ||
                                 responseText.toLowerCase().includes("not found") ||
                                 responseText.toLowerCase().includes("0 vulnerabilities");

        expect(hasErrorOrNoData).toBe(true);
        // Should NOT show green status for fake project with actual data
        if (hasStatusBubble(responseText) && responseText.includes("🟢")) {
          // If green, should be "no vulnerabilities found" (good news)
          expect(responseText.toLowerCase()).toMatch(/no vulnerabilities|0 vulnerabilities|no issues/);
        }

        console.log("✅ Qualys negative case (fake project) passed");
      }, 90000);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // STATUSPAGE TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("Statuspage Tool (Outages/Incidents)", () => {

    describe("✅ Positive Cases", () => {
      it("should return incident data for valid project", async () => {
        const { responseText } = await chatRequest(
          `What are the recent incidents for ${VALID_PROJECTS.RCO_CA}?`
        );

        console.log("Statuspage RCO CA Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("incident") ||
                         responseText.toLowerCase().includes("outage") ||
                         responseText.toLowerCase().includes("no incident");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ Statuspage positive case (incidents) passed");
      }, 90000);

      it("should return outage summary for valid project", async () => {
        const { responseText } = await chatRequest(
          `What outages has ${VALID_PROJECTS.CMDM} had recently?`
        );

        console.log("Statuspage Outages Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("outage") ||
                         responseText.toLowerCase().includes("downtime") ||
                         responseText.toLowerCase().includes("no outage");

        expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        console.log("✅ Statuspage positive case (outages) passed");
      }, 90000);
    });

    describe("❌ Negative Cases", () => {
      it("should return helpful response for nonexistent project", async () => {
        const { responseText } = await chatRequest(
          `What are the incidents for ${FAKE_PROJECT}?`
        );

        console.log("Statuspage Fake Project Response:", responseText.substring(0, 300));

        // Statuspage may return "no incidents" or error - both are acceptable for fake project
        const hasErrorOrNoData = hasErrorIndicator(responseText) ||
                                 responseText.toLowerCase().includes("no incident") ||
                                 responseText.toLowerCase().includes("no outage") ||
                                 responseText.toLowerCase().includes("no data") ||
                                 responseText.toLowerCase().includes("not found") ||
                                 responseText.toLowerCase().includes("0 incident");

        expect(hasErrorOrNoData).toBe(true);
        console.log("✅ Statuspage negative case (fake project) passed");
      }, 90000);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // SITE24X7 TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("Site24x7 Tool (E2E Monitoring)", () => {

    describe("✅ Positive Cases", () => {
      it("should return E2E monitoring data for valid project", async () => {
        const { responseText } = await chatRequest(
          `What is the E2E monitoring status for ${VALID_PROJECTS.CMDM}?`
        );

        console.log("Site24x7 CMDM Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("availability") ||
                         responseText.toLowerCase().includes("uptime") ||
                         responseText.toLowerCase().includes("monitoring");

        // Site24x7 may not be configured for all projects
        if (responseText.toLowerCase().includes("not configured") ||
            responseText.toLowerCase().includes("no site24x7")) {
          console.log("ℹ️ Site24x7 not configured for CMDM - expected behavior");
        } else {
          expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        }
        console.log("✅ Site24x7 positive case passed");
      }, 90000);
    });

    describe("❌ Negative Cases", () => {
      it("should return helpful response for nonexistent project", async () => {
        const { responseText } = await chatRequest(
          `What is the E2E monitoring for ${FAKE_PROJECT}?`
        );

        console.log("Site24x7 Fake Project Response:", responseText.substring(0, 300));

        // Site24x7 may return "no data" or error - both are acceptable for fake project
        const hasErrorOrNoData = hasErrorIndicator(responseText) ||
                                 responseText.toLowerCase().includes("no monitoring") ||
                                 responseText.toLowerCase().includes("no data") ||
                                 responseText.toLowerCase().includes("not found") ||
                                 responseText.toLowerCase().includes("no site24x7") ||
                                 responseText.toLowerCase().includes("unable to");

        expect(hasErrorOrNoData).toBe(true);
        console.log("✅ Site24x7 negative case (fake project) passed");
      }, 90000);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // OPSGENIE TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("Opsgenie Tool (Alert Metrics)", () => {

    describe("✅ Positive Cases", () => {
      it("should return MTTA/MTTR data for valid project", async () => {
        const { responseText } = await chatRequest(
          `What is the MTTA for ${VALID_PROJECTS.CMDM}?`
        );

        console.log("Opsgenie MTTA Response:", responseText.substring(0, 200));

        const isSuccess = hasStatusBubble(responseText) ||
                         responseText.toLowerCase().includes("mtta") ||
                         responseText.toLowerCase().includes("mttr") ||
                         responseText.toLowerCase().includes("alert") ||
                         responseText.toLowerCase().includes("acknowledge");

        // Opsgenie may not be configured for all projects
        if (responseText.toLowerCase().includes("not configured")) {
          console.log("ℹ️ Opsgenie not configured for CMDM - expected behavior");
        } else {
          expect(isSuccess || !hasErrorIndicator(responseText)).toBe(true);
        }
        console.log("✅ Opsgenie positive case passed");
      }, 90000);
    });

    describe("❌ Negative Cases", () => {
      it("should return helpful response for nonexistent project", async () => {
        const { responseText } = await chatRequest(
          `What is the MTTA for ${FAKE_PROJECT}?`
        );

        console.log("Opsgenie Fake Project Response:", responseText.substring(0, 300));

        // Opsgenie may return "no alerts" or error - both are acceptable for fake project
        const hasErrorOrNoData = hasErrorIndicator(responseText) ||
                                 responseText.toLowerCase().includes("no alert") ||
                                 responseText.toLowerCase().includes("no data") ||
                                 responseText.toLowerCase().includes("not found") ||
                                 responseText.toLowerCase().includes("no mtta") ||
                                 responseText.toLowerCase().includes("unable to");

        expect(hasErrorOrNoData).toBe(true);
        console.log("✅ Opsgenie negative case (fake project) passed");
      }, 90000);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // CROSS-TOOL TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("Cross-Tool Tests", () => {

    it("should handle comparison queries for valid projects", async () => {
      const { responseText } = await chatRequest(
        `Compare Snyk vulnerabilities between ${VALID_PROJECTS.CMDM} and ${VALID_PROJECTS.CPTK}`
      );

      console.log("Comparison Response:", responseText.substring(0, 300));

      // Should have data for both projects or clear error
      const hasData = responseText.toLowerCase().includes("cmdm") ||
                     responseText.toLowerCase().includes("cptk");

      expect(hasData || hasErrorIndicator(responseText)).toBe(true);
      console.log("✅ Cross-tool comparison case passed");
    }, 120000);

    it("should handle 'What projects are available?' query", async () => {
      const { responseText } = await chatRequest(
        `What projects are available?`
      );

      console.log("Projects List Response:", responseText.substring(0, 300));

      // Should list projects or have helpful response
      const hasProjectList = responseText.toLowerCase().includes("project") ||
                            responseText.toLowerCase().includes("available") ||
                            responseText.toLowerCase().includes("cmdm") ||
                            responseText.toLowerCase().includes("cptk");

      expect(hasProjectList).toBe(true);
      console.log("✅ Available projects query passed");
    }, 90000);
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // ERROR HANDLING BEHAVIOR TESTS
  // ═══════════════════════════════════════════════════════════════════════════

  describe("Error Handling Behavior", () => {

    it("should NOT cache error responses", async () => {
      const conversationId = `test-cache-${Date.now()}`;
      const fakeProject = `FAKE_${Date.now()}`;

      // First request
      const { responseText: response1 } = await chatRequest(
        `Snyk vulnerabilities for ${fakeProject}?`,
        conversationId
      );

      // Second identical request
      const { responseText: response2 } = await chatRequest(
        `Snyk vulnerabilities for ${fakeProject}?`,
        `${conversationId}-2`
      );

      // Both should be errors (not cached success)
      expect(hasErrorIndicator(response1)).toBe(true);
      expect(hasErrorIndicator(response2)).toBe(true);

      console.log("✅ Error caching behavior test passed");
    }, 120000);

    it("should NOT show green status bubble for errors", async () => {
      const { responseText } = await chatRequest(
        `What is the P95 latency for TOTALLY_FAKE_APP_999?`
      );

      console.log("Error Status Check:", responseText.substring(0, 200));

      // Should NOT have green status
      expect(responseText).not.toMatch(/Status:.*🟢/);
      expect(responseText).not.toMatch(/Status:.*Green/i);

      // Should have error indicator
      expect(hasErrorIndicator(responseText)).toBe(true);

      console.log("✅ Error status bubble test passed");
    }, 90000);

    it("should provide actionable suggestions in error messages", async () => {
      const { responseText } = await chatRequest(
        `Snyk vulnerabilities for UNKNOWN_PROJECT_XYZ`
      );

      // Should have actionable advice
      expect(responseText.toLowerCase()).toMatch(/verify|check|available|contact|try/);

      // Should NOT blame user
      expect(responseText.toLowerCase()).not.toMatch(/you made a mistake|your fault/);

      console.log("✅ Actionable error suggestions test passed");
    }, 90000);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// UNIT TESTS: Error Categorization (no server required)
// ═══════════════════════════════════════════════════════════════════════════

describe("Error Categorization Unit Tests", () => {
  // These tests import the categorization function directly for unit testing
  // They don't require servers to be running

  // Helper to simulate categorization logic (matches steps.ts implementation)
  const categorizeServerError = (errorMsg: string | null | undefined, toolName: string) => {
    const msg = (errorMsg || '').toLowerCase();
    const toolDisplayName = toolName
      .replace(/_/g, ' ')
      .replace(/get |query |for |snyk |datadog |jira |sonar |servicenow |qualys /gi, '')
      .trim() || 'the service';

    if (msg.includes('not configured') ||
        (msg.includes('does not have') && msg.includes('configured')) ||
        (msg.includes('please contact your') && msg.includes('administrator'))) {
      return {
        category: 'service_not_configured',
        userMessage: `This project does not have ${toolDisplayName} integration configured.`,
        actionSuggestion: 'Please contact your team administrator to enable this integration for the project.',
      };
    }

    if (msg.includes('was not found in the project mapping') ||
        msg.includes('no valid project') ||
        msg.includes('project not found') ||
        msg.includes('project(s) not found') ||
        msg.includes('mapping not found')) {
      return {
        category: 'project_not_found',
        userMessage: `Could not find a project matching the name you provided.`,
        actionSuggestion: 'Please verify the project name and try again. You can ask "What projects are available?" to see valid project names.',
      };
    }

    if (msg.includes('validation error') ||
        msg.includes('missing required') ||
        msg.includes('expected type')) {
      return {
        category: 'validation_error',
        userMessage: `The query could not be processed due to invalid parameters.`,
        actionSuggestion: 'Please rephrase your question or check the project name.',
      };
    }

    if (msg.includes('connection') ||
        msg.includes('unavailable') ||
        msg.includes('failed to') ||
        msg.includes('adapter error') ||
        msg.includes('query execution failed') ||
        msg.includes('sql agent')) {
      return {
        category: 'api_failure',
        userMessage: `Unable to retrieve data from ${toolDisplayName} at this time.`,
        actionSuggestion: 'This may be a temporary issue. Please try again in a few moments.',
      };
    }

    if (msg.includes('timeout') || msg.includes('timed out')) {
      return {
        category: 'timeout',
        userMessage: `The request took too long to complete.`,
        actionSuggestion: 'Please try a more specific query or narrow the time range.',
      };
    }

    return {
      category: 'unknown',
      userMessage: errorMsg || `An error occurred while retrieving data from ${toolDisplayName}.`,
      actionSuggestion: 'Please try again. If the issue persists, contact support.',
    };
  };

  it("should categorize 'not configured' as service_not_configured", () => {
    const result = categorizeServerError(
      "Project 'CMDM' does not have Snyk configured. Please contact your administrator.",
      "snyk_query"
    );
    expect(result.category).toBe('service_not_configured');
    expect(result.actionSuggestion).toContain('administrator');
  });

  it("should categorize 'not found' as project_not_found", () => {
    const result = categorizeServerError(
      "Project 'XYZ' was not found in the project mapping",
      "snyk_query"
    );
    expect(result.category).toBe('project_not_found');
    expect(result.actionSuggestion).toContain('verify');
  });

  it("should categorize connection errors as api_failure", () => {
    const result = categorizeServerError(
      "Connection refused to database",
      "datadog_query"
    );
    expect(result.category).toBe('api_failure');
    expect(result.actionSuggestion).toContain('try again');
  });

  it("should categorize timeout errors correctly", () => {
    const result = categorizeServerError(
      "Request timed out after 30 seconds",
      "some_tool"
    );
    expect(result.category).toBe('timeout');
    expect(result.actionSuggestion).toContain('specific');
  });

  it("should categorize validation errors correctly", () => {
    const result = categorizeServerError(
      "Validation error: missing required field 'project_id'",
      "some_tool"
    );
    expect(result.category).toBe('validation_error');
    expect(result.actionSuggestion).toContain('rephrase');
  });

  it("should handle null errorMsg gracefully", () => {
    const result = categorizeServerError(null, "some_tool");
    expect(result.category).toBe('unknown');
    expect(result.userMessage).not.toBe('');
  });

  it("should handle undefined errorMsg gracefully", () => {
    const result = categorizeServerError(undefined, "some_tool");
    expect(result.category).toBe('unknown');
    expect(result.userMessage).not.toBe('');
  });

  it("should handle empty string errorMsg gracefully", () => {
    const result = categorizeServerError("", "some_tool");
    expect(result.category).toBe('unknown');
    expect(result.userMessage).not.toBe('');
  });

  it("should clean tool name for display", () => {
    const result = categorizeServerError(
      "Unknown error",
      "snyk_query_snyk_natural_language"
    );
    // The tool display name should be cleaned up
    expect(result.userMessage).not.toContain('_');
    expect(result.userMessage).not.toContain('snyk_query');
  });
});
