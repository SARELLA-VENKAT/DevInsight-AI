/**
 * utils/logger.js - everything DevInsight AI prints to the screen.
 *
 * The live reasoning trace is the product. An interviewer (or a developer)
 * should be able to watch the agent decide what to look at next, so every tool
 * call, its arguments and its timing are printed as they happen.
 *
 * Colour comes from node:util styleText, built into Node 20.12+ - no chalk,
 * no dependency. Colour is skipped when output is piped or NO_COLOR is set,
 * so redirecting to a file produces clean text.
 */

import { styleText } from 'node:util';

const WIDTH = 74;
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

const paint = (styles, text) => (useColor ? styleText(styles, text) : text);

/** Word-wrap plain text to a column width. */
function wrap(text, width) {
  const lines = [];
  for (const paragraph of String(text ?? '').split('\n')) {
    if (paragraph.trim() === '') {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of paragraph.split(/\s+/)) {
      if (current === '') {
        current = word;
      } else if (current.length + 1 + word.length <= width) {
        current += ' ' + word;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current !== '') lines.push(current);
  }
  return lines;
}

// --- report box drawing ----------------------------------------------------

const line = (char) => char.repeat(WIDTH - 2);
const top = () => '┌' + line('─') + '┐';
const mid = () => '├' + line('─') + '┤';
const bottom = () => '└' + line('─') + '┘';

// Colour codes take up no screen columns, so they must not count towards
// padding - otherwise every coloured row makes the box border ragged.
const visibleLength = (text) => text.replace(/\[[0-9;]*m/g, '').length;

/** One boxed row, padded to the box width. */
function row(text = '', styles = null) {
  const content = ' ' + text;
  const pad = ' '.repeat(Math.max(0, WIDTH - 2 - visibleLength(content)));
  return '│' + (styles ? paint(styles, content) + pad : content + pad) + '│';
}

function section(title, body, bodyStyles = null) {
  const out = [mid(), row(title.toUpperCase(), ['bold'])];
  for (const l of wrap(body, WIDTH - 4)) out.push(row(l, bodyStyles));
  return out;
}

/** Confidence as a number and a colour-graded bar - readable from the back of a room. */
function confidenceBar(percent) {
  const cells = 20;
  const filled = Math.round((percent / 100) * cells);
  const bar = '█'.repeat(filled) + '░'.repeat(cells - filled);
  const color = percent >= 80 ? 'green' : percent >= 50 ? 'yellow' : 'red';
  return paint([color], `${bar}  ${percent}%`);
}

// --- public API ------------------------------------------------------------

export function banner({ model, baseUrl, projectRoot }) {
  console.log('');
  console.log(paint(['cyan', 'bold'], '  DEVINSIGHT AI') + paint(['dim'], '  ·  Root Cause Analysis Agent'));
  console.log(paint(['dim'], `  model    ${model}`));
  console.log(paint(['dim'], `  endpoint ${baseUrl}`));
  console.log(paint(['dim'], `  project  ${projectRoot}`));
  console.log('');
}

export function step(n, max) {
  const label = ` step ${n}/${max} `;
  console.log('\n' + paint(['dim'], '─'.repeat(3) + label + '─'.repeat(Math.max(0, WIDTH - 3 - label.length))));
}

/** The model's own words between tool calls - this is the "reasoning" on show. */
export function thinking(text) {
  if (!text?.trim()) return;
  for (const l of wrap(text.trim(), WIDTH - 4)) {
    console.log(paint(['dim', 'italic'], '  ' + l));
  }
}

export function toolCall(name, args) {
  const shown = JSON.stringify(args ?? {});
  const compact = shown.length > 90 ? shown.slice(0, 87) + '...' : shown;
  console.log(paint(['cyan'], '  → ' + name) + paint(['dim'], ' ' + compact));
}

export function toolResult(name, ms, bytes) {
  console.log(paint(['dim'], `    ← ${bytes} chars in ${Math.round(ms)} ms`));
}

export const info = (msg) => console.log(paint(['dim'], '  ' + msg));
export const warn = (msg) => console.log(paint(['yellow'], '  ! ' + msg));
export const error = (msg) => console.error(paint(['red', 'bold'], '  ✗ ' + msg));
export const success = (msg) => console.log(paint(['green'], '  ✓ ' + msg));

/** The Root Cause Analysis report, in the format required by the PRD. */
export function report(r) {
  const out = [];

  out.push('');
  out.push(top());
  out.push(row('DEVINSIGHT AI', ['cyan', 'bold']));
  out.push(row('Root Cause Analysis Report', ['dim']));

  out.push(...section('Issue', r.issue));

  out.push(mid());
  out.push(row('EVIDENCE', ['bold']));
  for (const item of r.evidence) {
    const lines = wrap(item, WIDTH - 6);
    out.push(row(paint(['green'], '✓ ') + lines[0]));
    for (const cont of lines.slice(1)) out.push(row('  ' + cont));
  }

  out.push(...section('Root Cause', r.rootCause));
  out.push(...section('Suggested Fix', r.suggestedFix));

  out.push(mid());
  out.push(row('CONFIDENCE', ['bold']));
  out.push(row(confidenceBar(r.confidence)));

  out.push(bottom());
  out.push('');

  console.log(out.join('\n'));
}

export function saved(filePath) {
  console.log(paint(['dim'], '  report saved to ') + filePath + '\n');
}
