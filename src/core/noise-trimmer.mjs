/**
 * RTK-inspired deterministic noise trimmer and stub builder.
 * Strips ANSI spam, collapses duplicate lines, preserves error/symbol signal,
 * and always embeds a lossless LucidSieve Vault reference ID.
 */

export const VAULT_STUB_PREFIX = '[LucidSieve Vault #';
export const DEDUP_STUB_PREFIX = '[LucidSieve Dedup';

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

const ERROR_LINE_REGEX = /\b(?:\w*error|errors|exception|traceback|fatal|fail(?:ed|ures?)?|ts\d{4}|cannot find)\b|err!|(?:exit code|command exited with code)\s*[:=]?\s*-?[1-9]/i;
const SYMBOL_LINE_REGEX = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|def|fn|struct|enum|pub\s+fn|module\.exports)\s+([A-Za-z0-9_$]+)/;
const PASS_TEST_LINE_REGEX = /^\s*(?:✔|✓|PASS\b|ok\s+\d+|test\s+\S+\s+\.\.\.\s*ok\b|\[test\s+\d+\]\s+PASS\b)/i;
const FAIL_TEST_LINE_REGEX = /^\s*(?:✖|✕|✗|not ok\b)/i;
const ZERO_COUNTERS = /\b(?:0\s+(?:errors?|failures?|failed)|(?:errors?|failures?|failed|fail)\s*[:=]?\s*0)\b/gi;

function isFailureLine(line) {
  if (PASS_TEST_LINE_REGEX.test(line) || /^\s*(?:▶|# Subtest:)/.test(line)) return false;
  if (FAIL_TEST_LINE_REGEX.test(line)) return true;
  return ERROR_LINE_REGEX.test(line.replace(ZERO_COUNTERS, ''));
}

export function extractExitCode(result) {
  const code = result?.exitCode ?? result?.exit_code ?? result?.metadata?.exit;
  return Number.isInteger(code) || (typeof code === 'string' && /^-?\d+$/.test(code)) ? Number(code) : undefined;
}

export function firstFailureLine(text) {
  return stripAnsiAndProgress(text).split('\n').find(isFailureLine);
}

export function distillTestOutput(lines, exitCode) {
  if (!Array.isArray(lines) || lines.length < 10) return null;
  let passCount = 0;
  let failCount = 0;
  const failIndices = new Set();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    if (exitCode !== 0 && isFailureLine(line)) {
      failCount++;
      const from = Math.max(0, i - 4);
      const to = Math.min(lines.length - 1, i + 4);
      for (let j = from; j <= to; j++) {
        if (lines[j].trim()) failIndices.add(j);
      }
    } else if (PASS_TEST_LINE_REGEX.test(line) || /\bpassed\b/i.test(line)) {
      passCount++;
    }
  }

  if (passCount + failCount < 8 || passCount < 4) return null;

  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const headLines = nonEmpty.slice(0, 4).map((l) => l.slice(0, 140));
  const tailLines = nonEmpty.slice(-6).map((l) => l.slice(0, 140));
  const failContextLines = [...failIndices]
    .sort((a, b) => a - b)
    .slice(0, 40)
    .map((idx) => `  ${lines[idx].trim().slice(0, 160)}`);

  return {
    passCount,
    failCount,
    summaryLine: `Test digest: ${passCount} passing lines collapsed, ${failCount} failure/error markers`,
    headLines,
    failContextLines,
    tailLines,
  };
}

export function distillSearchOutput(lines) {
  if (!Array.isArray(lines) || lines.length <= 15) return null;
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length <= 15) return null;

  const counts = new Map();
  for (const line of nonEmpty) {
    const grepMatch = line.match(/^([^:\s][^:]*?):\d+(?:[:\s]|$)/);
    let fileKey = grepMatch ? grepMatch[1].trim() : '';
    if (!fileKey) {
      const trimmed = line.trim();
      if (!trimmed.includes(' ') && (trimmed.includes('/') || trimmed.includes('\\') || /\.[a-z0-9]{1,8}$/i.test(trimmed))) {
        fileKey = trimmed;
      }
    }
    if (fileKey) {
      counts.set(fileKey, (counts.get(fileKey) || 0) + 1);
    }
  }

  if (counts.size === 0) return null;

  const sortedFiles = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const topFiles = sortedFiles.slice(0, 12).map(([f, c]) => `${f} (${c})`);
  const extraFiles = sortedFiles.length > 12 ? ` (+${sortedFiles.length - 12} more files)` : '';
  const topHits = nonEmpty.slice(0, 8).map((l) => l.slice(0, 140));

  return {
    fileCount: sortedFiles.length,
    totalMatches: nonEmpty.length,
    filesLine: `Files matched (${sortedFiles.length} files, ${nonEmpty.length} lines): ${topFiles.join(', ')}${extraFiles}`,
    topHits,
  };
}

