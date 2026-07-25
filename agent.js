#!/usr/bin/env node
/**
 * agent.js - DevInsight AI entry point.
 *
 * The whole agent is one loop: ask the model what it wants to do, run whatever
 * tool it asked for, hand the result back, repeat until it submits a report.
 * Everything else in this project exists to serve runAgent() below.
 *
 * Notably, there is no code anywhere that decides which tool to use for which
 * kind of bug. That decision is the model's, every time.
 *
 * Usage:
 *   node agent.js ./my-project --issue "Login API returns 500"
 *   node agent.js https://github.com/user/project
 *   node agent.js                       (interactive)
 */

import 'dotenv/config';

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

import { createClient, chat, MODEL, BASE_URL } from './llm.js';
import { toolSchemas, toolHandlers } from './tools.js';
import { buildSystemPrompt } from './prompts/systemPrompt.js';
import * as logger from './utils/logger.js';
import { normalizeReport, parseFreeTextReport, toMarkdown, reportFileName, formatTimestamp } from './utils/parser.js';

const DEFAULT_MAX_STEPS = 12;

// A backstop against a buggy tool flooding the conversation. Individual tools
// truncate their own output; this catches anything that slips through.
const MAX_TOOL_RESULT_CHARS = 12_000;

// --- command line ----------------------------------------------------------

function parseArgs(argv) {
  const args = { target: null, issue: null, maxSteps: DEFAULT_MAX_STEPS, save: true, help: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--issue' || arg === '-i') args.issue = argv[++i] ?? null;
    else if (arg === '--max-steps') args.maxSteps = Number(argv[++i]) || DEFAULT_MAX_STEPS;
    else if (arg === '--no-save') args.save = false;
    else if (!arg.startsWith('-') && args.target === null) args.target = arg;
  }
  return args;
}

function showHelp() {
  console.log(`
DevInsight AI - Intelligent Root Cause Analysis Agent

USAGE
  node agent.js [target] [options]

TARGET
  ./path/to/project        analyse a local project
  https://github.com/u/r   clone and analyse a public repository
  (omitted)                analyse the current directory

OPTIONS
  -i, --issue "text"       describe the problem (otherwise you are prompted)
      --max-steps N        tool-call budget (default ${DEFAULT_MAX_STEPS})
      --no-save            do not write a report file to reports/
  -h, --help               show this help

EXAMPLES
  node agent.js . --issue "npm test fails with MODULE_NOT_FOUND"
  node agent.js ./api --issue "Login endpoint returns 500"
  node agent.js https://github.com/sindresorhus/slugify

SETUP
  Copy .env.example to .env and add an API key.
  Free keys, no credit card: https://console.groq.com/keys
`);
}

const isRepoUrl = (s) => /^https?:\/\//i.test(s ?? '');

/**
 * Resolve the three input modes from the PRD into a project root.
 *
 * A URL given on the command line is cloned here rather than by the model,
 * because there is nothing to reason about. If the user pastes a URL into the
 * interactive prompt instead, the model recognises it and calls the same
 * cloneRepository tool - one implementation, two entry points.
 */
async function resolveTarget(target) {
  if (isRepoUrl(target)) {
    logger.info(`cloning ${target} ...`);
    const message = await toolHandlers.get('cloneRepository')({ url: target }, {});
    const match = message.match(/into (.+)$/m);
    const root = match ? path.resolve(match[1].trim()) : null;
    if (!root) throw new Error('Clone succeeded but the destination could not be determined.');
    logger.success(`cloned to ${root}`);
    return root;
  }

  const root = path.resolve(target || process.cwd());
  if (!fs.existsSync(root)) {
    throw new Error(`Path not found: ${root}`);
  }
  if (!fs.statSync(root).isDirectory()) {
    throw new Error(`Not a directory: ${root}`);
  }
  return root;
}

async function askIssue() {
  const rl = readline.createInterface({ input, output });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const answer = (await rl.question('  Describe your issue: ')).trim();
      if (answer) return answer;
      logger.warn('Please describe the problem you are seeing.');
    }
    throw new Error('No issue description provided.');
  } finally {
    rl.close();
  }
}

// --- the agentic loop ------------------------------------------------------

