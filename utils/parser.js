/**
 * utils/parser.js - the trust boundary between the model's output and this
 * program's data.
 *
 * The agent finishes by calling the submitReport tool, so the report arrives as
 * schema-validated JSON rather than prose. "Schema-validated" is a contract,
 * not a guarantee, though: models still occasionally send evidence as one
 * newline-joined string, or confidence as "85%". Normalising here is what lets
 * logger.js be dumb rendering code with no defensive branches.
 *
 * This file also owns anything written to disk, which is the line that
 * separates it from logger.js (screen).
 */

import path from 'node:path';

/** Coerce whatever submitReport gave us into a report object we can render. */
export function normalizeReport(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('submitReport was called with no arguments.');
  }

  const text = (value, fallback = 'Not provided') => {
    const s = typeof value === 'string' ? value.trim() : '';
    return s || fallback;
  };

  // Models sometimes send an array as a single newline-joined string.
  let evidence = raw.evidence;
  if (typeof evidence === 'string') {
    evidence = evidence.split('\n');
  }
  if (!Array.isArray(evidence)) evidence = [];
  evidence = evidence
    .map((item) => String(item).trim().replace(/^[-*•✓✔]\s*/, ''))
    .filter(Boolean);

  if (evidence.length === 0) {
    evidence = ['(the agent reported no supporting evidence)'];
  }

  // "85%" or "85" or 85 all become 85; anything unusable becomes 50.
  const parsed = parseInt(String(raw.confidence).replace(/[^0-9-]/g, ''), 10);
  const confidence = Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : 50;

  const rootCause = text(raw.rootCause, '');
  if (!rootCause) {
    throw new Error('submitReport did not include a root cause.');
  }

  return {
    issue: text(raw.issue, '(not restated)'),
    evidence,
    rootCause,
    suggestedFix: text(raw.suggestedFix),
    confidence,
  };
}

/**
 * Last-resort fallback: the model ignored the tool and wrote prose anyway.
 * Deliberately forgiving, and deliberately the least important code here -
 * it runs at most once per session.
 */
export function parseFreeTextReport(content) {
  if (!content?.trim()) return null;

  const grab = (label) => {
    const re = new RegExp(`^[#*\\s]*${label}[:*\\s]*$([\\s\\S]*?)(?=^[#*\\s]*[A-Z][a-z]+ ?[A-Z]?[a-z]*[:*\\s]*$|\\z)`, 'im');
    const match = content.match(re);
    return match ? match[1].trim() : '';
  };

  const rootCause = grab('Root Cause') || grab('Cause');
  if (!rootCause) return null;

  const evidenceBlock = grab('Evidence');
  const evidence = evidenceBlock
    .split('\n')
    .map((l) => l.trim().replace(/^[-*•✓✔\d.)\s]+/, ''))
    .filter(Boolean);

  const confidenceMatch = content.match(/confidence[:*\s]*(\d{1,3})\s*%?/i);

  return normalizeReport({
    issue: grab('Issue') || '(recovered from an unstructured reply)',
    evidence,
    rootCause,
    suggestedFix: grab('Suggested Fix') || grab('Fix'),
    confidence: confidenceMatch ? confidenceMatch[1] : 50,
  });
}

/** The report as Markdown, for the reports/ folder. */
export function toMarkdown(report, meta = {}) {
  const lines = [
    '# DevInsight AI - Root Cause Analysis',
    '',
    '## Issue',
    '',
    report.issue,
    '',
    '## Evidence',
    '',
    ...report.evidence.map((e) => `- ${e}`),
    '',
    '## Root Cause',
    '',
    report.rootCause,
    '',
    '## Suggested Fix',
    '',
    report.suggestedFix,
    '',
    '## Confidence',
    '',
    `${report.confidence}%`,
    '',
    '---',
    '',
    '### Investigation metadata',
    '',
    // Provenance matters for a report you might reread next week: which model,
    // against which project, how much work it took.
    `- project: \`${meta.projectRoot ?? 'unknown'}\``,
    `- model: \`${meta.model ?? 'unknown'}\``,
    `- endpoint: \`${meta.baseUrl ?? 'unknown'}\``,
    `- tool calls used: ${meta.toolCalls ?? 'unknown'}`,
    `- steps: ${meta.steps ?? 'unknown'}`,
    `- generated: ${meta.timestamp ?? formatTimestamp()}`,
  ];

  if (meta.viaFallback) {
    lines.push('- note: recovered from an unstructured model reply');
  }

  // Always \n - mixed line endings in generated Markdown look sloppy in a diff.
  return lines.join('\n') + '\n';
}

/**
 * Format a timestamp in the machine's own timezone.
 *
 * A UTC timestamp is precise but not human-readable: a report generated at
 * 4:16pm in Hyderabad records "10:46Z", which nobody recognises as their own
 * afternoon. The local time is what makes a report legible a week later, so we
 * lead with it and keep the UTC offset for anyone comparing across timezones.
 */
export function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');

  const local =
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

  // getTimezoneOffset returns minutes *behind* UTC, so the sign is inverted.
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offset = `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;

  return `${local} (${offset})`;
}

/** A timestamped filename that is legal on Windows, using local time. */
export function reportFileName(projectRoot, date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  // NTFS forbids ':' in filenames, so the time is separated with dashes.
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const slug = path.basename(projectRoot).replace(/[^a-zA-Z0-9._-]/g, '_') || 'project';
  return `rca-${slug}-${stamp}.md`;
}