export function distillJsonSummary(cleanedText) {
  if (typeof cleanedText !== 'string' || cleanedText.length <= 1500) return null;
  const trimmed = cleanedText.trim();
  if (!(trimmed.startsWith('{') && trimmed.endsWith('}')) && !(trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const out = [`JSON Array (${parsed.length} items)`];
      if (parsed.length > 0 && parsed[0] && typeof parsed[0] === 'object' && !Array.isArray(parsed[0])) {
        const keys = Object.keys(parsed[0]).slice(0, 16);
        out.push(`Item[0] keys (${Object.keys(parsed[0]).length}): ${keys.join(', ')}`);
      }
      if (parsed.length > 0) {
        out.push(`Sample[0]: ${JSON.stringify(parsed[0]).slice(0, 260)}`);
      }
      return out.join('\n');
    }
    if (parsed && typeof parsed === 'object') {
      const keys = Object.keys(parsed);
      const shape = keys.slice(0, 18).map((k) => {
        const v = parsed[k];
        if (Array.isArray(v)) return `${k}: array(${v.length})`;
        if (v && typeof v === 'object') return `${k}: object(${Object.keys(v).length})`;
        if (typeof v === 'string') return `${k}: string(${v.length})`;
        return `${k}: ${typeof v}`;
      });
      const extra = keys.length > 18 ? ` (+${keys.length - 18} more)` : '';
      return `JSON Object (${keys.length} keys)${extra}:\n  ${shape.join(', ')}`;
    }
  } catch {
    return null;
  }
  return null;
}

export function buildReasoningStub({ refId, content = '' }) {
  const rawText = typeof content === 'string' ? content : String(content ?? '');
  const totalLines = rawText ? rawText.split(/\r?\n/).length : 0;
  return [
    `${VAULT_STUB_PREFIX}${refId} | reasoning | ${totalLines} lines | archived]`,
    `Thought trace archived losslessly. Recall: lucidsieve_vault_recall(ref_id="${refId}")`,
  ].join('\n');
}

export function isAlreadyDistilled(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trimStart();
  return trimmed.startsWith(VAULT_STUB_PREFIX) || trimmed.startsWith(DEDUP_STUB_PREFIX);
}

export function stripAnsiAndProgress(text) {
  if (typeof text !== 'string') return '';
  let cleaned = text.replace(ANSI_REGEX, '');
  // Collapse terminal spinner / progress bar carriage-return overwrites
  cleaned = cleaned
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const parts = line.split('\r').filter((p) => p.length > 0);
      return parts.length > 0 ? parts[parts.length - 1] : '';
    })
    .join('\n');
  return cleaned;
}

export function collapseDuplicateLines(text) {
  const lines = stripAnsiAndProgress(text).split('\n');
  const out = [];
  let prev = null;
  let repeatCount = 0;

  const flush = () => {
    if (prev === null) return;
    if (repeatCount > 1) {
      out.push(`${prev} (×${repeatCount})`);
    } else {
      out.push(prev);
    }
  };

  for (const line of lines) {
    const normalized = line.trimEnd();
    if (normalized === prev && normalized.length > 0) {
      repeatCount++;
    } else {
      flush();
      prev = normalized;
      repeatCount = 1;
    }
  }
  flush();
  return out.join('\n');
}