async function runAgent({ issue, ctx, client, maxSteps }) {
  const messages = [
    { role: 'system', content: buildSystemPrompt(ctx) },
    { role: 'user', content: `Issue reported by the developer:\n${issue}` },
  ];

  let toolCallCount = 0;
  let nudged = false;

  for (let step = 1; step <= maxSteps; step++) {
    logger.step(step, maxSteps);

    // On the final step we stop asking nicely and require a report, so the
    // agent can never run out of budget with nothing to show.
    const forcing = step === maxSteps;
    if (forcing) logger.info('final step - requiring a report now');

    let message;
    try {
      message = await chat({
        client,
        messages,
        tools: toolSchemas,
        toolChoice: forcing ? { type: 'function', function: { name: 'submitReport' } } : 'auto',
      });
    } catch (err) {
      // The provider validates tool arguments against our schemas server-side,
      // so a malformed tool call is rejected before we ever see it. Feeding the
      // complaint back as a user message lets the model correct itself instead
      // of losing the whole investigation.
      if (err.status === 400 && step < maxSteps) {
        logger.warn(`provider rejected the call: ${err.message.slice(0, 120)}`);
        messages.push({
          role: 'user',
          content: `Your last tool call was rejected: ${err.message}\nFix the arguments and try again.`,
        });
        continue;
      }
      throw err;
    }

    // The assistant message must be pushed verbatim, tool_calls and all, before
    // any tool result. Rebuilding or trimming it is the single most common cause
    // of a 400 from the chat completions API.
    messages.push(message);
    logger.thinking(message.content);

    const calls = message.tool_calls ?? [];

    // Case A: the model replied with prose instead of calling a tool.
    if (calls.length === 0) {
      if (!nudged) {
        nudged = true;
        messages.push({
          role: 'user',
          content:
            'Continue the investigation by calling a tool, or call submitReport if you already have enough evidence.',
        });
        continue;
      }
      const recovered = parseFreeTextReport(message.content);
      if (recovered) return { report: recovered, steps: step, toolCallCount, viaFallback: true };
      throw new Error('The model stopped without producing a report.');
    }

    // Case B: the model requested one or more tools.
    let finished = null;

    for (const call of calls) {
      const name = call.function?.name;
      let result;

      try {
        // A model may send arguments as null, "", or "null" when a tool takes
        // no parameters - all of which must degrade to an empty object rather
        // than crashing the handler.
        const parsed = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
        const args = parsed && typeof parsed === 'object' ? parsed : {};
        logger.toolCall(name, args);
        toolCallCount++;

        if (name === 'submitReport') {
          finished = normalizeReport(args);
          result = 'Report accepted. Investigation complete.';
        } else {
          const handler = toolHandlers.get(name);
          if (!handler) throw new Error(`Unknown tool "${name}".`);

          const started = performance.now();
          const raw = await handler(args, ctx);
          result = String(raw).slice(0, MAX_TOOL_RESULT_CHARS);
          logger.toolResult(name, performance.now() - started, result.length);
        }
      } catch (err) {
        // A tool error is evidence, not a crash. The model reads it and adapts.
        result = `ERROR: ${err.message}`;
        logger.warn(`${name}: ${err.message}`);
      }

      // Every tool_call_id must receive exactly one tool message - including on
      // error, and including submitReport. Push first, return afterwards.
      messages.push({ role: 'tool', tool_call_id: call.id, content: result });
    }

    if (finished) return { report: finished, steps: step, toolCallCount, viaFallback: false };
  }

  throw new Error(`Reached the ${maxSteps}-step limit without a report.`);
}

// --- main ------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    showHelp();
    return;
  }

  const projectRoot = await resolveTarget(args.target);
  const ctx = {
    projectRoot,
    isGitRepo: fs.existsSync(path.join(projectRoot, '.git')),
  };

  logger.banner({ model: MODEL, baseUrl: BASE_URL, projectRoot });

  const issue = args.issue ?? (await askIssue());
  const client = createClient();

  const startedAt = performance.now();
  const { report, steps, toolCallCount, viaFallback } = await runAgent({
    issue,
    ctx,
    client,
    maxSteps: args.maxSteps,
  });
  const elapsed = ((performance.now() - startedAt) / 1000).toFixed(1);

  logger.report(report);
  logger.info(`${toolCallCount} tool call(s) across ${steps} step(s) in ${elapsed}s`);
  if (viaFallback) logger.warn('report recovered from an unstructured reply');

  if (args.save) {
    const dir = path.join(import.meta.dirname, 'reports');
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, reportFileName(ctx.projectRoot));
    await fsp.writeFile(
      file,
      toMarkdown(report, {
        projectRoot: ctx.projectRoot,
        model: MODEL,
        baseUrl: BASE_URL,
        toolCalls: toolCallCount,
        steps,
        viaFallback,
        timestamp: formatTimestamp(),
      }),
      'utf8'
    );
    logger.saved(path.relative(process.cwd(), file));
  }
}

main().catch((err) => {
  logger.error(err.message);
  process.exit(1);
});
