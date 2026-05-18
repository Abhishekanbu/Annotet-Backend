/**
 * Markdown Table Filter Utility
 *
 * Removes markdown tables from text using a line-by-line state machine approach.
 *
 * SAFETY: This uses a state machine instead of regex to avoid ReDoS
 * (Regular Expression Denial of Service) vulnerabilities from catastrophic backtracking.
 *
 * Use Case: v2/chat/stream sends separate table events via SSE, so markdown tables
 * in the text response create duplication in the UI. v1/chat/stream keeps markdown
 * tables because the old UI requires them for rendering.
 */

/**
 * Removes markdown tables from text while preserving all other content.
 *
 * Markdown Table Format:
 * | Header 1 | Header 2 |
 * | -------- | -------- |
 * | Value 1  | Value 2  |
 *
 * @param text - Text potentially containing markdown tables
 * @returns Text with all markdown tables removed
 *
 * @example
 * const input = "Summary:\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\nDone.";
 * removeMarkdownTables(input); // "Summary:\n\nDone."
 */
export function removeMarkdownTables(text: string | null | undefined): string {
  // Handle edge cases
  if (!text || typeof text !== 'string') {
    return text || '';
  }

  // Safety: Prevent memory exhaustion on huge inputs
  const MAX_SIZE = 10 * 1024 * 1024; // 10MB limit
  if (text.length > MAX_SIZE) {
    console.warn(`[removeMarkdownTables] Input too large (${text.length} bytes), skipping filter`);
    return text;
  }

  try {
    const startTime = performance.now();

    // Use state machine for safe, linear-time filtering
    const filtered = removeTablesStateMachine(text);

    const elapsed = performance.now() - startTime;
    if (elapsed > 100) {
      console.warn(`[removeMarkdownTables] Slow filter: ${elapsed}ms for ${text.length} bytes`);
    }

    // Clean up excessive whitespace
    const cleaned = filtered
      .replace(/\n{3,}/g, '\n\n')  // Max 2 consecutive newlines
      .trim();

    return cleaned;
  } catch (error) {
    // Fail-safe: Return original text on error
    console.error('[removeMarkdownTables] Fatal error during filtering:', error);
    return text;
  }
}

/**
 * State machine implementation for table removal.
 *
 * States:
 * - OUTSIDE_TABLE: Normal text processing
 * - FOUND_HEADER: Found potential table header (| ... |)
 * - IN_TABLE: Confirmed table (header + separator found)
 *
 * Transitions:
 * OUTSIDE_TABLE -> FOUND_HEADER: Line matches | ... |
 * FOUND_HEADER -> IN_TABLE: Next line matches | --- | (separator)
 * FOUND_HEADER -> OUTSIDE_TABLE: Next line doesn't match (false positive)
 * IN_TABLE -> OUTSIDE_TABLE: Line doesn't match | ... | (table ended)
 *
 * @param text - Input text
 * @returns Text with markdown tables removed
 */
function removeTablesStateMachine(text: string): string {
  const lines = text.split('\n');
  const result: string[] = [];

  let inCodeBlock = false;  // Track code block state to prevent false positives
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    // Track code block boundaries (``` or ~~~)
    // Code blocks can contain pipes that shouldn't be treated as tables
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inCodeBlock = !inCodeBlock;
      result.push(line);
      i++;
      continue;
    }

    // Skip table detection inside code blocks
    // Preserves SQL queries, shell commands, and code with pipe characters
    if (inCodeBlock) {
      result.push(line);
      i++;
      continue;
    }

    // Check if this could be a table header
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      // Look ahead: Is next line a separator?
      const nextLine = lines[i + 1]?.trim() ?? '';
      if (nextLine && isSeparatorRow(nextLine)) {
        // Confirmed table: Skip header, separator, and all data rows
        i += 2; // Skip header + separator

        // Skip all table data rows
        while (i < lines.length) {
          const dataLine = (lines[i] ?? '').trim();
          if (dataLine.startsWith('|') && dataLine.endsWith('|')) {
            i++; // Skip data row
          } else {
            break; // End of table
          }
        }
        continue; // Don't add table lines to result
      }
    }

    // Not a table line: Keep it
    result.push(line);
    i++;
  }

  return result.join('\n');
}

/**
 * Check if a line is a markdown table separator row.
 *
 * Valid separators:
 * - | --- | --- |
 * - |:---|---:|
 * - | - | - |
 * - | :-: | :-: |
 *
 * @param line - Line to check
 * @returns true if line is a valid separator row
 */
function isSeparatorRow(line: string): boolean {
  // Must start and end with |
  if (!line.startsWith('|') || !line.endsWith('|')) {
    return false;
  }

  // Remove outer pipes and split by |
  const content = line.slice(1, -1);
  const cells = content.split('|');

  // Each cell must contain only: spaces, dashes, colons
  // and at least one dash (not just spaces/colons)
  return cells.every(cell => /^[\s\-:]+$/.test(cell) && cell.includes('-'));
}