export function extractSignalSummary(tool, content, target = '', exitCode) {
  const cleaned = collapseDuplicateLines(content);
  const lines = cleaned.split('\n').filter((l) => l.trim().length > 0);
  const lowerTool = String(tool || '').toLowerCase();

  if (lowerTool === 'read' || lowerTool === 'view_file') {
    const symbols = [];
    for (const line of lines) {
      const m = line.match(SYMBOL_LINE_REGEX);
      if (m && m[1] && !symbols.includes(m[1])) {
        symbols.push(m[1]);
        if (symbols.length >= 12) break;
      }
    }
    const symText = symbols.length > 0 ? `symbols: ${symbols.join(', ')}` : `${lines.length} non-empty lines`;
    return `${target || 'file'} (${symText})`;
  }

  if (lowerTool === 'bash' || lowerTool === 'shell' || lowerTool === 'run_command') {
    const errorHits = exitCode === 0 ? [] : lines.filter(isFailureLine).slice(0, 3);
    if (errorHits.length > 0) {
      return `errors: ${errorHits.map((e) => e.trim().slice(0, 90)).join(' | ')}`;
    }
    const tail = lines[lines.length - 1]?.trim().slice(0, 120) || 'completed';
    return `${lines.length} lines; tail: ${tail}`;
  }

  if (lowerTool === 'grep' || lowerTool === 'glob' || lowerTool === 'search') {
    const sample = lines.slice(0, 3).map((l) => l.trim().slice(0, 60)).join(', ');
    return `${lines.length} matches (${sample})`;
  }

  return `${lines.length} lines archived${target ? ` from ${target}` : ''}`;
}

