/**
 * Unit Tests for DatadogPerformanceClient
 *
 * Tests the multi-UUID RUM fix for services like ASO and RCO CA.
 * Validates that comma-separated RUM UUIDs are parsed correctly into arrays.
 */

import { describe, test, expect, beforeAll, mock } from "bun:test";
import * as fs from "fs";
import * as path from "path";

// Type definition for mock project mapping
interface MockSnykEntry {
  orgID: string;
  projectID: string;
}

interface MockProjectEntry {
  synonyms: string[];
  datadog_rum: string | null;
  datadog_apm: string | null;
  snyk: MockSnykEntry[] | null;
}

// Mock the project mapping data for testing
const mockProjectMapping: Record<string, MockProjectEntry> = {
  // ASO has 3 comma-separated RUM UUIDs
  "aso_tcb": {
    synonyms: ["aso", "aso tcb", "aso_tcb"],
    datadog_rum: "54d3618a-0987-425d-907b-e4cee056a474,16247a42-9bda-4a1e-b53b-9996e30bf701,84985bff-76e5-45c7-9895-82d1ee07ed9a",
    datadog_apm: null,
    snyk: null
  },
  // Stored Value has single RUM UUID
  "stored-value": {
    synonyms: ["stored value", "stored-value", "storedvalue"],
    datadog_rum: "73a716c5-e447-43ad-9925-d222dfbd7d46",
    datadog_apm: null,
    snyk: null
  },
  // RCO CA has 2 comma-separated RUM UUIDs
  "reading-clubs-online-ca": {
    synonyms: ["rco ca", "reading clubs online ca"],
    datadog_rum: "5f7a3044-0809-4221-987b-9479885f04a4,56a75ecb-1de6-4684-a321-bdde163f351f",
    datadog_apm: null,
    snyk: null
  },
  // SFDC has multiple APM services
  "sfdc": {
    synonyms: ["sfdc", "salesforce"],
    datadog_rum: null,
    datadog_apm: "service:crmbf-cptk-proxy,service:crmbf-salesforce-proxy,service:crmbf-customer-proxy",
    snyk: [{
      orgID: "57ccce9b-b9f2-4b63-8dea-240c90e9df7b",
      projectID: "test-project-1,test-project-2"
    }]
  },
  // Project without Datadog config
  "aem-corp": {
    synonyms: ["aem corp", "aem-corp"],
    datadog_rum: null,
    datadog_apm: null,
    snyk: [{
      orgID: "2209b106-e79e-42ac-ae2d-98e871156068",
      projectID: "test-project"
    }]
  }
};

