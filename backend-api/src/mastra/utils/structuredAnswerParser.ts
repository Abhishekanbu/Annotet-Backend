/**
 * structuredAnswerParser.ts
 *
 * Deterministic, pure TypeScript parser that converts the LLM's structured markdown answer
 * into a JSON object for the `structured_answer` SSE event.
 *
 * No imports, no dependencies, no async, never throws.
 * Returns null for anything that doesn't meet the 90% word-coverage threshold.
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface StructuredAnswer {
  sections: [ExecutiveSummarySection, BreakdownSection, KeyFindingsSection];
  meta: { source: "PARSED_STRUCTURED" };
}

export interface ExecutiveSummarySection {
  id: "executive-summary";
  title: string;
  summary: string;
  quickInsight: string | null;
}

export interface BreakdownSection {
  id: string;
  title: string;
  filters: string | null;
  statusAssessment: {
    [key: string]: string | "red" | "green" | "yellow" | "improving" | "worsening" | "stable" | null;
    status: string;
    statusColor: "red" | "green" | "yellow" | null;
    trend: string;
    trendDirection: "improving" | "worsening" | "stable" | null;
    topConcern: string;
  };
  dataTable: {
    headers: string[];
    rows: Record<string, string | number | boolean>[];
    footnote: string | null;
  };
}

export interface KeyFindingsSection {
  id: "key-findings";
  title: string;
  findings: Finding[];
}

export interface Finding {
  number: number;
  severityIcon: string;
  severity: string;
  tier: string | null;
  title: string;
  affects: string;
  affectsDetail: string | null;
  description: string;
  keyMetrics: string[];
  recommendations: Array<{
    keyMetric: string | null;
    target: {
      impact: string;
      header: string | null;
      description: string;
    };
    // Explore Scenario fields (null when absent for backward compat)
    metrics: Array<{ label: string; value: string }> | null;
    scenario: {
      title: string;
      timeline: string;
      current: Record<string, string>;
      projected: Record<string, string>;
    } | null;
    investment: Array<{ label: string; value: string }> | null;
    improvements: Array<{ label: string; value: string }> | null;
    businessImpact: {
      roi: string;
      savings: string;
      benefit: string;
      metric: string;
      metricValue: string;
    } | null;
  }>;
  footnote: string | null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Quick format check — all 4 structural rules must be true.
 * Checks exactly ONE 📊 section to block comparison answers.
 */