export function buildVaultStub({
  refId,
  tool,
  target = '',
  content = '',
  reason = 'archived',
  isError = false,
  exitCode,
}) {
  const cleaned = collapseDuplicateLines(content);
  const lines = cleaned.split('\n');
  const totalLines = lines.length;
  const lowerTool = String(tool || '').toLowerCase();
  const headerTarget = target ? ` ${target}` : '';

  const parts = [
    `${VAULT_STUB_PREFIX}${refId} | ${tool}${headerTarget} | ${totalLines} lines | ${reason}]`,
  ];

  if (reason === 'superseded') {
    parts.push(
      `Earlier read superseded by newer edit/read. Recall exact old version: lucidsieve_vault_recall(ref_id="${refId}")`,
    );
    return parts.join('\n');
  }

  if (reason === 'resolved-error') {
    const errorLines = exitCode === 0 ? [] : lines.filter(isFailureLine).slice(0, 3);
    if (errorLines.length > 0) {
      parts.push(`Resolved error headline: ${errorLines.map((l) => l.trim().slice(0, 140)).join(' ; ')}`);
    }
    parts.push(`Full raw error stored losslessly. Recall: lucidsieve_vault_recall(ref_id="${refId}")`);
    return parts.join('\n');
  }

  if (lowerTool === 'read' || lowerTool === 'view_file') {
    const symbols = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(SYMBOL_LINE_REGEX);
      if (m && m[1]) {
        symbols.push(`${m[1]}:L${i + 1}`);
        if (symbols.length >= 14) break;
      }
    }
    if (symbols.length > 0) {
      parts.push(`Key symbols: ${symbols.join(', ')}`);
    }
    const previewHead = lines.slice(0, 5).map((l) => l.slice(0, 120)).join('\n');
    if (previewHead.trim()) {
      parts.push(`Head:\n${previewHead}`);
    }
    parts.push(`Recall exact slice: lucidsieve_vault_recall(ref_id="${refId}", start_line=1, end_line=120)`);
    return parts.join('\n');
  }

  if (isError || lowerTool === 'bash' || lowerTool === 'shell' || lowerTool === 'run_command') {
    const testDigest = distillTestOutput(lines, exitCode);
    if (testDigest) {
      parts.push(testDigest.summaryLine);
      if (testDigest.failContextLines.length > 0) {
        parts.push(`Failures:\n${testDigest.failContextLines.join('\n')}`);
      }
      if (testDigest.tailLines.length > 0) {
        parts.push(`Tail:\n${testDigest.tailLines.join('\n')}`);
      }
      parts.push(`Recall full output: lucidsieve_vault_recall(ref_id="${refId}")`);
      return parts.join('\n');
    }

    const errorLines = exitCode === 0 ? [] : lines.filter(isFailureLine).slice(0, 6);
    if (errorLines.length > 0) {
      parts.push(`Key error lines:\n${errorLines.map((l) => '  ' + l.trim().slice(0, 160)).join('\n')}`);
      const firstError = lines.indexOf(errorLines[0]);
      const frame = lines.slice(firstError + 1, firstError + 5)
        .find((line) => /^\s*at\s+.+:\d+:\d+\)?\s*$/.test(line));
      if (frame) parts.push(`Location: ${frame.trim().slice(0, 160)}`);
    } else {
      const jsonDigest = distillJsonSummary(cleaned);
      if (jsonDigest) {
        parts.push(jsonDigest);
      } else {
        const head = lines.slice(0, 4).map((l) => l.slice(0, 120));
        const tail = totalLines > 10 ? lines.slice(-6).map((l) => l.slice(0, 120)) : [];
        parts.push(`Head:\n${head.join('\n')}`);
        if (tail.length > 0) parts.push(`Tail:\n${tail.join('\n')}`);
      }
    }
    parts.push(`Recall full output: lucidsieve_vault_recall(ref_id="${refId}")`);
    return parts.join('\n');
  }

  if (lowerTool === 'grep' || lowerTool === 'glob' || lowerTool === 'search') {
    const searchDigest = distillSearchOutput(lines);
    if (searchDigest) {
      parts.push(searchDigest.filesLine);
      parts.push(`Top matches (${searchDigest.topHits.length}/${searchDigest.totalMatches}):\n${searchDigest.topHits.join('\n')}`);
      parts.push(`Recall full matches: lucidsieve_vault_recall(ref_id="${refId}")`);
      return parts.join('\n');
    }
    const topHits = lines.filter((l) => l.trim()).slice(0, 10).map((l) => l.slice(0, 140));
    if (topHits.length > 0) {
      parts.push(`Top matches (${Math.min(10, totalLines)}/${totalLines}):\n${topHits.join('\n')}`);
    }
    parts.push(`Recall full matches: lucidsieve_vault_recall(ref_id="${refId}")`);
    return parts.join('\n');
  }

  const jsonDigest = distillJsonSummary(cleaned);
  if (jsonDigest) {
    parts.push(jsonDigest);
    parts.push(`Recall full output: lucidsieve_vault_recall(ref_id="${refId}")`);
    return parts.join('\n');
  }

  const head = lines.slice(0, 6).map((l) => l.slice(0, 140)).join('\n');
  if (head.trim()) parts.push(`Preview:\n${head}`);
  parts.push(`Recall full output: lucidsieve_vault_recall(ref_id="${refId}")`);
  return parts.join('\n');
}

export function buildDedupStub({ tool, target = '', latestRefId = null }) {
  const targetStr = target ? ` ${target}` : '';
  const refHint = latestRefId ? ` (vault #${latestRefId})` : '';
  return `${DEDUP_STUB_PREFIX} | ${tool}${targetStr} | identical result in a newer turn${refHint}]`;
}

export function buildWriteInputStub({
  refId,
  tool,
  target = '',
  field = 'content',
  content = '',
}) {
  const rawText = typeof content === 'string' ? content : String(content ?? '');
  const totalLines = rawText ? rawText.split(/\r?\n/).length : 0;
  const cleaned = collapseDuplicateLines(rawText);
  const headLines = cleaned
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .slice(0, 4)
    .map((l) => l.slice(0, 120));
  const headerTarget = target ? ` ${target}` : '';

  const parts = [
    `${VAULT_STUB_PREFIX}${refId} | ${tool}${headerTarget} | input.${field} archived | ${totalLines} lines]`,
  ];
  if (headLines.length > 0) {
    parts.push(`Head:\n${headLines.join('\n')}`);
  }
  parts.push(`Recall exact payload: lucidsieve_vault_recall(ref_id="${refId}")`);
  return parts.join('\n');
}

