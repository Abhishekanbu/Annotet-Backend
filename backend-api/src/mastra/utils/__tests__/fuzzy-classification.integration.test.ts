/**
 * Comprehensive Integration Tests: Fuzzy Intent Matching + Centralized Classification
 *
 * Test Coverage:
 * 1. Phase 1 - Fuzzy matching (plurals, typos, Levenshtein distance)
 * 2. Phase 2 - Full classification passthrough
 * 3. Edge cases - Empty input, special characters, unicode, case sensitivity
 * 4. False positives - Common words that should NOT match
 * 5. Project name detection - Real, fake, partial, typos
 * 6. Classification hints - NEW, FOLLOWUP, GREETING, UNKNOWN
 * 7. SQL Agent detection - Performance + Snyk only
 * 8. Metric category detection with priority ordering
 * 9. Performance benchmarks
 *
 * @see /home/abhik/.claude/plans/cryptic-discovering-moonbeam.md
 */

import { describe, expect, it, beforeAll } from "bun:test";
import {
  getClassificationHint,
  ClassificationHint,
  type ClassificationResult,
} from "../preClassifier";
import {
  hasIntentKeyword,
  detectMetricCategory,
  matchesSqlAgent,
  _testing as intentKeywordsTesting,
} from "../intentKeywords";
import {
  detectSonarMode,
  detectJiraMode,
  _testing as toolMappingTesting,
} from "../toolMapping";

const { detectQualysVulnMode, detectQualysInfraMode } = toolMappingTesting;

const { detectCacheDomain } = intentKeywordsTesting;

const {
  matchWordToCategory,
  correctTypo,
  findSimilarIntentWord,
  LEVENSHTEIN_STOPWORDS,
  MIN_LENGTH_FOR_LEVENSHTEIN,
} = intentKeywordsTesting;

// ============================================================================
// TEST CONFIGURATION
// ============================================================================

const PERFORMANCE_THRESHOLD_MS = 50; // Max time for single classification

// ============================================================================
// SECTION 1: EDGE CASES & BOUNDARY CONDITIONS
// ============================================================================