export function isStructuredAnswerCompatible(text: string): boolean {
  try {
    if (!text || typeof text !== "string") return false;

    const hasExecutiveSummary = /^### 📋/m.test(text);
    const breakdownMatches = text.match(/^### 📊/gm);
    const hasExactlyOneBreakdown =
      breakdownMatches !== null && breakdownMatches.length === 1;
    const hasStatusAssessment = /\*\*Status Assessment:\*\*/m.test(text);
    const hasKeyFindings = /^### 🎯/m.test(text);
    const hasFinding = /^#### \d+\./m.test(text);

    return (
      hasExecutiveSummary &&
      hasExactlyOneBreakdown &&
      hasStatusAssessment &&
      hasKeyFindings &&
      hasFinding
    );
  } catch {
    return false;
  }
}

/**
 * Full parse. Returns null if:
 * - Compatibility check fails
 * - Any section fails to parse
 * - Word coverage of the final JSON vs original is < 90%
 */
export function parseStructuredAnswer(text: string): StructuredAnswer | null {
  try {
    if (!isStructuredAnswerCompatible(text)) {
      console.warn("[StructuredAnswerParser] Compatibility check failed — missing required markdown sections");
      return null;
    }

    // Split into H3 blocks (lookahead keeps "### " at start of each block)
    const h3Blocks = text.split(/\n(?=### )/);

    let execBlock: string | null = null;
    let breakdownBlock: string | null = null;
    let findingsBlock: string | null = null;

    for (const block of h3Blocks) {
      const firstLine = block.split("\n")[0] ?? "";
      if (firstLine.startsWith("### 📋")) {
        execBlock = block;
      } else if (firstLine.startsWith("### 📊")) {
        breakdownBlock = block;
      } else if (firstLine.startsWith("### 🎯")) {
        findingsBlock = block;
      }
    }

    if (!execBlock || !breakdownBlock || !findingsBlock) {
      console.warn("[StructuredAnswerParser] Missing H3 blocks — exec:%s breakdown:%s findings:%s",
        !!execBlock, !!breakdownBlock, !!findingsBlock);
      return null;
    }

    const execSection = parseExecutiveSummary(execBlock);
    const breakdownSection = parseBreakdownSection(breakdownBlock);
    const findingsSection = parseKeyFindings(findingsBlock);

    if (!execSection || !breakdownSection || !findingsSection) {
      console.warn("[StructuredAnswerParser] Section parse failed — exec:%s breakdown:%s findings:%s",
        !!execSection, !!breakdownSection, !!findingsSection);
      return null;
    }

    const result: StructuredAnswer = {
      sections: [execSection, breakdownSection, findingsSection],
      meta: { source: "PARSED_STRUCTURED" },
    };

    // Final gate: word coverage check
    const jsonStr = JSON.stringify(result);
    const coverage = computeWordCoverage(text, jsonStr);
    if (coverage < 0.90) {
      console.warn("[StructuredAnswerParser] Word coverage too low: %.1f%% (threshold: 90%%) — falling back to raw markdown",
        coverage * 100);
      return null;
    }

    console.log("[StructuredAnswerParser] ✅ Parsed successfully (coverage: %.1f%%, sections: 3, rows: %d)",
      coverage * 100, result.sections[1].dataTable.rows.length);
    return result;
  } catch (err) {
    console.warn("[StructuredAnswerParser] Unexpected error:", err instanceof Error ? err.message : err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Word coverage
// ---------------------------------------------------------------------------

function computeWordCoverage(original: string, jsonStr: string): number {
  // Normalize: split camelCase, strip markdown AND JSON syntax, lowercase.
  // This ensures JSON keys like "statusAssessment" → "status assessment" and
  // JSON syntax like {"key":"val"} → "key val" so words match the original.
  const normalize = (text: string): string =>
    text
      .replace(/([a-z])([A-Z])/g, "$1 $2") // split camelCase → two words
      .toLowerCase()
      .replace(/[*#>|`\[\]()\-_":{},.;!?@\\/]/g, " ") // strip syntax chars
      .replace(/\s+/g, " ")
      .trim();

  const tokenize = (text: string): Set<string> =>
    new Set(
      normalize(text)
        .split(" ")
        .filter((w) => w.length >= 3)
    );

  const origTokens = tokenize(original);
  if (origTokens.size === 0) return 0;
  const jsonTokens = tokenize(jsonStr);
  let matched = 0;
  for (const w of origTokens) if (jsonTokens.has(w)) matched++;
  return matched / origTokens.size;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function slugify(title: string): string {
  return title
    .replace(
      /[\u{1F000}-\u{1FFFF}\u{2600}-\u{27FF}\u{2300}-\u{23FF}\u{2702}-\u{27B0}\u{FE00}-\u{FEFF}]/gu,
      ""
    )
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Convert table header to camelCase row key.
 * "Avg Load (ms)" → "avgLoadMs", "P95 Latency (ms)" → "p95LatencyMs"
 * Preserves original headers array for display; only row keys are camelCase.
 */
function headerToCamelKey(header: string): string {
  const h = header
    .replace(/\(ms\)/gi, " Ms")
    .replace(/\(pts?\)/gi, " Pts")
    .replace(/\(%\)/gi, " Pct")
    .replace(/([a-z])([A-Z])/g, "$1 $2") // split existing camelCase: "VulnCategory" → "Vuln Category"
    .replace(/[^a-zA-Z0-9\s]/g, " ") // strip special chars: ">90d" → " 90d"
    .trim();

  const words = h.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return header.toLowerCase();

  return words
    .map((word, i) =>
      i === 0
        ? word.toLowerCase()
        : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
    )
    .join("");
}

/**
 * Coerce string cell values to appropriate types.
 * Pure numbers → number. Booleans → boolean. Everything else stays string.
 * Percentages like "92.1%" stay as strings (display-formatted).
 */
function coerceValue(raw: string): string | number | boolean {
  const stripped = raw.replace(/,/g, ""); // "30,532" → "30532"
  if (/^-?\d+(\.\d+)?$/.test(stripped)) return parseFloat(stripped);
  if (stripped.toLowerCase() === "true") return true;
  if (stripped.toLowerCase() === "false") return false;
  return raw; // keep original string (preserves "92.1%", emoji, etc.)
}

function deriveLabelKey(label: string): string {
  const normalized = label.trim().toLowerCase();
  // Fixed mappings
  if (normalized === "status assessment") return "status";
  if (normalized === "trend") return "trend";
  if (normalized === "top concern") return "topConcern";
  // ALL breakdown labels → consistent key (domain info is in section title/id)
  if (normalized.endsWith("breakdown")) return "severityBreakdown";
  // Generic fallback: camelCase the label
  return normalized.replace(/\s+(.)/g, (_, c) => (c as string).toUpperCase());
}

function extractStatusColor(
  statusVal: string
): "red" | "green" | "yellow" | null {
  if (statusVal.includes("🔴")) return "red";
  if (statusVal.includes("🟢")) return "green";
  if (statusVal.includes("🟡") || statusVal.includes("🟠")) return "yellow";
  const lower = statusVal.toLowerCase();
  if (lower.includes(" red")) return "red";
  if (lower.includes(" green")) return "green";
  if (lower.includes(" yellow") || lower.includes(" amber")) return "yellow";
  return null;
}

function extractTrendDirection(
  trendVal: string
): "improving" | "worsening" | "stable" | null {
  if (trendVal.includes("↓") || /improv/i.test(trendVal)) return "improving";
  if (trendVal.includes("↑") || /worsen/i.test(trendVal)) return "worsening";
  if (trendVal.includes("→") || /stable/i.test(trendVal)) return "stable";
  // Numeric trend: -X% is improving, +X% is worsening
  const numMatch = trendVal.match(/([+-])\s*\d+(\.\d+)?%/);
  if (numMatch) {
    return numMatch[1] === "-" ? "improving" : "worsening";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Section parsers
// ---------------------------------------------------------------------------

function parseExecutiveSummary(block: string): ExecutiveSummarySection | null {
  try {
    const firstLine = block.split("\n")[0] ?? "";
    const title = firstLine.replace(/^### /, "").trim();
    const bodyLines = block.split("\n").slice(1);

    // Find quickInsight line index
    const qiIdx = bodyLines.findIndex((l) =>
      /^> 💡/.test(l) || /> Quick Insight/i.test(l)
    );

    let summary: string;
    let quickInsight: string | null = null;

    if (qiIdx >= 0) {
      summary = bodyLines
        .slice(0, qiIdx)
        .join("\n")
        .replace(/^---+\s*$/gm, "")
        .trim();
      // Extract text after the ": " in quickInsight line
      const qiLine = bodyLines[qiIdx] ?? "";
      const qiMatch = qiLine.match(
        /> 💡\s*\*\*Quick Insight\*\*:\s*(.+)/
      ) ??
        qiLine.match(/> 💡\s*Quick Insight:\s*(.+)/i) ??
        qiLine.match(/>\s*\*\*Quick Insight\*\*:\s*(.+)/i) ??
        qiLine.match(/> .+?:\s*(.+)/);
      quickInsight = qiMatch ? (qiMatch[1] ?? "").trim() : null;
    } else {
      // Fallback: everything before first "---"
      const divIdx = bodyLines.findIndex((l) => /^---+\s*$/.test(l));
      const relevantLines =
        divIdx >= 0 ? bodyLines.slice(0, divIdx) : bodyLines;
      summary = relevantLines
        .join("\n")
        .replace(/^---+\s*$/gm, "")
        .trim();
      quickInsight = null;
    }

    if (!summary) return null;

    return {
      id: "executive-summary",
      title,
      summary,
      quickInsight,
    };
  } catch {
    return null;
  }
}

function parseBreakdownSection(block: string): BreakdownSection | null {
  try {
    const lines = block.split("\n");
    const firstLine = lines[0] ?? "";
    const title = firstLine.replace(/^### /, "").trim();
    const id = slugify(title);

    // Filters (optional)
    let filters: string | null = null;
    const filtersMatch = block.match(/^\*\*Filters\*\*:\s*(.+)/m);
    if (filtersMatch) filters = (filtersMatch[1] ?? "").trim();

    // Parse Status Assessment block
    const saStart = block.indexOf("**Status Assessment:**");
    if (saStart === -1) return null;
    const saBlock = block.slice(saStart);

    // Find table start (first | line after status assessment header)
    const tableHeaderStart = saBlock.search(/^\|/m);
    const statusBlockRaw =
      tableHeaderStart >= 0
        ? saBlock.slice(0, tableHeaderStart)
        : saBlock;

    const statusAssessment = parseStatusAssessment(statusBlockRaw);
    if (!statusAssessment) return null;

    // Data table
    const dataTable = parseDataTable(block);

    return {
      id,
      title,
      filters,
      statusAssessment,
      dataTable,
    };
  } catch {
    return null;
  }
}

function parseStatusAssessment(
  text: string
): BreakdownSection["statusAssessment"] | null {
  try {
    const lines = text.split("\n");
    const result: Record<string, string | null> = {};

    // Collect top-level bullets: lines starting with "-" then whitespace then "**"
    // plus continuation lines (indented lines that follow)
    const topLevelPattern = /^-\s+\*\*/;
    let currentKey: string | null = null;
    let currentValue: string[] = [];

    const flush = () => {
      if (currentKey !== null) {
        result[currentKey] = currentValue.join(" ").trim();
        currentKey = null;
        currentValue = [];
      }
    };

    for (const line of lines) {
      if (topLevelPattern.test(line)) {
        flush();
        // Parse "- **Label**: Value"
        const match = line.match(/^-\s+\*\*([^*]+)\*\*:\s*(.*)/);
        if (match) {
          currentKey = deriveLabelKey((match[1] ?? "").trim());
          const firstVal = (match[2] ?? "").trim();
          if (firstVal) currentValue.push(firstVal);
        }
      } else if (currentKey !== null && (line.trim() === "" || /^---+\s*$/.test(line))) {
        // Blank line or horizontal rule ends the current bullet
        flush();
      } else if (currentKey !== null && line.trim() !== "" &&
        !line.startsWith("**") && !line.startsWith("#")) {
        // Continuation line (e.g. sub-bullets under Trend)
        currentValue.push(line.trim());
      }
    }
    flush();

    // LLM sometimes uses domain-specific labels (e.g. "Functional Quality", "Security Posture")
    // instead of the required "Status assessment". Detect the status bullet by its VALUE —
    // the prompt guarantees a color indicator in the status value.
    if (!result["status"]) {
      for (const key of Object.keys(result)) {
        if (key === "trend" || key === "topConcern") continue;
        const val = (result[key] as string) ?? "";
        if (extractStatusColor(val) !== null) {
          result["status"] = val;
          break;
        }
      }
    }

    // Must have at minimum: status, trend, topConcern
    if (!result["status"] || !result["trend"] || !result["topConcern"]) {
      // Try to work with partial data — if at least status is present
      if (!result["status"]) return null;
    }

    // Derive consistent extra fields
    const statusVal = (result["status"] as string) ?? "";
    const trendVal = (result["trend"] as string) ?? "";

    const statusColor = extractStatusColor(statusVal);
    const trendDirection = extractTrendDirection(trendVal);

    return {
      ...result,
      statusColor,
      trendDirection,
    } as BreakdownSection["statusAssessment"];
  } catch {
    return null;
  }
}

function parseDataTable(block: string): BreakdownSection["dataTable"] {
  try {
    // Find all consecutive lines that start with |
    const lines = block.split("\n");
    const tableLines: string[] = [];
    let inTable = false;
    for (const line of lines) {
      if (line.trimStart().startsWith("|")) {
        inTable = true;
        tableLines.push(line);
      } else if (inTable) {
        break; // table ended
      }
    }

    if (tableLines.length < 2) {
      return { headers: [], rows: [], footnote: null };
    }

    const parseRow = (line: string): string[] =>
      line
        .split("|")
        .map((c) => c.trim())
        .filter((_, i, arr) => i > 0 && i < arr.length - 1); // strip leading/trailing empty

    const headers = parseRow(tableLines[0] ?? "");
    const isSeparator = (line: string) => /^\|[-|: ]+\|$/.test(line.trim());

    const camelKeys = headers.map(headerToCamelKey);

    const rows: Record<string, string | number | boolean>[] = [];
    for (let i = 1; i < tableLines.length; i++) {
      const line = tableLines[i] ?? "";
      if (isSeparator(line)) continue;
      const cells = parseRow(line);

      // Detect aggregate rows: any cell wrapped in bold **...**
      const isAgg = cells.some((c) => /^\*\*.+\*\*$/.test(c.trim()));
      const row: Record<string, string | number | boolean> = {};

      camelKeys.forEach((key, idx) => {
        let val = cells[idx] ?? "";
        if (isAgg) val = val.replace(/^\*\*(.+)\*\*$/, "$1").trim();
        row[key] = coerceValue(val);
      });

      if (isAgg) row.isAggregate = true;
      rows.push(row);
    }

    // Footnote: "(Showing ..." line after the table
    const tableEnd = block.lastIndexOf(tableLines[tableLines.length - 1] ?? "");
    const afterTable = block.slice(tableEnd);
    const footMatch = afterTable.match(/^\(Showing[^\n]+\)/m) ??
      afterTable.match(/^\(Showing[^\n]+\n[^\n)]+\)/m);
    const footnote = footMatch ? footMatch[0].trim() : null;

    return { headers, rows, footnote };
  } catch {
    return { headers: [], rows: [], footnote: null };
  }
}

function parseKeyFindings(block: string): KeyFindingsSection | null {
  try {
    const firstLine = block.split("\n")[0] ?? "";
    const title = firstLine.replace(/^### /, "").trim();

    // Split on "#### N." boundaries
    const parts = block.split(/\n(?=#### \d+\.)/);
    const findingParts = parts.slice(1); // skip the section header block

    if (findingParts.length === 0) return null;

    const findings: Finding[] = [];
    for (const part of findingParts) {
      const finding = parseOneFinding(part);
      if (finding) findings.push(finding);
    }

    if (findings.length === 0) return null;

    return {
      id: "key-findings",
      title,
      findings,
    };
  } catch {
    return null;
  }
}

function parseOneFinding(text: string): Finding | null {
  try {
    const lines = text.split("\n");
    const headerLine = lines[0] ?? "";

    // Try regex: #### N. EMOJI SEVERITY · [TIER X — ]Title
    // Handles both WITH and WITHOUT TIER format
    // Group 1: number, 2: icon, 3: severity, 4: optional "TIER X", 5: title
    const headerRegex =
      /^#### (\d+)\.\s+(\S+)\s+([A-Z]+)\s+·\s+(?:(TIER \d+)\s+[—–-]\s+)?(.+)$/u;
    const headerMatch = headerLine.match(headerRegex);

    let number: number;
    let severityIcon: string;
    let severity: string;
    let tier: string | null;
    let title: string;

    if (headerMatch) {
      number = parseInt(headerMatch[1] ?? "0", 10);
      severityIcon = (headerMatch[2] ?? "").trim();
      severity = (headerMatch[3] ?? "").trim();
      tier = headerMatch[4] ? (headerMatch[4] ?? "").trim() : null;
      title = (headerMatch[5] ?? "").trim();
    } else {
      // Fallback: positional extraction
      const numMatch = headerLine.match(/#### (\d+)\./);
      number = numMatch ? parseInt(numMatch[1] ?? "0", 10) : 0;
      // Everything after "#### N. "
      const afterNum = headerLine.replace(/^#### \d+\.\s*/, "");
      const dotParts = afterNum.split("·");
      const prePart = (dotParts[0] ?? "").trim();
      const postPart = (dotParts.slice(1) ?? []).join("·").trim();
      // prePart: "🚨 CRITICAL" or similar
      const prePieces = prePart.split(/\s+/);
      severityIcon = prePieces[0] ?? "";
      severity = prePieces[1] ?? "";
      // postPart may have "TIER X — Title" or just "Title"
      const tierMatch = postPart.match(/^(TIER \d+)\s+[—–-]\s+(.+)$/);
      if (tierMatch) {
        tier = (tierMatch[1] ?? "").trim();
        title = (tierMatch[2] ?? "").trim();
      } else {
        tier = null;
        title = postPart;
      }
    }

    // Affects line
    let affects = "";
    let affectsDetail: string | null = null;
    const affectsMatch = text.match(
      /\*\*Affects\*\*:\s*([^·\n]+?)(?:\s+·\s+(.+?))?(?:\n|$)/
    );
    if (affectsMatch) {
      affects = (affectsMatch[1] ?? "").trim();
      affectsDetail = affectsMatch[2] ? (affectsMatch[2] ?? "").trim() : null;
    }

    // Description: text between Affects line and **Key Metrics**:
    const affectsIdx = lines.findIndex((l) => l.includes("**Affects**:"));
    const keyMetricsIdx = lines.findIndex((l) =>
      /^\*\*Key Metrics/.test(l)
    );
    const descLines =
      affectsIdx >= 0 && keyMetricsIdx > affectsIdx
        ? lines.slice(affectsIdx + 1, keyMetricsIdx)
        : affectsIdx >= 0
        ? lines.slice(affectsIdx + 1, Math.min(affectsIdx + 10, lines.length))
        : [];
    const description = descLines
      .join("\n")
      .replace(/^---+\s*$/gm, "")
      .trim();

    // Key Metrics
    const keyMetrics = extractBlock(lines, "**Key Metrics", "**Targets");

    // Recommendations
    const targetLines = extractBlock(lines, "**Targets**", null);
    const recommendations: Finding["recommendations"] = [];
    const impactRe = /^\*\*\[([A-Z]+)\s+IMPACT\]\*\*\s*(.+)/;
    let recIdx = 0;

    for (let i = 0; i < targetLines.length; i++) {
      const tLine = targetLines[i] ?? "";
      const tMatch = tLine.match(impactRe);
      if (!tMatch) continue;

      const impact = (tMatch[1] ?? "").trim();
      const firstLineText = (tMatch[2] ?? "").trim();

      // Collect continuation lines (description) — stop at > lines or next impact
      const contLines: string[] = [];
      let j = i + 1;
      for (; j < targetLines.length; j++) {
        const nextLine = targetLines[j] ?? "";
        if (impactRe.test(nextLine) || nextLine.trim() === "" || nextLine.startsWith(">")) break;
        contLines.push(nextLine.trim());
      }

      // Collect blockquote lines (scenario block)
      const scenarioLines: string[] = [];
      for (; j < targetLines.length; j++) {
        const nextLine = targetLines[j] ?? "";
        if (nextLine.startsWith(">")) {
          scenarioLines.push(nextLine.slice(1).trim()); // strip ">" prefix
        } else if (nextLine.trim() === "") {
          continue; // skip blank lines between > lines
        } else {
          break; // non-blockquote, non-empty = end of scenario block
        }
      }

      const hasDescription = contLines.length > 0;
      const parsed = parseScenarioBlock(scenarioLines);

      recommendations.push({
        keyMetric: keyMetrics[recIdx] ?? null,
        target: {
          impact,
          header: firstLineText,
          description: hasDescription ? contLines.join(" ") : "",
        },
        metrics: parsed.metrics,
        scenario: parsed.scenario,
        investment: parsed.investment,
        improvements: parsed.improvements,
        businessImpact: parsed.businessImpact,
      });
      recIdx++;
    }

    // Footnote
    const footnoteMatch = text.match(/^\*Footnote:\s*(.+)\*\s*$/m);
    const footnote = footnoteMatch ? (footnoteMatch[1] ?? "").trim() : null;

    return {
      number,
      severityIcon,
      severity,
      tier,
      title,
      affects,
      affectsDetail,
      description,
      keyMetrics,
      recommendations,
      footnote,
    };
  } catch {
    return null;
  }
}

/** Parse `Label: Value · Label: Value` into array of {label, value} */
function parseMetricPairs(text: string): Array<{ label: string; value: string }> {
  return text
    .split("·")
    .map((pair) => {
      const idx = pair.indexOf(":");
      if (idx === -1) return { label: pair.trim(), value: "" };
      return { label: pair.slice(0, idx).trim(), value: pair.slice(idx + 1).trim() };
    })
    .filter((p) => p.label.length > 0);
}

/** Parse `Key: Value · Key: Value` into Record<string, string> */
function parseKVRecord(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  text.split("·").forEach((pair) => {
    const idx = pair.indexOf(":");
    if (idx > 0) result[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  });
  return result;
}

/** Parse all scenario blockquote lines into structured fields */
function parseScenarioBlock(lines: string[]): {
  metrics: Array<{ label: string; value: string }> | null;
  scenario: { title: string; timeline: string; current: Record<string, string>; projected: Record<string, string> } | null;
  investment: Array<{ label: string; value: string }> | null;
  improvements: Array<{ label: string; value: string }> | null;
  businessImpact: { roi: string; savings: string; benefit: string; metric: string; metricValue: string } | null;
} {
  if (lines.length === 0) {
    return { metrics: null, scenario: null, investment: null, improvements: null, businessImpact: null };
  }

  let metrics: Array<{ label: string; value: string }> | null = null;
  let scenario: { title: string; timeline: string; current: Record<string, string>; projected: Record<string, string> } | null = null;
  let investment: Array<{ label: string; value: string }> | null = null;
  let improvements: Array<{ label: string; value: string }> | null = null;
  let businessImpact: { roi: string; savings: string; benefit: string; metric: string; metricValue: string } | null = null;

  let currentState: Record<string, string> = {};
  let projectedState: Record<string, string> = {};
  let scenarioTitle = "";
  let scenarioTimeline = "";

  for (const line of lines) {
    // Strip bold markers for matching: "**Scenario**:" → "Scenario:"
    const clean = line.replace(/\*\*/g, "");

    if (clean.startsWith("Scenario:")) {
      const content = clean.slice("Scenario:".length).trim();
      const parts = content.split("|").map((s) => s.trim());
      scenarioTitle = parts[0] ?? "";
      scenarioTimeline = parts[1] ?? "";
    } else if (clean.startsWith("Metrics:")) {
      metrics = parseMetricPairs(clean.slice("Metrics:".length).trim());
    } else if (clean.startsWith("Current:")) {
      currentState = parseKVRecord(clean.slice("Current:".length).trim());
    } else if (clean.startsWith("Projected:")) {
      projectedState = parseKVRecord(clean.slice("Projected:".length).trim());
    } else if (clean.startsWith("Investment:")) {
      investment = parseMetricPairs(clean.slice("Investment:".length).trim());
    } else if (clean.startsWith("Improvements:")) {
      improvements = parseMetricPairs(clean.slice("Improvements:".length).trim());
    } else if (clean.startsWith("Business Impact:")) {
      const bPairs = parseKVRecord(clean.slice("Business Impact:".length).trim());
      // Case-insensitive lookup — LLM may output "roi" instead of "ROI"
      const ciGet = (key: string): string => {
        const lk = key.toLowerCase();
        for (const k of Object.keys(bPairs)) {
          if (k.toLowerCase() === lk) return bPairs[k] ?? "";
        }
        return "";
      };
      businessImpact = {
        roi: ciGet("ROI"),
        savings: ciGet("Savings"),
        benefit: ciGet("Benefit"),
        metric: ciGet("Metric"),
        metricValue: ciGet("Target"),
      };
    }
  }

  // Build scenario only if we got title
  if (scenarioTitle) {
    scenario = { title: scenarioTitle, timeline: scenarioTimeline, current: currentState, projected: projectedState };
  }

  return { metrics, scenario, investment, improvements, businessImpact };
}

/**
 * Extract lines from a named block (between startHeader and endHeader).
 * Returns non-empty content lines, stripping the header line itself.
 */
function extractBlock(
  lines: string[],
  startHeader: string,
  endHeader: string | null
): string[] {
  const startIdx = lines.findIndex((l) => l.includes(startHeader));
  if (startIdx === -1) return [];

  const endIdx =
    endHeader !== null
      ? lines.findIndex((l, i) => i > startIdx && l.includes(endHeader))
      : lines.findIndex((l, i) => i > startIdx && /^#### /.test(l));

  const slice =
    endIdx > startIdx
      ? lines.slice(startIdx + 1, endIdx)
      : lines.slice(startIdx + 1);

  return slice
    .map((l) => {
      // Strip bullet prefix from lines starting with "- "
      return l.replace(/^-\s+/, "").trim();
    })
    .filter((l) => l.length > 0 && !l.startsWith("**Key") && !l.startsWith("**Targets"));
}
