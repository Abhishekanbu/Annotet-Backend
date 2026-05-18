import { describe, test, expect } from "bun:test";
import { removeMarkdownTables } from "../markdown-filter";

describe("removeMarkdownTables - State Machine Implementation", () => {
  // ========================================================================
  // Basic Functionality
  // ========================================================================

  test("removes single markdown table", () => {
    const input = `Summary:\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\nDone.`;
    const expected = `Summary:\n\nDone.`;
    expect(removeMarkdownTables(input)).toBe(expected);
  });

  test("removes multiple tables", () => {
    const input = `T1:\n\n| A |\n| - |\n| 1 |\n\nT2:\n\n| B |\n| - |\n| 2 |\n\nEnd.`;
    const output = removeMarkdownTables(input);
    expect(output).not.toContain("|");
    expect(output).toContain("T1:");
    expect(output).toContain("T2:");
    expect(output).toContain("End.");
  });

  test("preserves non-table content", () => {
    const input = `# Header\n\n**bold** text\n\n- list item 1\n- list item 2\n\n| T |\n| - |\n| 1 |\n\nMore content.`;
    const output = removeMarkdownTables(input);
    expect(output).toContain("# Header");
    expect(output).toContain("**bold** text");
    expect(output).toContain("- list item 1");
    expect(output).toContain("- list item 2");
    expect(output).not.toContain("| T |");
    expect(output).toContain("More content.");
  });

  // ========================================================================
  // Edge Cases
  // ========================================================================

  test("handles empty string", () => {
    expect(removeMarkdownTables("")).toBe("");
  });

  test("handles null/undefined", () => {
    expect(removeMarkdownTables(null)).toBe("");
    expect(removeMarkdownTables(undefined)).toBe("");
  });

  test("handles text without tables", () => {
    const input = "No tables here, just plain text with some content.";
    expect(removeMarkdownTables(input)).toBe(input);
  });

  test("handles tables with empty cells", () => {
    const input = `| Col1 | Col2 |\n| ---- | ---- |\n|      | Data |\n| More |      |`;
    const output = removeMarkdownTables(input);
    expect(output).not.toContain("|");
    expect(output.trim()).toBe("");
  });

  test("handles aligned tables (with colons)", () => {
    const input = `| Left | Center | Right |\n|:-----|:------:|------:|\n| A    | B      | C     |`;
    expect(removeMarkdownTables(input)).not.toContain("|");
  });

  test("handles tables with varying column counts", () => {
    const input = `Table 1:\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\nTable 2:\n\n| X | Y | Z | W |\n| - | - | - | - |\n| 1 | 2 | 3 | 4 |`;
    const output = removeMarkdownTables(input);
    expect(output).not.toContain("|");
    expect(output).toContain("Table 1:");
    expect(output).toContain("Table 2:");
  });

  // ========================================================================
  // False Positives Prevention
  // ========================================================================

  test("preserves code blocks with pipes (SQL)", () => {
    const input = '```sql\nSELECT id | name | email FROM users;\n```\n\nSome text.';
    const output = removeMarkdownTables(input);
    expect(output).toContain("SELECT");
    expect(output).toContain("FROM users");
    expect(output).toContain("Some text.");
  });

  test("preserves shell commands with pipes", () => {
    const input = 'Run this: `cat file.txt | grep pattern | sort`\n\nThat command works.';
    const output = removeMarkdownTables(input);
    expect(output).toContain("cat file.txt");
    expect(output).toContain("grep pattern");
  });

  test("preserves inline code with pipes", () => {
    const input = 'Use the `|` operator for bitwise OR in programming.';
    expect(removeMarkdownTables(input)).toContain("bitwise OR");
  });

  test("does not remove partial table (no separator)", () => {
    const input = `Some text\n\n| Header |\n| Value |\n\nMore text`;
    // Missing separator row, so not a valid markdown table
    const output = removeMarkdownTables(input);
    expect(output).toContain("| Header |");
    expect(output).toContain("| Value |");
  });

  test("preserves text with single pipes", () => {
    const input = "Use | as a separator between words | like this.";
    expect(removeMarkdownTables(input)).toBe(input);
  });

  // ========================================================================
  // Performance
  // ========================================================================

  test("completes quickly for small input (500 bytes)", () => {
    const smallInput = "Text ".repeat(100) + "\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n" + "More ".repeat(100);
    const start = performance.now();
    const result = removeMarkdownTables(smallInput);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(10); // Should be <10ms
    expect(result).not.toContain("| A | B |");
  });

  test("handles large input (50KB)", () => {
    const largeInput = "Text ".repeat(10000) + "\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n";
    const start = performance.now();
    const result = removeMarkdownTables(largeInput);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(100); // Should be <100ms
    expect(result).not.toContain("| A | B |");
  });

  test("skips filtering for inputs >10MB", () => {
    const hugeInput = "X".repeat(11 * 1024 * 1024); // 11MB
    const result = removeMarkdownTables(hugeInput);
    expect(result).toBe(hugeInput); // Returns unchanged (too large)
  });

  // ========================================================================
  // Real-World Scenarios
  // ========================================================================

  test("handles MCP tool response with performance table", () => {
    const input = `CMDM is performing well:\n\n| Service | P95 Latency | Status |\n| ------- | ----------- | ------ |\n| cmdm-api | 1250ms | Green |\n| cmdm-worker | 890ms | Green |\n\nAll systems operational.`;
    const output = removeMarkdownTables(input);
    expect(output).toContain("CMDM is performing well");
    expect(output).toContain("All systems operational");
    expect(output).not.toContain("| Service |");
    expect(output).not.toContain("cmdm-api");
    expect(output).not.toContain("1250ms");
  });

  test("handles vulnerability report with multiple tables", () => {
    const input = `Vulnerability Summary:\n\n| Severity | Count |\n| -------- | ----- |\n| CRITICAL | 3 |\n| HIGH | 12 |\n\nTop Packages:\n\n| Package | Vulns |\n| ------- | ----- |\n| lodash | 2 |\n| axios | 1 |\n\nRecommendation: Update packages immediately.`;
    const output = removeMarkdownTables(input);
    expect(output).toContain("Vulnerability Summary");
    expect(output).toContain("Top Packages");
    expect(output).toContain("Recommendation");
    expect(output).not.toContain("| Severity |");
    expect(output).not.toContain("| Package |");
    expect(output).not.toContain("CRITICAL");
    expect(output).not.toContain("lodash");
  });

  test("handles table at start of text", () => {
    const input = `| Col1 | Col2 |\n| ---- | ---- |\n| A | B |\n\nText after table.`;
    const output = removeMarkdownTables(input);
    expect(output.trim()).toBe("Text after table.");
  });

  test("handles table at end of text", () => {
    const input = `Text before table.\n\n| Col1 | Col2 |\n| ---- | ---- |\n| A | B |`;
    const output = removeMarkdownTables(input);
    expect(output.trim()).toBe("Text before table.");
  });

  test("handles adjacent tables without text between", () => {
    const input = `| T1 |\n| -- |\n| A |\n| T2 |\n| -- |\n| B |`;
    const output = removeMarkdownTables(input);
    expect(output.trim()).toBe("");
  });

  test("preserves mixed content with tables interspersed", () => {
    const input = `# Report\n\nIntroduction text.\n\n| Table 1 |\n| ------- |\n| Data    |\n\nMiddle section.\n\n| Table 2 |\n| ------- |\n| More    |\n\nConclusion.`;
    const output = removeMarkdownTables(input);
    expect(output).toContain("# Report");
    expect(output).toContain("Introduction text.");
    expect(output).toContain("Middle section.");
    expect(output).toContain("Conclusion.");
    expect(output).not.toContain("| Table 1 |");
    expect(output).not.toContain("| Table 2 |");
  });

  test("handles table with many rows", () => {
    const rows = Array.from({ length: 100 }, (_, i) => `| Row${i} | Data${i} |`).join("\n");
    const input = `| Header | Value |\n| ------ | ----- |\n${rows}`;
    const output = removeMarkdownTables(input);
    expect(output.trim()).toBe("");
  });

  test("handles whitespace variations in separator", () => {
    const input = `| Col |\n|  ---  |\n| Val |`;
    expect(removeMarkdownTables(input).trim()).toBe("");
  });

  test("preserves numbered lists with pipes", () => {
    const input = "1. First item | with pipe\n2. Second item | also pipe\n3. Third item";
    expect(removeMarkdownTables(input)).toBe(input);
  });

  // ========================================================================
  // Code Block Detection (False Positive Prevention)
  // ========================================================================

  test("preserves pipes inside code blocks (JavaScript)", () => {
    const input = `Text before.

\`\`\`javascript
const config = {
  | field: "value" |  // Comment with pipes
}
\`\`\`

Text after.`;
    const output = removeMarkdownTables(input);
    expect(output).toContain('| field: "value" |');
    expect(output).toContain('```javascript');
    expect(output).toContain('Text before');
    expect(output).toContain('Text after');
  });

  test("preserves pipes inside triple tilde code blocks", () => {
    const input = `SQL example:

~~~sql
SELECT * FROM users | grep "admin"
~~~

Done.`;
    const output = removeMarkdownTables(input);
    expect(output).toContain('SELECT * FROM users | grep "admin"');
    expect(output).toContain('~~~sql');
    expect(output).toContain('SQL example');
  });

  test("handles unclosed code blocks (malformed input)", () => {
    const input = `\`\`\`javascript
const x = 1;

| A | B |
| - | - |
| 1 | 2 |`;
    const output = removeMarkdownTables(input);
    // Code block never closed, so everything inside should be preserved
    expect(output).toContain('| A | B |');
    expect(output).toContain('| 1 | 2 |');
    expect(output).toContain('```javascript');
  });

  test("filters tables outside code blocks, preserves tables inside", () => {
    const input = `Summary:

| Outside | Table |
| ------- | ----- |
| Data    | Here  |

\`\`\`
| Inside | Code |
| ------ | ---- |
| Block  | Here |
\`\`\`

| Another | Outside |
| ------- | ------- |
| Table   | Here    |`;
    const output = removeMarkdownTables(input);
    expect(output).not.toContain('| Outside | Table |');
    expect(output).toContain('| Inside | Code |');  // Preserved in code block
    expect(output).not.toContain('| Another | Outside |');
    expect(output).toContain('Summary');
  });

  test("handles alternating code blocks and tables", () => {
    const input = `| Table 1 |
| ------- |
| Data 1  |

\`\`\`
Code block 1
\`\`\`

| Table 2 |
| ------- |
| Data 2  |

\`\`\`
Code block 2
\`\`\``;
    const output = removeMarkdownTables(input);
    expect(output).not.toContain('| Table 1 |');
    expect(output).not.toContain('| Table 2 |');
    expect(output).toContain('Code block 1');
    expect(output).toContain('Code block 2');
  });

  test("preserves shell command pipes in code blocks", () => {
    const input = `Command example:

\`\`\`bash
cat file.txt | grep "error" | wc -l
\`\`\`

Result: 42`;
    const output = removeMarkdownTables(input);
    expect(output).toContain('cat file.txt | grep "error" | wc -l');
    expect(output).toContain('```bash');
  });
});