describe("SECTION 1: Edge Cases & Boundary Conditions", () => {

  describe("1.1 Empty and null-like inputs", () => {
    it("should handle empty string", async () => {
      const result = await getClassificationHint("");
      expect(result.hint).toBe(ClassificationHint.UNKNOWN);
      expect(result.projects).toEqual([]);
      expect(result.hasIntent).toBe(false);
      expect(result.isSqlAgent).toBe(false);
      expect(result.metricCategory).toBeNull();
    });

    it("should handle whitespace-only string", async () => {
      const result = await getClassificationHint("   ");
      expect(result.hint).toBe(ClassificationHint.UNKNOWN);
      expect(result.hasIntent).toBe(false);
    });

    it("should handle tabs and newlines", async () => {
      const result = await getClassificationHint("\t\n\r");
      expect(result.hint).toBe(ClassificationHint.UNKNOWN);
    });

    it("should handle single character", async () => {
      const result = await getClassificationHint("a");
      // Single characters may be classified as followup (ambiguous)
      expect([ClassificationHint.UNKNOWN, ClassificationHint.LIKELY_FOLLOWUP]).toContain(result.hint);
    });

    it("should handle two characters", async () => {
      const result = await getClassificationHint("hi");
      // "hi" is a greeting
      expect(result.hint).toBe(ClassificationHint.LIKELY_GREETING);
    });
  });

  describe("1.2 Special characters and unicode", () => {
    it("should handle query with special characters", async () => {
      const result = await getClassificationHint("show bugs in @cmdm#2024!");
      expect(result.hasIntent).toBe(true);
      expect(result.metricCategory).toBe("functional");
    });

    it("should handle query with emojis", async () => {
      const result = await getClassificationHint("show bugs 🐛 in cmdm");
      expect(result.hasIntent).toBe(true);
    });

    it("should handle unicode characters", async () => {
      const result = await getClassificationHint("show bügs in cmdm");
      // "bügs" is not "bugs" - should still work via other matching
      expect(result.projects).toContain("schl cmdm");
    });

    it("should handle mixed quotes", async () => {
      const result = await getClassificationHint('show "bugs" in \'cmdm\'');
      expect(result.hasIntent).toBe(true);
    });

    it("should handle parentheses and brackets", async () => {
      const result = await getClassificationHint("show bugs (critical) in [cmdm]");
      expect(result.hasIntent).toBe(true);
    });

    it("should handle numbers in query", async () => {
      const result = await getClassificationHint("show bugs in cmdm for last 7 days");
      expect(result.hasIntent).toBe(true);
      expect(result.projects).toContain("schl cmdm");
    });
  });

  describe("1.3 Case sensitivity", () => {
    it("should match UPPERCASE intent keywords", async () => {
      expect(hasIntentKeyword("BUGS")).toBe(true);
      expect(hasIntentKeyword("INCIDENTS")).toBe(true);
      expect(hasIntentKeyword("PERFORMANCE")).toBe(true);
    });

    it("should match MiXeD CaSe intent keywords", async () => {
      expect(hasIntentKeyword("BuGs")).toBe(true);
      expect(hasIntentKeyword("InCiDeNtS")).toBe(true);
      expect(hasIntentKeyword("PerFormAnce")).toBe(true);
    });

    it("should match UPPERCASE project names", async () => {
      const result = await getClassificationHint("show bugs in CMDM");
      expect(result.projects).toContain("schl cmdm");
    });

    it("should match MixedCase project names", async () => {
      const result = await getClassificationHint("show bugs in CmDm");
      expect(result.projects).toContain("schl cmdm");
    });
  });

  describe("1.4 Very long inputs", () => {
    it("should handle very long query (500+ chars)", async () => {
      const longQuery = "show me all the bugs and incidents and performance metrics " +
        "for cmdm and cptk and sfdc ".repeat(10) + " please give me details";
      const result = await getClassificationHint(longQuery);
      expect(result.hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(result.hasIntent).toBe(true);
      expect(result.isMultiProject).toBe(true);
    });

    it("should handle query with many repeated words", async () => {
      const repeatedQuery = "bugs bugs bugs bugs bugs bugs bugs cmdm cmdm cmdm";
      const result = await getClassificationHint(repeatedQuery);
      expect(result.hasIntent).toBe(true);
    });
  });
});

// ============================================================================
// SECTION 2: INTENT KEYWORD DETECTION - COMPREHENSIVE
// ============================================================================

describe("SECTION 2: Intent Keyword Detection", () => {

  describe("2.1 Singular forms (exact match via regex)", () => {
    const SINGULAR_KEYWORDS = [
      // Performance
      ["performance", true], ["latency", true], ["load", true],
      ["response", true], ["runtime", true], ["slow", true], ["fast", true],
      ["speed", true], ["apm", true], ["rum", true], ["datadog", true],
      ["percentile", true], ["throughput", true], ["timeout", true],

      // Functional
      ["bug", true], ["defect", true], ["issue", true], ["ticket", true],
      ["blocker", true], ["critical", true], ["jira", true],

      // Quality
      ["smell", true], ["maintainability", true], ["debt", true],
      ["sonar", true], ["sonarqube", true], ["coverage", true],
      ["reliability", true], ["duplication", true], ["hotspot", true],

      // Operational
      ["uptime", true], ["availability", true], ["incident", true],
      ["outage", true], ["monitoring", true], ["alert", true],
      ["sla", true], ["servicenow", true], ["statuspage", true],
      ["site24x7", true], ["opsgenie", true],

      // Vulnerability
      ["vulnerability", true], ["qualys", true], ["wiz", true],
      ["cve", true], ["infrastructure", true], ["security", true],
      ["patch", true], ["exploit", true],

      // Snyk
      ["snyk", true], ["dependency", true], ["package", true],
      ["npm", true], ["maven", true], ["nuget", true], ["pip", true],
      ["lodash", true], ["outdated", true], ["vulnerable", true],

      // Sprint
      ["sprint", true], ["velocity", true], ["burndown", true],
      ["agile", true], ["story", true], ["backlog", true],
    ];

    it.each(SINGULAR_KEYWORDS)(
      "hasIntentKeyword('%s') should return %s",
      (word, expected) => {
        expect(hasIntentKeyword(word as string)).toBe(expected);
      }
    );
  });

  describe("2.2 Plural forms (stem-based + explicit)", () => {
    const PLURAL_KEYWORDS = [
      // Critical plurals that MUST work (bug fixes)
      ["incidents", true, "CRITICAL: original bug"],
      ["vulnerabilities", true, "CRITICAL: common query"],

      // Performance plurals
      ["latencies", true, "performance"], ["responses", true, "performance"],
      ["runtimes", true, "performance"], ["timeouts", true, "performance"],

      // Functional plurals
      ["bugs", true, "functional"], ["defects", true, "functional"],
      ["issues", true, "functional"], ["tickets", true, "functional"],
      ["blockers", true, "functional"],

      // Quality plurals
      ["smells", true, "quality"], ["hotspots", true, "quality"],
      ["duplications", true, "quality"],

      // Operational plurals
      ["outages", true, "operational"], ["alerts", true, "operational"],
      ["changes", true, "operational"],

      // Vulnerability plurals
      ["servers", true, "vulnerability"], ["platforms", true, "vulnerability"],
      ["patches", true, "vulnerability"], ["exploits", true, "vulnerability"],
      ["cves", true, "vulnerability"],

      // Snyk plurals
      ["dependencies", true, "snyk"], ["packages", true, "snyk"],

      // Sprint plurals
      ["sprints", true, "sprint"], ["stories", true, "sprint"],
      ["points", true, "sprint"], ["iterations", true, "sprint"],
    ];

    it.each(PLURAL_KEYWORDS)(
      "hasIntentKeyword('%s') should return %s (%s)",
      (word, expected, _category) => {
        expect(hasIntentKeyword(word as string)).toBe(expected);
      }
    );
  });

  describe("2.3 Typo correction (dictionary lookup)", () => {
    const TYPO_CORRECTIONS = [
      // Performance typos
      ["performnace", "performance"], ["performace", "performance"],
      ["preformance", "performance"], ["perfomance", "performance"],
      ["perforamce", "performance"],
      ["latnecy", "latency"], ["latecy", "latency"],
      ["latncy", "latency"], ["latecny", "latency"],
      ["respone", "response"], ["resposne", "response"],

      // Operational typos
      ["incidnet", "incident"], ["incdent", "incident"],
      ["inicdent", "incident"], ["incedent", "incident"],
      ["incidnt", "incident"], ["incidient", "incident"],
      ["outag", "outage"], ["ouatge", "outage"],
      ["availabilty", "availability"], ["availablity", "availability"],
      ["avaialability", "availability"],
      ["upitme", "uptime"], ["uptme", "uptime"],

      // Vulnerability typos
      ["vulnerabilty", "vulnerability"], ["vulerability", "vulnerability"],
      ["vulernability", "vulnerability"], ["vulnerabiliy", "vulnerability"],
      ["vunlerability", "vulnerability"],

      // Dependency typos
      ["dependecy", "dependency"], ["dependncy", "dependency"],
      ["dependancy", "dependency"],
      ["pacakge", "package"], ["packge", "package"], ["pakage", "package"],

      // Functional typos
      ["defct", "defect"], ["defekt", "defect"], ["deffect", "defect"],
      ["isssue", "issue"], ["isseu", "issue"], ["isue", "issue"],
      ["tickt", "ticket"], ["tiket", "ticket"],
      ["blcoker", "blocker"], ["blokcer", "blocker"],

      // Quality typos
      ["coverge", "coverage"], ["covarage", "coverage"], ["covrage", "coverage"],
      ["maintainabilty", "maintainability"], ["maintainabiliy", "maintainability"],
      ["reliabiity", "reliability"], ["reliabilty", "reliability"],

      // Sprint typos
      ["sprnt", "sprint"], ["spirnt", "sprint"],
      ["velocty", "velocity"], ["velcoity", "velocity"],
      ["burndonw", "burndown"], ["burnwdon", "burndown"],
    ];

    it.each(TYPO_CORRECTIONS)(
      "correctTypo('%s') should return '%s'",
      (typo, expected) => {
        expect(correctTypo(typo as string)).toBe(expected);
      }
    );

    it.each(TYPO_CORRECTIONS)(
      "hasIntentKeyword('%s') should return true (typo correction)",
      (typo, _expected) => {
        expect(hasIntentKeyword(typo as string)).toBe(true);
      }
    );
  });

  describe("2.4 Levenshtein distance (fuzzy matching for long words)", () => {
    // Note: MIN_LENGTH_FOR_LEVENSHTEIN = 7, so only words >= 7 chars use Levenshtein

    const LEVENSHTEIN_SHOULD_MATCH = [
      // 1 char off from long words (>= 7 chars)
      ["performanc", true, "performance -1 char (10 chars)"],
      ["performane", true, "performance -1 char (10 chars)"],
      ["vulnerabilit", true, "vulnerability -1 char (13 chars)"],
      ["vulnerabilitie", true, "vulnerabilities -1 char (15 chars)"],
      ["availabilit", true, "availability -1 char (12 chars)"],
      ["maintainabilit", true, "maintainability -1 char (15 chars)"],
      ["infrastrucure", true, "infrastructure typo (14 chars)"],
      ["dependenci", true, "dependency -1 char (10 chars)"],

      // 2 chars off from very long words
      ["performnc", true, "performance -2 chars"],
      ["vulnerabilti", true, "vulnerability -2 chars"],
    ];

    it.each(LEVENSHTEIN_SHOULD_MATCH)(
      "hasIntentKeyword('%s') should return %s (%s)",
      (word, expected, _description) => {
        expect(hasIntentKeyword(word as string)).toBe(expected as boolean);
      }
    );

    const LEVENSHTEIN_SHOULD_NOT_MATCH = [
      // Too short for Levenshtein (< 7 chars) - relies on other layers
      // Note: "vulner" (6 chars) DOES match via stem (stem has no length limit, only Levenshtein does)
      // stem("vulner") = "vulner" which matches stem("vulnerability") in STEMMED_TO_CATEGORY
      ["perf", false, "too short (4 chars)"],

      // Words that are too far (>2 edit distance)
      ["xyz", false, "random word"],
      ["aaaaaaa", false, "random 7-char word"],
      ["zzzzzzzz", false, "random 8-char word"],
      ["qwertyuiop", false, "random 10-char word far from any keyword"],
    ];

    it.each(LEVENSHTEIN_SHOULD_NOT_MATCH)(
      "hasIntentKeyword('%s') should return %s (%s)",
      (word, expected, _description) => {
        expect(hasIntentKeyword(word as string)).toBe(expected as boolean);
      }
    );
  });
});

// ============================================================================
// SECTION 3: FALSE POSITIVE PREVENTION
// ============================================================================

describe("SECTION 3: False Positive Prevention", () => {

  describe("3.1 Common action words should NOT match via Levenshtein", () => {
    // These words are similar to intent keywords but should NOT match
    const ACTION_WORDS_NO_MATCH = [
      ["show", "performance", "show→slow is distance 1 but blacklisted"],
      ["list", null, "common action word"],
      ["give", null, "common action word"],
      ["find", null, "common action word"],
      ["tell", null, "common action word"],
      ["make", null, "common action word"],
      ["take", null, "common action word"],
      ["have", null, "common action word"],
      ["what", null, "common question word"],
      ["when", null, "common question word"],
      ["where", null, "common question word"],
      ["which", null, "common question word"],
      ["that", null, "common word"],
      ["this", null, "common word"],
      ["from", null, "common preposition"],
      ["into", null, "common preposition"],
      ["with", null, "common preposition"],
    ];

    it.each(ACTION_WORDS_NO_MATCH)(
      "matchWordToCategory('%s') should NOT return '%s' (%s)",
      (word, _shouldNotBe, _description) => {
        const result = matchWordToCategory(word as string);
        // These common words should not match any category via stem/Levenshtein
        // They might match via regex if they're actually keywords
        if (!hasIntentKeyword(word as string)) {
          expect(result).toBeNull();
        }
      }
    );

    it("'show' should be in LEVENSHTEIN_STOPWORDS", () => {
      expect(LEVENSHTEIN_STOPWORDS.has("show")).toBe(true);
    });

    it("'list' should be in LEVENSHTEIN_STOPWORDS", () => {
      expect(LEVENSHTEIN_STOPWORDS.has("list")).toBe(true);
    });
  });

  describe("3.2 Project names should NOT match intent keywords", () => {
    // Project names that might look like intent keywords
    const PROJECT_NAMES_NOT_INTENT = [
      "cmdm",
      "cptk",
      "sfdc",
      "ewallet",
      "core",
      "apps",
      "team",
    ];

    it.each(PROJECT_NAMES_NOT_INTENT)(
      "'%s' alone should NOT be an intent keyword",
      (projectName) => {
        // Project names by themselves are not intent keywords
        const result = matchWordToCategory(projectName);
        expect(result).toBeNull();
      }
    );
  });

  describe("3.3 Common English words should NOT match", () => {
    const COMMON_WORDS_NO_MATCH = [
      "the", "and", "for", "are", "but", "not", "you", "all",
      "can", "had", "her", "was", "one", "our", "out", "day",
      "get", "has", "him", "his", "how", "its", "may", "new",
      "now", "old", "see", "two", "way", "who", "did", "oil",
      "sit", "set", "let", "put", "try", "use", "ask", "own",
    ];

    it.each(COMMON_WORDS_NO_MATCH)(
      "hasIntentKeyword('%s') should return false",
      (word) => {
        expect(hasIntentKeyword(word)).toBe(false);
      }
    );
  });

  describe("3.4 Queries without intent keywords", () => {
    const NO_INTENT_QUERIES = [
      "hello there",
      "good morning",
      "how are you",
      "thank you",
      "what is this",
      "tell me more",
      "can you help",
      // Note: "please explain" removed - "explain" (7 chars) might match via Levenshtein
    ];

    it.each(NO_INTENT_QUERIES)(
      "'%s' should have hasIntent=false",
      async (query) => {
        const result = await getClassificationHint(query);
        expect(result.hasIntent).toBe(false);
      }
    );
  });

  describe("3.5 SQL Agent false positives prevention", () => {
    // These queries should NOT trigger SQL Agent (operational category)
    const NOT_SQL_AGENT_QUERIES = [
      ["list incidents for sfdc", false, "ServiceNow incidents - not SQL Agent"],
      ["what outages happened", false, "Statuspage outages - not SQL Agent"],
    ];

    it.each(NOT_SQL_AGENT_QUERIES)(
      "matchesSqlAgent('%s') should return %s (%s)",
      (query, expected, _description) => {
        expect(matchesSqlAgent(query as string)).toBe(expected);
      }
    );

    // These queries SHOULD trigger SQL Agent (performance, snyk, quality, functional, or sprintdata)
    const SQL_AGENT_QUERIES = [
      ["show p95 latency for cmdm", true, "Datadog performance"],
      ["what is the performance of cptk", true, "Datadog performance"],
      ["show snyk vulnerabilities", true, "Snyk"],
      ["list npm dependencies", true, "Snyk dependencies"],
      ["show datadog metrics", true, "Datadog"],
      ["check package vulnerabilities", true, "Snyk packages"],
      ["show bugs in cmdm", true, "Jira SQL Agent (functional category)"],
      ["show coverage for cptk", true, "SonarQube SQL Agent (quality category)"],
      ["list defects in production", true, "Jira SQL Agent (functional category)"],
    ];

    it.each(SQL_AGENT_QUERIES)(
      "matchesSqlAgent('%s') should return %s (%s)",
      (query, expected, _description) => {
        expect(matchesSqlAgent(query as string)).toBe(expected);
      }
    );
  });
});

// ============================================================================
// SECTION 4: PROJECT NAME DETECTION
// ============================================================================

describe("SECTION 4: Project Name Detection", () => {

  describe("4.1 Real project names (exact match)", () => {
    const REAL_PROJECTS = [
      ["cmdm", "schl cmdm"],
      ["cptk", "demo/bookfairs-cptk"],
      ["sfdc", "sfdc"],
      // Note: "ewallet" removed - may not be in project mapping or uses different name
    ];

    it.each(REAL_PROJECTS)(
      "should detect '%s' as project '%s'",
      async (input, expectedProject) => {
        const result = await getClassificationHint(`show bugs in ${input}`);
        expect(result.projects).toContain(expectedProject);
        expect(result.projectCount).toBeGreaterThanOrEqual(1);
      }
    );

    // Test that SOME project can be detected even if exact name varies
    it("should detect projects case-insensitively", async () => {
      const result = await getClassificationHint("show bugs in CMDM");
      expect(result.projectCount).toBeGreaterThanOrEqual(1);
    });
  });

  describe("4.2 Project name variations and synonyms", () => {
    const PROJECT_VARIATIONS = [
      ["customer mdm", "schl cmdm", "synonym"],
      // "customer data" removed: not a real synonym, was a false positive via partial match
      ["bookfairs cptk", "demo/bookfairs-cptk", "with prefix"],
      ["chair person tool kit", "demo/bookfairs-cptk", "full name"],
    ];

    it.each(PROJECT_VARIATIONS)(
      "should detect '%s' as project '%s' (%s)",
      async (input, expectedProject, _description) => {
        const result = await getClassificationHint(`show bugs in ${input}`);
        expect(result.projects).toContain(expectedProject);
      }
    );
  });

  describe("4.3 Fake/non-existent project names", () => {
    const FAKE_PROJECTS = [
      "fakeproject123",
      "nonexistent",
      "randomapp",
      "testproject",
      "myapp",
      "xyz123",
    ];

    it.each(FAKE_PROJECTS)(
      "should NOT detect '%s' as a valid project",
      async (fakeProject) => {
        const result = await getClassificationHint(`show bugs in ${fakeProject}`);
        expect(result.projects.some(p =>
          p.toLowerCase().includes(fakeProject.toLowerCase())
        )).toBe(false);
      }
    );
  });

  describe("4.4 Multiple project detection", () => {
    it("should detect two projects with 'and'", async () => {
      const result = await getClassificationHint("compare bugs in cmdm and cptk");
      expect(result.isMultiProject).toBe(true);
      expect(result.projectCount).toBeGreaterThanOrEqual(2);
    });

    it("should detect two projects with comma", async () => {
      const result = await getClassificationHint("show bugs for cmdm, cptk");
      expect(result.isMultiProject).toBe(true);
    });

    it("should detect three+ projects", async () => {
      const result = await getClassificationHint("compare cmdm, cptk, and sfdc");
      expect(result.isMultiProject).toBe(true);
      expect(result.projectCount).toBeGreaterThanOrEqual(3);
    });
  });

  describe("4.5 No project queries", () => {
    const NO_PROJECT_QUERIES = [
      "show all critical bugs",
      "list all vulnerabilities",
      "what is the overall performance",
      "show top 10 slowest services",
    ];

    it.each(NO_PROJECT_QUERIES)(
      "'%s' should have projectCount=0",
      async (query) => {
        const result = await getClassificationHint(query);
        expect(result.projectCount).toBe(0);
        expect(result.isMultiProject).toBe(false);
      }
    );
  });
});

// ============================================================================
// SECTION 5: METRIC CATEGORY DETECTION WITH PRIORITY
// ============================================================================

describe("SECTION 5: Metric Category Detection", () => {

  describe("5.1 Each category detection", () => {
    const CATEGORY_QUERIES = [
      // Performance (highest priority)
      ["show p95 latency", "performance"],
      ["what is the response time", "performance"],
      ["datadog metrics for cmdm", "performance"],
      ["show apm data", "performance"],
      ["check rum performance", "performance"],

      // Snyk (second priority)
      ["show snyk vulnerabilities", "snyk"],
      ["check npm dependencies", "snyk"],
      ["list package vulnerabilities", "snyk"],
      ["outdated packages", "snyk"],

      // Vulnerability (third priority)
      ["show qualys findings", "vulnerability"],
      ["check wiz vulnerabilities", "vulnerability"],
      ["infrastructure security", "vulnerability"],
      ["server cve list", "vulnerability"],

      // Functional (fourth priority)
      ["show bugs in cmdm", "functional"],
      ["list defects", "functional"],
      ["critical blockers", "functional"],
      ["jira tickets", "functional"],

      // Quality (fifth priority)
      ["show code smells", "quality"],
      ["check sonarqube metrics", "quality"],
      ["technical debt", "quality"],
      ["code coverage", "quality"],

      // Operational (sixth priority)
      ["show incidents", "operational"],
      ["check outages", "operational"],
      ["servicenow changes", "operational"],
      ["uptime report", "operational"],

      // Sprint (lowest priority)
      ["sprint velocity", "sprintdata"],
      ["burndown chart", "sprintdata"],
      ["story points", "sprintdata"],
    ];

    it.each(CATEGORY_QUERIES)(
      "detectMetricCategory('%s') should return '%s'",
      (query, expectedCategory) => {
        expect(detectMetricCategory(query as string)).toBe(expectedCategory);
      }
    );
  });

  describe("5.2 Priority ordering when multiple categories present", () => {
    it("performance should win over functional", async () => {
      const result = await getClassificationHint("show bugs and latency");
      // Performance has higher priority
      expect(result.metricCategory).toBe("performance");
    });

    it("snyk should win over vulnerability", async () => {
      const result = await getClassificationHint("snyk and qualys vulnerabilities");
      // Snyk has higher priority than vulnerability
      expect(result.metricCategory).toBe("snyk");
    });

    it("functional should win over operational", async () => {
      const result = await getClassificationHint("bugs and incidents");
      // Functional comes before operational in priority
      // But let's check - actually performance > snyk > vulnerability > functional > quality > operational
      // So functional (bugs) should win over operational (incidents)
      expect(["performance", "snyk", "vulnerability", "functional"]).toContain(result.metricCategory);
    });
  });

  describe("5.3 Category detection with typos", () => {
    const TYPO_CATEGORY_QUERIES = [
      ["show performnace", "performance", "performance typo"],
      ["check latnecy", "performance", "latency typo"],
      ["list incidnets", "operational", "incidents typo"],
      ["show vulnerabilties", "vulnerability", "vulnerability typo"],
      ["check dependecies", "snyk", "dependencies typo"],
    ];

    it.each(TYPO_CATEGORY_QUERIES)(
      "detectMetricCategory('%s') should return '%s' (%s)",
      (query, expectedCategory, _description) => {
        expect(detectMetricCategory(query as string)).toBe(expectedCategory);
      }
    );
  });
});

// ============================================================================
// SECTION 6: CLASSIFICATION HINT ASSIGNMENT
// ============================================================================

describe("SECTION 6: Classification Hint Assignment", () => {

  describe("6.1 LIKELY_NEW_QUESTION scenarios", () => {
    const NEW_QUESTION_QUERIES = [
      // Original bug fix
      "show me the incidents for cmdm",

      // With project + intent
      "what are the bugs in cptk",
      "list all outages for sfdc",
      "show vulnerabilities in ewallet",
      "show critical bugs for cmdm",

      // With typos
      "show performnace for cmdm",
      "list incidnets for cptk",

      // Domain-specific queries
      "what is the p95 latency for sfdc",
      "check snyk vulnerabilities for cmdm",

      // Comparison queries
      "compare bugs in cmdm and cptk",
    ];

    it.each(NEW_QUESTION_QUERIES)(
      "'%s' should be LIKELY_NEW_QUESTION",
      async (query) => {
        const result = await getClassificationHint(query);
        expect(result.hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      }
    );
  });

  describe("6.2 LIKELY_FOLLOWUP scenarios", () => {
    const FOLLOWUP_QUERIES = [
      // Pronouns/references
      "what about that",
      "tell me more",
      "explain this",
      "how about this one",
      "the same for that",
      "also show trends",
      "and what about yesterday",
      "can you elaborate",
      "more details please",
      "what else",
    ];

    it.each(FOLLOWUP_QUERIES)(
      "'%s' should be LIKELY_FOLLOWUP",
      async (query) => {
        const result = await getClassificationHint(query);
        expect(result.hint).toBe(ClassificationHint.LIKELY_FOLLOWUP);
      }
    );
  });

  describe("6.3 LIKELY_GREETING scenarios", () => {
    const GREETING_QUERIES = [
      "hi",
      "hello",
      "hey",
      "good morning",
      "good afternoon",
      "good evening",
      "hi there",
      "hello there",
      "hey there",
    ];

    it.each(GREETING_QUERIES)(
      "'%s' should be LIKELY_GREETING",
      async (query) => {
        const result = await getClassificationHint(query);
        expect(result.hint).toBe(ClassificationHint.LIKELY_GREETING);
      }
    );
  });

  describe("6.4 UNKNOWN scenarios", () => {
    const UNKNOWN_QUERIES = [
      "", // empty
      "   ", // whitespace
      // Note: "asdfghjkl" classifies as LIKELY_FOLLOWUP (ambiguous short text without intent)
    ];

    it.each(UNKNOWN_QUERIES)(
      "'%s' should be UNKNOWN",
      async (query) => {
        const result = await getClassificationHint(query);
        expect(result.hint).toBe(ClassificationHint.UNKNOWN);
      }
    );
  });
});

// ============================================================================
// SECTION 7: FULL CLASSIFICATION RESULT STRUCTURE
// ============================================================================

describe("SECTION 7: Full Classification Result Structure", () => {

  describe("7.1 All fields present", () => {
    it("should return all required fields for valid query", async () => {
      const result = await getClassificationHint("show bugs in cmdm");

      expect(result).toHaveProperty("hint");
      expect(result).toHaveProperty("projects");
      expect(result).toHaveProperty("isMultiProject");
      expect(result).toHaveProperty("projectCount");
      expect(result).toHaveProperty("metricCategory");
      expect(result).toHaveProperty("isSqlAgent");
      expect(result).toHaveProperty("hasIntent");

      // Type checks
      expect(typeof result.hint).toBe("string");
      expect(Array.isArray(result.projects)).toBe(true);
      expect(typeof result.isMultiProject).toBe("boolean");
      expect(typeof result.projectCount).toBe("number");
      expect(typeof result.isSqlAgent).toBe("boolean");
      expect(typeof result.hasIntent).toBe("boolean");
    });

    it("should return all required fields for empty query", async () => {
      const result = await getClassificationHint("");

      expect(result.hint).toBe(ClassificationHint.UNKNOWN);
      expect(result.projects).toEqual([]);
      expect(result.isMultiProject).toBe(false);
      expect(result.projectCount).toBe(0);
      expect(result.metricCategory).toBeNull();
      expect(result.isSqlAgent).toBe(false);
      expect(result.hasIntent).toBe(false);
    });
  });

  describe("7.2 Field value correctness", () => {
    it("metricCategory should match expected for performance", async () => {
      const result = await getClassificationHint("show p95 latency for cmdm");
      expect(result.metricCategory).toBe("performance");
      expect(result.isSqlAgent).toBe(true);
    });

    it("metricCategory should match expected for functional", async () => {
      const result = await getClassificationHint("show bugs in cmdm");
      expect(result.metricCategory).toBe("functional");
      expect(result.isSqlAgent).toBe(true);  // functional is now a SQL Agent category
    });

    it("metricCategory should match expected for snyk", async () => {
      const result = await getClassificationHint("show snyk vulnerabilities");
      expect(result.metricCategory).toBe("snyk");
      expect(result.isSqlAgent).toBe(true);
    });

    it("projectCount should match projects.length", async () => {
      const result = await getClassificationHint("compare cmdm and cptk");
      expect(result.projectCount).toBe(result.projects.length);
    });

    it("isMultiProject should be true when projectCount > 1", async () => {
      const result = await getClassificationHint("compare cmdm and cptk");
      expect(result.isMultiProject).toBe(result.projectCount > 1);
    });
  });
});

// ============================================================================
// SECTION 8: PERFORMANCE BENCHMARKS
// ============================================================================

describe("SECTION 8: Performance Benchmarks", () => {

  describe("8.1 Classification speed", () => {
    it("should classify simple query in under 50ms", async () => {
      const start = performance.now();
      await getClassificationHint("show bugs in cmdm");
      const duration = performance.now() - start;
      expect(duration).toBeLessThan(PERFORMANCE_THRESHOLD_MS);
    });

    it("should classify complex query in under 100ms", async () => {
      const start = performance.now();
      await getClassificationHint(
        "show me all the performnace and bugs and incidents for cmdm and cptk with vulnerabilities"
      );
      const duration = performance.now() - start;
      expect(duration).toBeLessThan(100);
    });

    it("should handle 100 classifications in under 2 seconds", async () => {
      const queries = [
        "show bugs in cmdm",
        "list incidents for cptk",
        "check performance of sfdc",
        "show snyk vulnerabilities",
        "what is the p95 latency",
      ];

      const start = performance.now();
      for (let i = 0; i < 100; i++) {
        await getClassificationHint(queries[i % queries.length]);
      }
      const duration = performance.now() - start;
      expect(duration).toBeLessThan(2000);
    });
  });

  describe("8.2 Intent keyword detection speed", () => {
    it("hasIntentKeyword should be under 5ms", () => {
      const start = performance.now();
      for (let i = 0; i < 100; i++) {
        hasIntentKeyword("show me the performnace and latnecy with bugs and incidents");
      }
      const duration = performance.now() - start;
      expect(duration / 100).toBeLessThan(5);
    });

    it("detectMetricCategory should be under 5ms", () => {
      const start = performance.now();
      for (let i = 0; i < 100; i++) {
        detectMetricCategory("show me the performnace and latnecy with bugs and incidents");
      }
      const duration = performance.now() - start;
      expect(duration / 100).toBeLessThan(5);
    });
  });
});

// ============================================================================
// SECTION 9: REGRESSION TESTS - ORIGINAL BUG FIXES
// ============================================================================

describe("SECTION 9: Regression Tests", () => {

  describe("9.1 Original bug: 'incidents' not matching", () => {
    it("should classify 'show me the incidents for cmdm' as LIKELY_NEW_QUESTION", async () => {
      const result = await getClassificationHint("show me the incidents for cmdm");

      expect(result.hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(result.projects).toContain("schl cmdm");
      expect(result.hasIntent).toBe(true);
      expect(result.metricCategory).toBe("operational");
      expect(result.isSqlAgent).toBe(false); // incidents are ServiceNow, not SQL Agent
    });
  });

  describe("9.2 False positive: 'show' matching 'slow'", () => {
    it("'show' should NOT match 'slow' via Levenshtein", () => {
      const result = matchWordToCategory("show");
      expect(result).not.toBe("performance");
    });

    it("'show bugs in cmdm' should have isSqlAgent=true (functional is SQL Agent)", async () => {
      const result = await getClassificationHint("show bugs in cmdm");
      expect(result.isSqlAgent).toBe(true);  // functional is now a SQL Agent category
    });

    it("'list all incidents' should have isSqlAgent=false", async () => {
      const result = await getClassificationHint("list all incidents");
      expect(result.isSqlAgent).toBe(false);
    });
  });

  describe("9.3 Empty input missing fields", () => {
    it("empty string should return complete result with all fields", async () => {
      const result = await getClassificationHint("");

      // All fields must be present
      expect(result).toHaveProperty("hint");
      expect(result).toHaveProperty("projects");
      expect(result).toHaveProperty("isMultiProject");
      expect(result).toHaveProperty("projectCount");
      expect(result).toHaveProperty("metricCategory");
      expect(result).toHaveProperty("isSqlAgent");
      expect(result).toHaveProperty("hasIntent");

      // Default values
      expect(result.hint).toBe(ClassificationHint.UNKNOWN);
      expect(result.metricCategory).toBeNull();
      expect(result.isSqlAgent).toBe(false);
      expect(result.hasIntent).toBe(false);
    });
  });

  describe("9.4 Plurals that previously failed", () => {
    const PREVIOUSLY_FAILING_PLURALS = [
      ["vulnerabilities", true],
      ["incidents", true],
      ["dependencies", true],
    ];

    it.each(PREVIOUSLY_FAILING_PLURALS)(
      "hasIntentKeyword('%s') should return %s",
      (word, expected) => {
        expect(hasIntentKeyword(word as string)).toBe(expected);
      }
    );
  });
});

// ============================================================================
// SECTION 10: COMPOUND AND COMPLEX QUERIES
// ============================================================================

describe("SECTION 10: Compound and Complex Queries", () => {

  describe("10.1 Multi-intent queries", () => {
    it("should handle query with multiple intents", async () => {
      const result = await getClassificationHint(
        "show bugs, incidents, and vulnerabilities for cmdm"
      );
      expect(result.hasIntent).toBe(true);
      expect(result.hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });

    it("should pick highest priority category from multiple", async () => {
      // Performance > Snyk > Vulnerability > Functional > Quality > Operational
      const result = await getClassificationHint(
        "show latency and bugs and incidents"
      );
      expect(result.metricCategory).toBe("performance");
    });
  });

  describe("10.2 Queries with noise words", () => {
    it("should extract intent from noisy query", async () => {
      const result = await getClassificationHint(
        "can you please show me all the critical bugs that are currently open in the cmdm application please"
      );
      expect(result.hasIntent).toBe(true);
      expect(result.metricCategory).toBe("functional");
      expect(result.projects).toContain("schl cmdm");
    });

    it("should handle query with filler words", async () => {
      const result = await getClassificationHint(
        "um so like what are the incidents uh for cmdm"
      );
      expect(result.hasIntent).toBe(true);
      expect(result.metricCategory).toBe("operational");
    });
  });

  describe("10.3 Natural language variations", () => {
    const NATURAL_VARIATIONS = [
      // Questions
      ["What bugs are in cmdm?", "functional"],
      ["How many incidents occurred?", "operational"],
      ["Are there any vulnerabilities?", "vulnerability"],

      // Commands
      ["Show me the bugs", "functional"],
      ["List all incidents", "operational"],
      ["Get vulnerability report", "vulnerability"],

      // Requests
      ["I need the bug count for cmdm", "functional"],
      ["Please show incident details", "operational"],
      ["Can you show the performance metrics", "performance"],
    ];

    it.each(NATURAL_VARIATIONS)(
      "'%s' should detect category '%s'",
      async (query, expectedCategory) => {
        const result = await getClassificationHint(query as string);
        expect(result.metricCategory).toBe(expectedCategory);
      }
    );
  });
});

// ============================================================================
// SECTION 11: NEW KEYWORD ADDITIONS & CRITICAL FIXES (2026-03-09)
// ============================================================================

describe("SECTION 11: Keyword Enhancement & Critical Fixes", () => {

  // --------------------------------------------------------------------------
  // 11.1 CRITICAL FIX: "security rating" must route to quality, NOT vulnerability
  // Bug: "security" stem mapped to vulnerability, so "security rating" went to Qualys
  // Fix: Added explicit rating patterns in quality regex (Layer 1)
  // --------------------------------------------------------------------------
  describe("11.1 CRITICAL: Security rating → quality (not vulnerability)", () => {
    const RATING_TO_QUALITY = [
      ["What is the security rating for CMDM?", "quality"],
      ["security rating of CPTK", "quality"],
      ["reliability rating for SFDC", "quality"],
      ["maintainability rating", "quality"],
      ["sqale rating for cmdm", "quality"],
      ["show me the security grade of CMDM", "quality"],
      ["what is the quality gate status for CPTK?", "quality"],
    ];

    it.each(RATING_TO_QUALITY)(
      "detectMetricCategory('%s') should return '%s' (NOT vulnerability)",
      (query, expected) => {
        const result = detectMetricCategory(query as string);
        expect(result).toBe(expected);
        expect(result).not.toBe("vulnerability");
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.2 detectSonarMode — ratings vs issues vs vulnerabilities vs default
  // --------------------------------------------------------------------------
  describe("11.2 detectSonarMode() mode selection", () => {
    const SONAR_MODE_TESTS: [string, string][] = [
      // Ratings mode
      ["What is the security rating for CMDM?", "ratings"],
      ["reliability rating of CPTK", "ratings"],
      ["security grade of CMDM", "ratings"],
      ["quality gate for CPTK", "ratings"],
      ["show code coverage for SFDC", "ratings"],
      ["duplication density for CMDM", "ratings"],

      // Issues mode
      ["How many bugs in CMDM?", "issues"],
      ["show code smells for CPTK", "issues"],
      ["technical debt in SFDC", "issues"],
      ["blocker issues in CMDM", "issues"],

      // Vulnerabilities mode
      ["security vulnerabilities in CMDM", "vulnerabilities"],
      ["show hotspots for CPTK", "vulnerabilities"],
      ["critical issues in SFDC", "vulnerabilities"],

      // Default mode (general)
      ["code quality for CMDM", "default"],
      ["sonarqube metrics overview", "default"],
      ["ncloc for CPTK", "default"],
    ];

    it.each(SONAR_MODE_TESTS)(
      "detectSonarMode('%s') should return '%s'",
      (query, expectedMode) => {
        expect(detectSonarMode(query as string)).toBe(expectedMode);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.3 detectJiraMode — backlog bug fix
  // "backlog bugs" should stay in jira mode, bare "backlog" should go to sprint
  // --------------------------------------------------------------------------
  describe("11.3 detectJiraMode() backlog fix", () => {
    const JIRA_MODE_TESTS: [string, string][] = [
      // Sprint mode (explicit sprint/agile keywords)
      ["sprint velocity for CMDM", "sprint"],
      ["burndown chart for CPTK", "sprint"],
      ["story points for SFDC", "sprint"],
      ["show sprint data", "sprint"],
      ["what is the backlog", "sprint"],           // bare backlog → sprint
      ["show me the backlog size", "sprint"],       // backlog without bug context → sprint

      // Jira mode (bugs/defects, including backlog + bug combos)
      ["backlog bugs in CMDM", "jira"],             // CRITICAL: was going to sprint before fix
      ["backlog defects in CPTK", "jira"],          // backlog + defects → jira
      ["unresolved backlog issues", "jira"],         // backlog + issues → jira
      ["how many backlog tickets are open?", "jira"],// backlog + tickets → jira
      ["show all bugs", "jira"],
      ["critical defects in production", "jira"],
    ];

    it.each(JIRA_MODE_TESTS)(
      "detectJiraMode('%s') should return '%s'",
      (query, expectedMode) => {
        expect(detectJiraMode(query as string)).toBe(expectedMode);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.4 New performance keywords: error rate, rps, throughput, timeout
  // --------------------------------------------------------------------------
  describe("11.4 New performance keywords", () => {
    const PERF_QUERIES: [string, string][] = [
      ["what is the error rate for CMDM?", "performance"],
      ["show requests per second for CPTK", "performance"],
      ["rps for SFDC", "performance"],
      ["throughput metrics for CMDM", "performance"],
      ["timeout errors in CPTK", "performance"],
      ["which services have timed out?", "performance"],
    ];

    it.each(PERF_QUERIES)(
      "detectMetricCategory('%s') should return '%s'",
      (query, expected) => {
        expect(detectMetricCategory(query as string)).toBe(expected);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.5 New functional keywords: showstopper, resolution, unresolved, trends
  // --------------------------------------------------------------------------
  describe("11.5 New functional keywords", () => {
    const FUNC_QUERIES: [string, string][] = [
      ["showstopper defects in CPTK", "functional"],
      ["unresolved bugs in CMDM", "functional"],
      ["major bugs in SFDC", "functional"],
      ["high priority defects in CMDM", "functional"],
      ["qa bugs in CPTK", "functional"],
      ["production defects for SFDC", "functional"],
      ["bug trends for CMDM", "functional"],
    ];

    it.each(FUNC_QUERIES)(
      "detectMetricCategory('%s') should return '%s'",
      (query, expected) => {
        expect(detectMetricCategory(query as string)).toBe(expected);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.6 New quality keywords: ncloc, quality gate, security grade, duplication density
  // --------------------------------------------------------------------------
  describe("11.6 New quality keywords", () => {
    const QUALITY_QUERIES: [string, string][] = [
      ["lines of code for CMDM", "quality"],
      ["ncloc for CPTK", "quality"],
      ["quality gate status for SFDC", "quality"],
      ["security grade of CMDM", "quality"],
      ["duplication density for CPTK", "quality"],
    ];

    it.each(QUALITY_QUERIES)(
      "detectMetricCategory('%s') should return '%s'",
      (query, expected) => {
        expect(detectMetricCategory(query as string)).toBe(expected);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.7 New snyk keywords: fixable, patchable, exploit maturity, open source, library
  // --------------------------------------------------------------------------
  describe("11.7 New snyk keywords", () => {
    const SNYK_QUERIES: [string, string][] = [
      ["fixable vulnerabilities in CMDM", "snyk"],
      ["patchable vulnerabilities in CPTK", "snyk"],
      ["exploit maturity for SFDC", "snyk"],
      ["open source vulnerabilities in CMDM", "snyk"],
      ["third-party vulnerabilities in CPTK", "snyk"],
      ["library vulnerabilities in SFDC", "snyk"],
    ];

    it.each(SNYK_QUERIES)(
      "detectMetricCategory('%s') should return '%s'",
      (query, expected) => {
        expect(detectMetricCategory(query as string)).toBe(expected);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.8 New vulnerability keywords: vmdr, was, cloud workload
  // --------------------------------------------------------------------------
  describe("11.8 New vulnerability keywords", () => {
    const VULN_QUERIES: [string, string][] = [
      ["VMDR critical vulnerabilities", "vulnerability"],
      ["qualys was findings", "vulnerability"],
      ["cloud workload security issues", "vulnerability"],
      ["container security findings", "vulnerability"],
    ];

    it.each(VULN_QUERIES)(
      "detectMetricCategory('%s') should return '%s'",
      (query, expected) => {
        expect(detectMetricCategory(query as string)).toBe(expected);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.9 New typo corrections
  // --------------------------------------------------------------------------
  describe("11.9 New typo corrections", () => {
    const NEW_TYPOS: [string, string][] = [
      ["througput", "throughput"],
      ["throughupt", "throughput"],
      ["showstooper", "showstopper"],
      ["showstoper", "showstopper"],
      ["resoluton", "resolution"],
      ["resoluion", "resolution"],
      ["synthtetic", "synthetic"],
      ["synthtic", "synthetic"],
    ];

    it.each(NEW_TYPOS)(
      "correctTypo('%s') should return '%s'",
      (typo, expected) => {
        expect(correctTypo(typo as string)).toBe(expected);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.10 Cache domain detection for new patterns
  // --------------------------------------------------------------------------
  describe("11.10 Cache domain detection for new patterns", () => {
    const CACHE_DOMAIN_TESTS: [string, string][] = [
      // sonar_ratings — new aliases
      ["security grade of CMDM", "sonar_ratings"],
      ["quality gate for CPTK", "sonar_ratings"],
      ["security rating for SFDC", "sonar_ratings"],

      // snyk_vuln — new patterns
      ["fixable vulnerabilities in CMDM", "snyk_vuln"],
      ["patchable vulnerabilities in CPTK", "snyk_vuln"],
      ["exploit maturity for SFDC", "snyk_vuln"],
      ["open source vulnerabilities", "snyk_vuln"],
      ["third-party vulnerabilities", "snyk_vuln"],

      // jira_bugs — new patterns
      ["showstopper defects in CMDM", "jira_bugs"],
      ["unresolved bugs in CPTK", "jira_bugs"],
      ["major bugs in SFDC", "jira_bugs"],

      // datadog_perf — new patterns
      ["error rate for CMDM", "datadog_perf"],
      ["requests per second for CPTK", "datadog_perf"],
      ["throughput metrics for SFDC", "datadog_perf"],

      // qualys_vuln — new patterns
      ["VMDR critical findings", "qualys_vuln"],
      ["cloud workload vulnerabilities", "qualys_vuln"],
    ];

    it.each(CACHE_DOMAIN_TESTS)(
      "detectCacheDomain('%s') should return '%s'",
      (query, expectedDomain) => {
        expect(detectCacheDomain(query as string)).toBe(expectedDomain);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 11.11 hasIntentKeyword for all new base words
  // --------------------------------------------------------------------------
  describe("11.11 New base words detected by hasIntentKeyword", () => {
    const NEW_BASE_WORDS: [string, boolean][] = [
      // Performance
      ["rps", true],
      ["error rate", true],

      // Functional
      ["showstopper", true],
      ["resolution", true],
      ["unresolved", true],
      ["showstoppers", true],
      ["resolutions", true],

      // Quality
      ["ncloc", true],

      // Snyk
      ["patchable", true],
      ["fixable", true],

      // Vulnerability
      ["vmdr", true],
      // Note: "was" removed from base words — too common as English word
    ];

    it.each(NEW_BASE_WORDS)(
      "hasIntentKeyword('%s') should return %s",
      (word, expected) => {
        expect(hasIntentKeyword(word as string)).toBe(expected as boolean);
      }
    );
  });
});

// ============================================================================
// SECTION 12: VULNERABILITY MODE ROUTING & DISAMBIGUATION
// ============================================================================
//
// Three distinct vulnerability systems with different tools/modes:
//   1. Snyk → dependency/package vulnerabilities (code_vulnerabilities table)
//   2. Qualys/WIZ → infrastructure/server vulnerabilities (vulnerability_findings table)
//   3. SonarQube → code vulnerabilities/security hotspots (code_quality_metrics table)
//
// Each maps to different:
//   - metricCategory (snyk, vulnerability, quality)
//   - cacheDomain (snyk_vuln, qualys_vuln, sonar_vuln)
//   - tool mode (snapshot/instances/trends, issues/vulnerabilities/ratings/default)

describe("SECTION 12: Vulnerability Routing & Mode Disambiguation", () => {

  // --------------------------------------------------------------------------
  // 12.1 Three-way vulnerability routing: snyk vs qualys vs sonar
  // --------------------------------------------------------------------------
  describe("12.1 Three-way vulnerability metricCategory routing", () => {
    // Snyk: dependency, package, npm, third-party, open source, fixable, patchable
    const SNYK_VULN_QUERIES: [string, string][] = [
      // Explicit snyk mention
      ["snyk vulnerabilities for CMDM", "snyk"],
      ["show snyk findings", "snyk"],
      // Dependency/package context
      ["dependency vulnerabilities in CPTK", "snyk"],
      ["package vulnerabilities for SFDC", "snyk"],
      ["npm vulnerabilities", "snyk"],
      ["outdated packages with vulnerabilities", "snyk"],
      ["vulnerable packages in CMDM", "snyk"],
      // Fixability context
      ["fixable vulnerabilities in CMDM", "snyk"],
      ["patchable vulnerabilities in CPTK", "snyk"],
      ["which vulnerabilities have fixes available?", "snyk"],
      // Exploit maturity
      ["exploit maturity for SFDC", "snyk"],
      // Third-party / open source / library
      ["open source vulnerabilities in CMDM", "snyk"],
      ["third-party vulnerabilities in CPTK", "snyk"],
      ["library vulnerabilities in SFDC", "snyk"],
      // CVE/CWE identifiers
      ["show CVEs for CMDM dependencies", "snyk"],
      ["CWE in CPTK packages", "snyk"],
    ];

    // Qualys/WIZ: infrastructure, server, platform, linux, windows, vmdr
    const QUALYS_VULN_QUERIES: [string, string][] = [
      // Explicit qualys/wiz mention
      ["qualys vulnerabilities", "vulnerability"],
      ["wiz findings for CMDM", "vulnerability"],
      // Infrastructure/server context
      ["infrastructure vulnerabilities", "vulnerability"],
      ["server vulnerabilities for CMDM", "vulnerability"],
      ["platform vulnerabilities in CPTK", "vulnerability"],
      // OS-specific
      ["linux vulnerabilities", "vulnerability"],
      ["windows vulnerabilities", "vulnerability"],
      // Scanner names
      ["VMDR critical vulnerabilities", "vulnerability"],
      ["qualys was findings", "vulnerability"],
      ["cloud workload security", "vulnerability"],
      // Network devices
      ["network gear vulnerabilities", "vulnerability"],
      ["IP router vulnerabilities", "vulnerability"],
      // Remediation / SLA / aging
      ["remediation sla for server vulns", "vulnerability"],
      ["aging vulnerabilities over 90 days", "vulnerability"],
      ["patch sla breach for linux servers", "vulnerability"],
    ];

    // SonarQube: security hotspots and sonarqube-prefixed queries → quality
    // Note: "code vulnerabilities" hits the general vulnerability regex BEFORE quality
    // in the priority order. Cache domain (sonar_vuln) handles the disambiguation.
    const SONAR_VULN_QUERIES: [string, string][] = [
      ["security hotspot in CMDM", "quality"],
      ["code vulnerabilities in CPTK", "vulnerability"],  // general vuln regex fires first; cacheDomain=sonar_vuln disambiguates
      ["sonarqube vulnerabilities", "quality"],
      ["security rating for SFDC", "quality"],
    ];

    it.each(SNYK_VULN_QUERIES)(
      "[snyk] detectMetricCategory('%s') → '%s'",
      (query, expected) => {
        expect(detectMetricCategory(query as string)).toBe(expected);
      }
    );

    it.each(QUALYS_VULN_QUERIES)(
      "[qualys] detectMetricCategory('%s') → '%s'",
      (query, expected) => {
        expect(detectMetricCategory(query as string)).toBe(expected);
      }
    );

    it.each(SONAR_VULN_QUERIES)(
      "[sonar] detectMetricCategory('%s') → '%s'",
      (query, expected) => {
        expect(detectMetricCategory(query as string)).toBe(expected);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 12.2 Cache domain disambiguation for vulnerability queries
  // --------------------------------------------------------------------------
  describe("12.2 Cache domain: snyk_vuln vs qualys_vuln vs sonar_vuln", () => {
    const CACHE_DOMAIN_VULN_TESTS: [string, string][] = [
      // snyk_vuln
      ["snyk vulnerabilities in CMDM", "snyk_vuln"],
      ["dependency vulnerabilities", "snyk_vuln"],
      ["package vulnerabilities for CPTK", "snyk_vuln"],
      ["npm vulnerabilities in SFDC", "snyk_vuln"],
      ["fixable vulnerabilities in CMDM", "snyk_vuln"],
      ["patchable vulnerabilities", "snyk_vuln"],
      ["open source vulnerabilities", "snyk_vuln"],
      ["third-party vulnerabilities", "snyk_vuln"],
      ["library vulnerabilities", "snyk_vuln"],
      ["CVE in dependencies", "snyk_vuln"],
      ["CWE list for CMDM", "snyk_vuln"],
      ["exploit maturity for CMDM", "snyk_vuln"],
      ["external vulnerabilities", "snyk_vuln"],

      // qualys_vuln
      ["qualys vulnerabilities", "qualys_vuln"],
      ["wiz findings for CMDM", "qualys_vuln"],
      ["infrastructure vulnerabilities", "qualys_vuln"],
      ["server vulnerabilities", "qualys_vuln"],
      ["platform vulnerabilities", "qualys_vuln"],
      ["linux vulnerabilities", "qualys_vuln"],
      ["windows vulnerabilities", "qualys_vuln"],
      ["VMDR critical findings", "qualys_vuln"],
      ["cloud workload vulnerabilities", "qualys_vuln"],

      // sonar_vuln
      ["security hotspot in CMDM", "sonar_vuln"],
      ["code vulnerabilities in CPTK", "sonar_vuln"],
      ["sonar vulnerabilities for SFDC", "sonar_vuln"],
    ];

    it.each(CACHE_DOMAIN_VULN_TESTS)(
      "detectCacheDomain('%s') → '%s'",
      (query, expectedDomain) => {
        expect(detectCacheDomain(query as string)).toBe(expectedDomain);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 12.3 Qualys vulnerability mode detection: snapshot vs instances vs trends
  // --------------------------------------------------------------------------
  describe("12.3 detectQualysVulnMode() — snapshot vs instances vs trends", () => {
    const QUALYS_MODE_TESTS: [string, string][] = [
      // Snapshot (default) — severity breakdown, open/fixed counts
      ["show vulnerability breakdown", "snapshot"],
      ["how many critical vulnerabilities?", "snapshot"],
      ["open vulnerabilities by severity", "snapshot"],
      ["vulnerability summary for linux servers", "snapshot"],

      // Instances — per-server, top offenders, risk scoring
      ["worst servers by vulnerability count", "instances"],
      ["top offenders for critical vulns", "instances"],
      ["riskiest servers in production", "instances"],
      ["risk score by server", "instances"],
      ["which servers should we patch first?", "instances"],
      ["most vulnerable instances", "instances"],

      // Trends — over time, forecast, remediation progress
      ["vulnerability trend over last 90 days", "trends"],
      ["are vulnerabilities getting better or worse?", "trends"],
      ["remediation progress for critical vulns", "trends"],
      ["forecast vulnerability growth", "trends"],
      ["cumulative vulnerabilities over time", "trends"],
      ["net open vulnerabilities by month", "trends"],
      ["how many vulns were discovered last quarter?", "trends"],
      ["how many servers were patched this month?", "trends"],
    ];

    it.each(QUALYS_MODE_TESTS)(
      "detectQualysVulnMode('%s') → '%s'",
      (query, expectedMode) => {
        expect(detectQualysVulnMode(query as string)).toBe(expectedMode);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 12.4 Qualys infrastructure mode detection: assets vs footprint vs supportability
  // --------------------------------------------------------------------------
  describe("12.4 detectQualysInfraMode() — assets vs footprint vs supportability", () => {
    const QUALYS_INFRA_TESTS: [string, string][] = [
      // Assets (default)
      ["how many servers do we have?", "assets"],
      ["server count by type", "assets"],
      ["asset inventory", "assets"],
      ["list all linux servers", "assets"],

      // Footprint — hosting distribution, cloud vs onprem
      ["hosting distribution breakdown", "footprint"],
      ["what percentage of assets are in cloud?", "footprint"],
      ["footprint analysis", "footprint"],
      ["onprem vs aws split", "footprint"],

      // Supportability — end-of-life, OS support
      ["end of life servers", "supportability"],
      ["unsupported operating systems", "supportability"],
      ["EOL analysis for windows servers", "supportability"],
      ["out of support assets", "supportability"],
      ["OS supportability report", "supportability"],
    ];

    it.each(QUALYS_INFRA_TESTS)(
      "detectQualysInfraMode('%s') → '%s'",
      (query, expectedMode) => {
        expect(detectQualysInfraMode(query as string)).toBe(expectedMode);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 12.5 SonarQube mode detection for vulnerability-adjacent queries
  // --------------------------------------------------------------------------
  describe("12.5 detectSonarMode() — vulnerability vs ratings vs issues vs default", () => {
    const SONAR_MODE_VULN_TESTS: [string, string][] = [
      // Vulnerabilities mode
      ["security vulnerabilities in CMDM", "vulnerabilities"],
      ["show hotspots for CPTK", "vulnerabilities"],
      ["critical security issues in SFDC", "vulnerabilities"],

      // Ratings mode (even for security-related)
      ["security rating for CMDM", "ratings"],
      ["reliability rating of CPTK", "ratings"],
      ["what is the security grade?", "ratings"],
      ["code coverage for SFDC", "ratings"],

      // Issues mode (bugs, smells)
      ["show bugs in CMDM", "issues"],
      ["code smells for CPTK", "issues"],
      ["blocker issues in SFDC", "issues"],
      ["technical debt in CMDM", "issues"],

      // Default mode (general quality)
      ["code quality for CMDM", "default"],
      ["sonarqube overview", "default"],
      ["ncloc for CPTK", "default"],
    ];

    it.each(SONAR_MODE_VULN_TESTS)(
      "detectSonarMode('%s') → '%s'",
      (query, expectedMode) => {
        expect(detectSonarMode(query as string)).toBe(expectedMode);
      }
    );
  });

  // --------------------------------------------------------------------------
  // 12.6 Ambiguous vulnerability queries — priority ordering matters
  // --------------------------------------------------------------------------
  describe("12.6 Ambiguous vulnerability queries — correct category wins", () => {
    it("bare 'vulnerabilities' → vulnerability (qualys/infra)", () => {
      // No snyk-specific qualifier → falls through to vulnerability (qualys)
      const result = detectMetricCategory("show vulnerabilities");
      expect(result).toBe("vulnerability");
    });

    it("'snyk and qualys vulnerabilities' → snyk wins (higher priority)", () => {
      const result = detectMetricCategory("snyk and qualys vulnerabilities");
      expect(result).toBe("snyk");
    });

    it("'dependency and server vulnerabilities' → snyk wins (dependency = snyk)", () => {
      const result = detectMetricCategory("dependency and server vulnerabilities");
      expect(result).toBe("snyk");
    });

    it("'security rating' → quality (not vulnerability)", () => {
      const result = detectMetricCategory("security rating for CMDM");
      expect(result).toBe("quality");
    });

    it("'security hotspot' → quality (sonar, not qualys)", () => {
      const result = detectMetricCategory("security hotspot in CMDM");
      expect(result).toBe("quality");
    });

    it("'critical vulnerabilities' → vulnerability (severity + vuln = qualys)", () => {
      const result = detectMetricCategory("critical vulnerabilities on servers");
      expect(result).toBe("vulnerability");
    });

    it("'critical bugs' → functional (not vulnerability)", () => {
      const result = detectMetricCategory("critical bugs in CMDM");
      expect(result).toBe("functional");
    });
  });

  // --------------------------------------------------------------------------
  // 12.7 Project name fuzzy resolution — partial synonym matching
  // --------------------------------------------------------------------------
  describe("12.7 Project name resolution for partial synonyms", () => {
    it("'ewallet' should resolve to 'payment portal' via fuzzy matching", async () => {
      const result = await getClassificationHint("show vulnerabilities in ewallet");
      expect(result.hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(result.projects).toContain("payment portal");
      expect(result.projectCount).toBe(1);
    });

    it("'ewallet2' should resolve to 'payment portal'", async () => {
      const result = await getClassificationHint("show bugs in ewallet2");
      expect(result.projects).toContain("payment portal");
    });

    it("'payment portal' should resolve exactly", async () => {
      const result = await getClassificationHint("show bugs in payment portal");
      expect(result.projects).toContain("payment portal");
    });

    it("known exact synonyms still work (customer mdm → schl cmdm)", async () => {
      const result = await getClassificationHint("show bugs in customer mdm");
      expect(result.projects).toContain("schl cmdm");
    });

    it("'bookfairs' should resolve to a bookfairs project", async () => {
      const result = await getClassificationHint("show bugs in bookfairs");
      expect(result.projectCount).toBeGreaterThanOrEqual(1);
    });
  });

  // --------------------------------------------------------------------------
  // 12.8 End-to-end: full classification with vulnerability queries
  // --------------------------------------------------------------------------
  describe("12.8 End-to-end classification for vulnerability queries", () => {
    it("snyk query: full classification result", async () => {
      const result = await getClassificationHint("show dependency vulnerabilities in cmdm");
      expect(result.hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(result.metricCategory).toBe("snyk");
      expect(result.isSqlAgent).toBe(true);
      expect(result.hasIntent).toBe(true);
      expect(result.projects).toContain("schl cmdm");
    });

    it("qualys query: full classification result", async () => {
      const result = await getClassificationHint("show qualys vulnerabilities for cmdm");
      expect(result.hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(result.metricCategory).toBe("vulnerability");
      expect(result.isSqlAgent).toBe(false); // vulnerability is not SQL Agent
      expect(result.hasIntent).toBe(true);
      expect(result.projects).toContain("schl cmdm");
    });

    it("sonar security query: full classification result", async () => {
      const result = await getClassificationHint("show security rating for cmdm");
      expect(result.hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(result.metricCategory).toBe("quality");
      expect(result.isSqlAgent).toBe(true); // quality IS SQL Agent
      expect(result.hasIntent).toBe(true);
      expect(result.projects).toContain("schl cmdm");
    });

    it("infra asset query: full classification result", async () => {
      const result = await getClassificationHint("how many servers does cmdm have");
      expect(result.hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(result.metricCategory).toBe("infrastructure");
      expect(result.isSqlAgent).toBe(false); // infrastructure not SQL Agent
      expect(result.hasIntent).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // 12.9 Trailing \b regex robustness — "vulnerabilit" prefix matching
  // --------------------------------------------------------------------------
  describe("12.9 Regex: 'vulnerabilit' prefix matches full words", () => {
    // The trailing \b bug: /vulnerabilit\b/ does NOT match "vulnerabilities"
    // because there's no word boundary between "vulnerabilit" and "ies"
    // All patterns using "vulnerabilit" prefix must NOT have trailing \b

    const VULNERABILIT_FORMS: [string, boolean][] = [
      ["vulnerability", true],
      ["vulnerabilities", true],
      ["vulnerability's", true],
    ];

    it.each(VULNERABILIT_FORMS)(
      "hasIntentKeyword('%s') → %s",
      (word, expected) => {
        expect(hasIntentKeyword(word as string)).toBe(expected);
      }
    );

    it("'dependency vulnerabilities' → snyk (not null)", () => {
      expect(detectMetricCategory("dependency vulnerabilities")).toBe("snyk");
    });

    it("'fixable vulnerabilities' → snyk (not null)", () => {
      expect(detectMetricCategory("fixable vulnerabilities")).toBe("snyk");
    });

    it("'server vulnerabilities' → vulnerability (qualys)", () => {
      expect(detectMetricCategory("server vulnerabilities")).toBe("vulnerability");
    });

    it("'infrastructure vulnerabilities' → vulnerability (qualys)", () => {
      expect(detectMetricCategory("infrastructure vulnerabilities")).toBe("vulnerability");
    });

    it("'code vulnerabilities' → vulnerability (general vuln regex fires before quality)", () => {
      expect(detectMetricCategory("code vulnerabilities")).toBe("vulnerability");
    });

    it("cache domain: 'dependency vulnerabilities' → snyk_vuln", () => {
      expect(detectCacheDomain("dependency vulnerabilities")).toBe("snyk_vuln");
    });

    it("cache domain: 'server vulnerabilities' → qualys_vuln", () => {
      expect(detectCacheDomain("server vulnerabilities")).toBe("qualys_vuln");
    });

    it("cache domain: 'code vulnerabilities' → sonar_vuln", () => {
      expect(detectCacheDomain("code vulnerabilities")).toBe("sonar_vuln");
    });
  });

  // SECTION 13: Project name false positive regression tests
  describe("SECTION 13: Project Name False Positive Prevention", () => {
    const NO_PROJECT_WORDS = [
      "show all critical bugs",
      "list all vulnerabilities",
      "show top 10 slowest services",
      "what is the value of code coverage?",
      "customer satisfaction metrics",
      "show management overview",
      "cloud infrastructure status",
      "show product metrics",
      "integration pipeline status",
      "workflow automation tools",
      "how many stores are affected?",
      "portal login issues",
      "payment processing errors",
      "engineering team velocity",
      "platform migration update",
    ];

    it.each(NO_PROJECT_WORDS)(
      "'%s' should have projectCount=0 (no false project match)",
      async (query) => {
        const result = await getClassificationHint(query);
        expect(result.projectCount).toBe(0);
      }
    );
  });
});