export function buildHotTrimStub({
  refId,
  foldedLines,
  tool,
  target = '',
  content = '',
  isError = false,
  exitCode,
}) {
  const rawText = typeof content === 'string' ? content : String(content ?? '');
  const totalLines = rawText ? rawText.split(/\r?\n/).length : 0;
  const headerTarget = target ? ` ${target}` : '';

  const parts = [
    `${VAULT_STUB_PREFIX}${refId} | ${tool}${headerTarget} | ${totalLines} lines | hot-trim]`,
  ];

  if (foldedLines !== undefined) {
    parts.push(foldedLines, `Recall full output: lucidsieve_vault_recall(ref_id="${refId}")`);
    return parts.join('\n');
  }

  const cleaned = collapseDuplicateLines(rawText);
  const lines = cleaned.split('\n');
  const lowerTool = String(tool || '').toLowerCase();
  if (lowerTool === 'grep' || lowerTool === 'glob' || lowerTool === 'search') {
    const searchDigest = distillSearchOutput(lines);
    if (searchDigest) {
      parts.push(searchDigest.filesLine);
      parts.push(`Top matches (${searchDigest.topHits.length}/${searchDigest.totalMatches}):\n${searchDigest.topHits.join('\n')}`);
      parts.push(`Recall full output: lucidsieve_vault_recall(ref_id="${refId}")`);
      return parts.join('\n');
    }
  }

  const testDigest = (lowerTool === 'bash' || lowerTool === 'shell' || lowerTool === 'run_command')
    ? distillTestOutput(lines, exitCode)
    : null;
  if (testDigest) {
    parts.push(testDigest.summaryLine);
    if (testDigest.failContextLines.length > 0) {
      parts.push(`Failures:\n${testDigest.failContextLines.join('\n')}`);
    }
    if (testDigest.headLines.length > 0) {
      parts.push(`Head:\n${testDigest.headLines.join('\n')}`);
    }
    if (testDigest.tailLines.length > 0) {
      parts.push(`Tail:\n${testDigest.tailLines.join('\n')}`);
    }
    parts.push(`Recall full output: lucidsieve_vault_recall(ref_id="${refId}")`);
    return parts.join('\n');
  }

  if (!isError) {
    const jsonDigest = distillJsonSummary(cleaned);
    if (jsonDigest) {
      parts.push(jsonDigest);
      parts.push(`Recall full output: lucidsieve_vault_recall(ref_id="${refId}")`);
      return parts.join('\n');
    }
  }

  const errorLines = exitCode === 0 ? [] : lines.filter(isFailureLine).slice(0, 10);
  if (errorLines.length > 0) {
    parts.push(`Key error lines:\n${errorLines.map((l) => '  ' + l.trim().slice(0, 160)).join('\n')}`);
  } else if (isError) {
    parts.push('Status: error output soft-trimmed (head & tail preserved below)');
  }

  const head = lines.slice(0, 12).map((l) => l.slice(0, 140));
  if (head.length > 0 && head.some((l) => l.trim().length > 0)) {
    parts.push(`Head:\n${head.join('\n')}`);
  }

  if (lines.length > 24) {
    parts.push(`... (${lines.length - 24} middle lines omitted) ...`);
    const tail = lines.slice(-12).map((l) => l.slice(0, 140));
    parts.push(`Tail:\n${tail.join('\n')}`);
  } else if (lines.length > 12) {
    const tail = lines.slice(12).map((l) => l.slice(0, 140));
    parts.push(`Tail:\n${tail.join('\n')}`);
  }

  parts.push(`Recall full output: lucidsieve_vault_recall(ref_id="${refId}")`);
  return parts.join('\n');
}