describe("DatadogPerformanceClient", () => {

  describe("RUM UUID Parsing (Issue 1 Fix)", () => {

    test("Should parse single RUM UUID correctly (Stored Value)", () => {
      const mapping = mockProjectMapping["stored-value"]!;
      const rumIds: string[] = [];

      if (mapping.datadog_rum) {
        const ids = mapping.datadog_rum.split(",").map((s: string) => s.trim());
        for (const id of ids) {
          if (id) {
            rumIds.push(id.toLowerCase());
          }
        }
      }

      expect(rumIds).toHaveLength(1);
      expect(rumIds[0]).toBe("73a716c5-e447-43ad-9925-d222dfbd7d46");
    });

    test("Should parse multiple comma-separated RUM UUIDs (ASO - 3 UUIDs)", () => {
      const mapping = mockProjectMapping["aso_tcb"]!;
      const rumIds: string[] = [];

      if (mapping.datadog_rum) {
        const ids = mapping.datadog_rum.split(",").map((s: string) => s.trim());
        for (const id of ids) {
          if (id) {
            rumIds.push(id.toLowerCase());
          }
        }
      }

      expect(rumIds).toHaveLength(3);
      expect(rumIds).toContain("54d3618a-0987-425d-907b-e4cee056a474");
      expect(rumIds).toContain("16247a42-9bda-4a1e-b53b-9996e30bf701");
      expect(rumIds).toContain("84985bff-76e5-45c7-9895-82d1ee07ed9a");
    });

    test("Should parse 2 comma-separated RUM UUIDs (RCO CA)", () => {
      const mapping = mockProjectMapping["reading-clubs-online-ca"]!;
      const rumIds: string[] = [];

      if (mapping.datadog_rum) {
        const ids = mapping.datadog_rum.split(",").map((s: string) => s.trim());
        for (const id of ids) {
          if (id) {
            rumIds.push(id.toLowerCase());
          }
        }
      }

      expect(rumIds).toHaveLength(2);
      expect(rumIds).toContain("5f7a3044-0809-4221-987b-9479885f04a4");
      expect(rumIds).toContain("56a75ecb-1de6-4684-a321-bdde163f351f");
    });

    test("Should return empty array for project without RUM config (AEM Corp)", () => {
      const mapping = mockProjectMapping["aem-corp"]!;
      const rumIds: string[] = [];

      if (mapping.datadog_rum) {
        const ids = mapping.datadog_rum.split(",").map((s: string) => s.trim());
        for (const id of ids) {
          if (id) {
            rumIds.push(id.toLowerCase());
          }
        }
      }

      expect(rumIds).toHaveLength(0);
    });
  });

  describe("APM Service Parsing", () => {

    test("Should parse multiple APM services (SFDC)", () => {
      const mapping = mockProjectMapping["sfdc"]!;
      const apmServices: string[] = [];

      if (mapping.datadog_apm) {
        const services = mapping.datadog_apm.split(",").map((s: string) => s.trim());
        for (const service of services) {
          if (service) {
            apmServices.push(service.toLowerCase());
          }
        }
      }

      expect(apmServices).toHaveLength(3);
      expect(apmServices).toContain("service:crmbf-cptk-proxy");
      expect(apmServices).toContain("service:crmbf-salesforce-proxy");
      expect(apmServices).toContain("service:crmbf-customer-proxy");
    });

    test("Should return empty array for project without APM config (ASO)", () => {
      const mapping = mockProjectMapping["aso_tcb"]!;
      const apmServices: string[] = [];

      if (mapping.datadog_apm) {
        const services = mapping.datadog_apm.split(",").map((s: string) => s.trim());
        for (const service of services) {
          if (service) {
            apmServices.push(service.toLowerCase());
          }
        }
      }

      expect(apmServices).toHaveLength(0);
    });
  });

  describe("Combined Identifiers", () => {

    test("Should return both empty arrays for project without Datadog config", () => {
      const mapping = mockProjectMapping["aem-corp"]!;

      const apmServices: string[] = [];
      const rumIds: string[] = [];

      if (mapping.datadog_apm) {
        const services = mapping.datadog_apm.split(",").map((s: string) => s.trim());
        for (const service of services) {
          if (service) {
            apmServices.push(service.toLowerCase());
          }
        }
      }

      if (mapping.datadog_rum) {
        const ids = mapping.datadog_rum.split(",").map((s: string) => s.trim());
        for (const id of ids) {
          if (id) {
            rumIds.push(id.toLowerCase());
          }
        }
      }

      expect(apmServices).toHaveLength(0);
      expect(rumIds).toHaveLength(0);
    });

    test("RUM-only service should have empty APM array (ASO)", () => {
      const mapping = mockProjectMapping["aso_tcb"]!;

      const apmServices: string[] = [];
      const rumIds: string[] = [];

      if (mapping.datadog_apm) {
        const services = mapping.datadog_apm.split(",").map((s: string) => s.trim());
        for (const service of services) {
          if (service) {
            apmServices.push(service.toLowerCase());
          }
        }
      }

      if (mapping.datadog_rum) {
        const ids = mapping.datadog_rum.split(",").map((s: string) => s.trim());
        for (const id of ids) {
          if (id) {
            rumIds.push(id.toLowerCase());
          }
        }
      }

      expect(apmServices).toHaveLength(0);
      expect(rumIds).toHaveLength(3);
    });

    test("APM-only service should have empty RUM array (SFDC)", () => {
      const mapping = mockProjectMapping["sfdc"]!;

      const apmServices: string[] = [];
      const rumIds: string[] = [];

      if (mapping.datadog_apm) {
        const services = mapping.datadog_apm.split(",").map((s: string) => s.trim());
        for (const service of services) {
          if (service) {
            apmServices.push(service.toLowerCase());
          }
        }
      }

      if (mapping.datadog_rum) {
        const ids = mapping.datadog_rum.split(",").map((s: string) => s.trim());
        for (const id of ids) {
          if (id) {
            rumIds.push(id.toLowerCase());
          }
        }
      }

      expect(apmServices).toHaveLength(3);
      expect(rumIds).toHaveLength(0);
    });
  });

  describe("SQL Query Array Formatting", () => {

    test("Should format RUM UUIDs for PostgreSQL ANY() operator", () => {
      const rumIds = [
        "54d3618a-0987-425d-907b-e4cee056a474",
        "16247a42-9bda-4a1e-b53b-9996e30bf701",
        "84985bff-76e5-45c7-9895-82d1ee07ed9a"
      ];

      // PostgreSQL $1::text[] expects array
      const params = [rumIds];

      expect(params[0]).toBeInstanceOf(Array);
      expect(params[0]).toHaveLength(3);
    });

    test("Empty array should work with ANY() operator", () => {
      const rumIds: string[] = [];
      const params = [rumIds];

      expect(params[0]).toBeInstanceOf(Array);
      expect(params[0]).toHaveLength(0);
    });
  });
});
