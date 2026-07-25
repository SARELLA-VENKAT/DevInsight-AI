/**
 * tools.js - everything the agent is able to do.
 *
 * One TOOLS array is the single source of truth: the JSON schemas the model
 * sees and the functions we actually execute are generated from the same list,
 * so they can never drift apart.
 *
 * Every handler has the signature `async (args, ctx) => string`. Returning a
 * string at this boundary keeps agent.js free of serialisation noise, because
 * the chat API requires tool results to be strings anyway.
 *
 * `ctx` is a single mutable object created by agent.js:
 *     { projectRoot, isGitRepo }
 * cloneRepository reassigns ctx.projectRoot - that is how a tool changes the
 * world without agent.js needing to special-case it.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { simpleGit } from 'simple-git';

const run = promisify(execFile);

// --- limits ----------------------------------------------------------------
// Every conversation turn appends to the message array, so unbounded tool
// output is the fastest way to blow the context window. One table, one place
// to point at when asked "how do you stop this from overflowing?".
const LIMITS = {
  fileLines: 200,
  fileChars: 8_000,
  fileBytes: 1_000_000,
  listEntries: 200,
  searchMatches: 40,
  lineChars: 240, // a minified bundle is one enormous line
  logLines: 80,
  procChars: 4_000,
  gitCommits: 20,
};

// Directories that are never worth reading and would swamp any search.
const DENY_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.cache', '.devinsight-cache', 'vendor', '__pycache__',
]);

const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json', '.py', '.go', '.rb',
  '.java', '.php', '.rs', '.c', '.h', '.cpp', '.cs', '.sh', '.yml', '.yaml',
  '.env', '.example', '.toml', '.ini', '.conf', '.md', '.html', '.css',
]);

// --- shared helpers --------------------------------------------------------

/**
 * The sandbox. Every filesystem tool resolves paths through this function -
 * no exceptions.
 *
 * We compare with path.relative rather than `abs.startsWith(root)` because
 * startsWith wrongly considers "C:\project-evil" to be inside "C:\project".
 * path.relative is also drive-aware: a Windows-absolute path on another drive
 * produces an absolute result, which the isAbsolute check rejects.
 */
function resolveInside(root, relPath = '.') {
  if (typeof relPath !== 'string') throw new Error('path must be a string');
  if (relPath.includes('\0')) throw new Error('null byte in path');

  const realRoot = fs.realpathSync.native(root);
  const abs = path.resolve(realRoot, relPath);
  const rel = path.relative(realRoot, abs);

  if (rel !== '' && (rel.startsWith('..') || path.isAbsolute(rel))) {
    throw new Error(`Access denied: "${relPath}" is outside the project root.`);
  }
  return abs;
}

/**
 * Second sandbox check, applied after we know the path exists: a symlink
 * planted inside a cloned repository could otherwise point anywhere on disk.
 */
async function assertRealPathInside(root, abs) {
  const realRoot = await fsp.realpath(root);
  const real = await fsp.realpath(abs);
  const rel = path.relative(realRoot, real);
  if (rel !== '' && (rel.startsWith('..') || path.isAbsolute(rel))) {
    throw new Error('Access denied: symlink points outside the project root.');
  }
  return real;
}

/**
 * Truncation is always announced. A silent cut makes the model confidently
 * wrong about what a file contains; an announced one makes it ask for more.
 */
function truncate(text, maxChars, hint = '') {
  if (text.length <= maxChars) return text;
  return (
    text.slice(0, maxChars) +
    `\n\n[truncated: showing ${maxChars} of ${text.length} characters${hint ? '. ' + hint : ''}]`
  );
}

/** Display paths with forward slashes so the model sees one consistent format. */
const toPosix = (p) => p.split(path.sep).join('/');

/** One recursive directory walker, shared by listFiles, searchCode and searchLogs. */
async function walk(dir, root, { maxDepth = 8, depth = 0, out = [], filter = null } = {}) {
  if (depth > maxDepth || out.length >= 5000) return out;

  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out; // unreadable directory is not fatal - skip it
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.env' && depth === 0 && entry.isDirectory()) {
      if (DENY_DIRS.has(entry.name)) continue;
    }
    if (entry.isDirectory()) {
      if (DENY_DIRS.has(entry.name)) continue;
      await walk(path.join(dir, entry.name), root, { maxDepth, depth: depth + 1, out, filter });
    } else if (entry.isFile()) {
      const abs = path.join(dir, entry.name);
      if (!filter || filter(abs)) out.push(abs);
    }
  }
  return out;
}

/** Read a text file, refusing binaries and oversized files. */
async function readTextFile(abs) {
  const stat = await fsp.stat(abs);
  if (!stat.isFile()) throw new Error('not a regular file');
  if (stat.size > LIMITS.fileBytes) {
    throw new Error(`file is ${Math.round(stat.size / 1024)} KB, too large to read (limit 1 MB)`);
  }
  const buffer = await fsp.readFile(abs);
  if (buffer.subarray(0, 1024).includes(0)) throw new Error('binary file, skipped');
  return buffer.toString('utf8');
}

// --- running project commands ----------------------------------------------

const isWindows = process.platform === 'win32';

/**
 * Run an npm script inside the project.
 *
 * Security: the argv array is always a hardcoded literal - the model supplies
 * zero characters of the command line, and we use execFile rather than exec so
 * there is no shell string to inject into.
 *
 * On Windows we invoke `node <path-to-npm-cli.js>` instead of `npm.cmd`.
 * Spawning a .cmd requires shell:true (Node blocked it in CVE-2024-27980),
 * and shell:true with an args array is deprecated in Node 24 because the args
 * are concatenated rather than escaped. Going straight to npm's JS entrypoint
 * sidesteps the shell completely - no deprecation, no injection surface.
 */
function npmCommand() {
  if (!isWindows) return { file: 'npm', prefix: [] };
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return fs.existsSync(npmCli)
    ? { file: process.execPath, prefix: [npmCli] }
    : { file: 'npm.cmd', prefix: [], needsShell: true };
}

async function npmRun(argv, cwd, label) {
  const { file, prefix, needsShell } = npmCommand();

  const options = {
    cwd,
    // Watch-mode test runners would otherwise hang the agent forever.
    timeout: 60_000,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    ...(needsShell ? { shell: true } : {}),
    // CI=1 nudges most runners out of watch mode; NO_COLOR strips ANSI escapes
    // that would otherwise be wasted context.
    env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
  };

  const format = (code, stdout, stderr) => {
    const body = [stdout, stderr].filter((s) => s?.trim()).join('\n').trim();
    const shown = body || '(the command produced no output)';
    // Test output is verbose and the failure summary is at the END, so when we
    // have to cut, keep the tail.
    const clipped =
      shown.length <= LIMITS.procChars
        ? shown
        : shown.slice(0, 1500) +
          `\n\n[... ${shown.length - LIMITS.procChars} characters omitted from the middle ...]\n\n` +
          shown.slice(-2500);
    const verdict = code === 0 ? 'succeeded' : `FAILED (exit code ${code})`;
    return `$ ${label}\n${verdict}\n\n${clipped}`;
  };

  try {
    const { stdout, stderr } = await run(file, [...prefix, ...argv], options);
    return format(0, stdout, stderr);
  } catch (err) {
    if (err.killed) {
      return `$ ${label}\nERROR: timed out after 60s. The command may be hanging, or a test runner may be in watch mode.`;
    }
    if (err.code === 'ENOENT') return `ERROR: npm was not found on PATH.`;
    // A non-zero exit is not a failure of the agent - it is the best evidence
    // it can possibly gather, so it is returned as a normal result.
    return format(err.code ?? -1, err.stdout ?? '', err.stderr ?? err.message);
  }
}

/**
 * Clone a public repository into a local cache directory.
 *
 * Security: only https:// URLs on an allowlisted host are accepted, and the
 * destination is always chosen by us - never by the caller.
 */
async function cloneRepository(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`"${url}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Only https:// repository URLs are allowed.');
  }
  const ALLOWED_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org'];
  if (!ALLOWED_HOSTS.includes(parsed.hostname)) {
    throw new Error(`Host "${parsed.hostname}" is not allowed. Allowed: ${ALLOWED_HOSTS.join(', ')}.`);
  }

  const repoName = path.basename(parsed.pathname, '.git').replace(/[^a-zA-Z0-9._-]/g, '_') || 'repo';
  const dest = path.resolve('.devinsight-cache', `${repoName}-${process.pid}`);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.rm(dest, { recursive: true, force: true });

  // Shallow: 50 commits is ample for getRecentGitHistory and clones in seconds.
  await simpleGit().clone(url, dest, ['--depth', '50', '--single-branch']);
  return dest;
}


// --- the tools -------------------------------------------------------------

const TOOLS = [
  {
    name: 'listFiles',
    description:
      'List files and folders in the project. Use this first to understand the project layout. ' +
      'node_modules, .git and build output are excluded automatically.',
    parameters: {
      type: 'object',
      properties: {
        subdir: { type: 'string', description: 'Optional subdirectory relative to the project root, e.g. "src".' },
        depth: { type: 'integer', description: 'How many folder levels deep to list. Default 3.' },
      },
      required: [],
    },
    async handler(rawArgs, ctx) {
      const { subdir, depth } = rawArgs ?? {};
      const target = subdir?.trim() || '.';
      const levels = Number(depth) > 0 ? Number(depth) : 3;
      const base = resolveInside(ctx.projectRoot, target);
      const files = await walk(base, ctx.projectRoot, { maxDepth: levels });

      if (files.length === 0) return `No files found under "${target}".`;

      const rel = files.map((f) => toPosix(path.relative(ctx.projectRoot, f))).sort();
      const shown = rel.slice(0, LIMITS.listEntries);
      const header = `${rel.length} file(s) under "${target}" (depth ${levels}):\n`;
      const note =
        rel.length > shown.length
          ? `\n\n[truncated: showing ${shown.length} of ${rel.length}. Narrow the search with subdir.]`
          : '';
      return header + shown.join('\n') + note;
    },
  },

  {
    name: 'readFile',
    description:
      'Read a text file from the project. Returns numbered lines so you can cite evidence as file:line. ' +
      'Long files are truncated - use startLine to page through them.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the project root, e.g. "src/auth.js".' },
        startLine: { type: 'integer', description: 'Optional 1-based line to start from. Default 1.' },
      },
      required: ['path'],
    },
    async handler(rawArgs, ctx) {
      const { path: relPath, startLine = 1 } = rawArgs ?? {};
      const abs = resolveInside(ctx.projectRoot, relPath);
      await assertRealPathInside(ctx.projectRoot, abs);

      const content = await readTextFile(abs);
      const allLines = content.split('\n');
      const from = Math.max(1, startLine);
      const slice = allLines.slice(from - 1, from - 1 + LIMITS.fileLines);

      if (slice.length === 0) {
        return `${relPath} has ${allLines.length} lines; startLine ${from} is past the end.`;
      }

      const numbered = slice
        .map((text, i) => `${String(from + i).padStart(5)} | ${text.slice(0, LIMITS.lineChars)}`)
        .join('\n');

      const lastShown = from + slice.length - 1;
      const more =
        lastShown < allLines.length
          ? `\n\n[truncated: showing lines ${from}-${lastShown} of ${allLines.length}. Call readFile again with startLine: ${lastShown + 1}]`
          : '';

      return `File: ${relPath} (${allLines.length} lines)\n\n` + truncate(numbered, LIMITS.fileChars) + more;
    },
  },

  {
    name: 'searchCode',
    description:
      'Search the project source code for a literal keyword, case-insensitive. ' +
      'Returns file:line: matching text. Use this to find where a symbol, function or config value is used.',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'Literal text to search for, e.g. "JWT_SECRET".' },
        ext: { type: 'string', description: 'Optional file extension filter, e.g. ".js".' },
      },
      required: ['keyword'],
    },
    async handler(rawArgs, ctx) {
      const { keyword, ext } = rawArgs ?? {};
      if (!keyword?.trim()) throw new Error('keyword is required');
      const needle = keyword.toLowerCase();

      const files = await walk(ctx.projectRoot, ctx.projectRoot, {
        filter: (f) => {
          const e = path.extname(f).toLowerCase();
          if (ext) return e === (ext.startsWith('.') ? ext : '.' + ext);
          return CODE_EXTENSIONS.has(e) || path.basename(f).startsWith('.env');
        },
      });

      const matches = [];
      for (const file of files) {
        if (matches.length >= LIMITS.searchMatches) break;
        let content;
        try {
          content = await readTextFile(file);
        } catch {
          continue;
        }
        const rel = toPosix(path.relative(ctx.projectRoot, file));
        content.split('\n').forEach((text, i) => {
          if (matches.length >= LIMITS.searchMatches) return;
          if (text.toLowerCase().includes(needle)) {
            matches.push(`${rel}:${i + 1}: ${text.trim().slice(0, LIMITS.lineChars)}`);
          }
        });
      }

      if (matches.length === 0) {
        return `No matches for "${keyword}" in ${files.length} source file(s). The symbol may be absent, misspelt, or in an excluded folder.`;
      }
      const note = matches.length >= LIMITS.searchMatches ? `\n\n[truncated at ${LIMITS.searchMatches} matches]` : '';
      return `${matches.length} match(es) for "${keyword}":\n\n` + matches.join('\n') + note;
    },
  },

  {
    name: 'searchLogs',
    description:
      'Search .log and .txt files in the project for a keyword. Use this to find stack traces and error messages. ' +
      'Returns the newest matching lines.',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'Text to look for, e.g. "ECONNREFUSED". Use "error" to see all errors.' },
      },
      required: ['keyword'],
    },
    async handler(rawArgs, ctx) {
      const { keyword } = rawArgs ?? {};
      if (!keyword?.trim()) throw new Error('keyword is required');
      const needle = keyword.toLowerCase();

      const files = await walk(ctx.projectRoot, ctx.projectRoot, {
        filter: (f) => ['.log', '.txt'].includes(path.extname(f).toLowerCase()) || f.includes(`${path.sep}logs${path.sep}`),
      });

      if (files.length === 0) return 'No log files (.log, .txt or logs/) found in this project.';

      const matches = [];
      for (const file of files) {
        let content;
        try {
          content = await readTextFile(file);
        } catch {
          continue;
        }
        const rel = toPosix(path.relative(ctx.projectRoot, file));
        content.split('\n').forEach((text, i) => {
          if (text.toLowerCase().includes(needle)) {
            matches.push(`${rel}:${i + 1}: ${text.trim().slice(0, LIMITS.lineChars)}`);
          }
        });
      }

      if (matches.length === 0) {
        return `Searched ${files.length} log file(s); no line contains "${keyword}".`;
      }
      // The newest lines are at the end of a log, and they are the useful ones.
      const shown = matches.slice(-LIMITS.logLines);
      const note = matches.length > shown.length ? `[showing the last ${shown.length} of ${matches.length} matches]\n\n` : '';
      return `${matches.length} matching log line(s) for "${keyword}":\n\n` + note + shown.join('\n');
    },
  },

  {
    name: 'readPackageJson',
    description:
      'Read and summarise package.json: name, version, scripts, dependencies and devDependencies. ' +
      'Use this to check whether a package is actually declared, and which test/lint scripts exist.',
    parameters: { type: 'object', properties: {}, required: [] },
    async handler(_args, ctx) {
      const abs = resolveInside(ctx.projectRoot, 'package.json');
      let pkg;
      try {
        pkg = JSON.parse(await readTextFile(abs));
      } catch (err) {
        if (err.code === 'ENOENT') return 'No package.json found - this may not be a Node.js project.';
        throw new Error(`package.json could not be parsed: ${err.message}`);
      }

      const list = (obj) =>
        obj && Object.keys(obj).length
          ? Object.entries(obj).map(([k, v]) => `  ${k}: ${v}`).join('\n')
          : '  (none)';

      return [
        `name: ${pkg.name ?? '(unnamed)'}`,
        `version: ${pkg.version ?? '(none)'}`,
        `type: ${pkg.type ?? 'commonjs'}`,
        `engines: ${pkg.engines ? JSON.stringify(pkg.engines) : '(unspecified)'}`,
        '',
        'scripts:',
        list(pkg.scripts),
        '',
        'dependencies:',
        list(pkg.dependencies),
        '',
        'devDependencies:',
        list(pkg.devDependencies),
      ].join('\n');
    },
  },

  {
    name: 'readEnv',
    description:
      'List the environment variables defined in the project .env file. ' +
      'Returns variable NAMES and whether each has a value - never the secret values themselves. ' +
      'Use this to detect missing or empty configuration.',
    parameters: { type: 'object', properties: {}, required: [] },
    async handler(_args, ctx) {
      const candidates = ['.env', '.env.local', '.env.example'];
      const found = [];

      for (const name of candidates) {
        let content;
        try {
          content = await readTextFile(resolveInside(ctx.projectRoot, name));
        } catch {
          continue;
        }

        const vars = [];
        for (const raw of content.split('\n')) {
          const trimmed = raw.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eq = trimmed.indexOf('=');
          if (eq === -1) continue;
          const key = trimmed.slice(0, eq).trim();
          const value = trimmed.slice(eq + 1).trim();
          // Values are deliberately never returned. The secret is never the
          // root cause; whether it is *set* almost always is.
          vars.push(`  ${key} = ${value ? `<set, ${value.length} chars>` : '<EMPTY - likely relevant>'}`);
        }
        found.push(`${name} (${vars.length} variable(s)):\n` + (vars.join('\n') || '  (no variables)'));
      }

      if (found.length === 0) {
        return 'No .env, .env.local or .env.example file found in the project root.';
      }
      return found.join('\n\n') + '\n\n[values are redacted by design - only names and set/empty status are reported]';
    },
  },

  {
    name: 'getRecentGitHistory',
    description:
      'Show recent commits: hash, date, author, subject and the files each one touched. ' +
      'Use this when a bug is recent - the commit that introduced it is often the answer.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'How many commits to show. Default 10, maximum 20.' },
      },
      required: [],
    },
    async handler(rawArgs, ctx) {
      const { limit = 10 } = rawArgs ?? {};
      if (!ctx.isGitRepo) {
        return 'This project is not a git repository, so there is no commit history to inspect.';
      }
      const count = Math.min(Math.max(1, limit), LIMITS.gitCommits);
      const git = simpleGit(ctx.projectRoot);

      const log = await git.log({ maxCount: count });
      if (log.all.length === 0) return 'The repository has no commits yet.';

      const parts = [];
      for (const c of log.all) {
        let files = '';
        try {
          const stat = await git.raw(['show', '--stat', '--format=', '--name-only', c.hash]);
          const names = stat.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 8);
          files = names.length ? '\n    files: ' + names.join(', ') : '';
        } catch {
          // A shallow clone may not have the parent commit; the message alone is still useful.
        }
        parts.push(`${c.hash.slice(0, 8)}  ${c.date.slice(0, 10)}  ${c.author_name}\n    ${c.message}${files}`);
      }
      return `${log.all.length} most recent commit(s):\n\n` + parts.join('\n\n');
    },
  },

  {
    name: 'runTests',
    description:
      'Run the project test suite with "npm test" and return the exit code and output. ' +
      'A failing test is the strongest evidence available - the error message usually names the real problem.',
    parameters: { type: 'object', properties: {}, required: [] },
    async handler(_args, ctx) {
      return npmRun(['test'], ctx.projectRoot, 'npm test');
    },
  },

  {
    name: 'runLint',
    description:
      'Run "npm run lint" (ESLint or whatever the project configures) and return the output. ' +
      'Use this to find undefined variables, unused imports and other static problems.',
    parameters: { type: 'object', properties: {}, required: [] },
    async handler(_args, ctx) {
      return npmRun(['run', 'lint', '--if-present'], ctx.projectRoot, 'npm run lint');
    },
  },

  {
    name: 'cloneRepository',
    description:
      'Clone a public GitHub or GitLab repository so it can be investigated. ' +
      'Only call this if the user gave a repository URL rather than a local path.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public https:// repository URL.' },
      },
      required: ['url'],
    },
    async handler(rawArgs, ctx) {
      const { url } = rawArgs ?? {};
      const dest = await cloneRepository(url);
      // Reassigning the context is how a tool changes the world without
      // agent.js needing to special-case it.
      ctx.projectRoot = dest;
      ctx.isGitRepo = true;

      const files = await walk(dest, dest, { maxDepth: 3 });
      return (
        `Cloned ${url}\ninto ${toPosix(dest)}\n\n` +
        `${files.length} file(s) found. The project root is now the clone; ` +
        `all other tools operate inside it.`
      );
    },
  },

  {
    name: 'submitReport',
    description:
      'Submit the finished Root Cause Analysis. Call this ONLY when your evidence supports a specific, ' +
      'actionable cause. This is the only way to complete the investigation.',
    parameters: {
      type: 'object',
      properties: {
        issue: { type: 'string', description: 'The problem being investigated, restated in one line.' },
        evidence: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Each item is ONE fact you observed through a tool, with its source. ' +
            'Example: "src/auth.js:12 - reads process.env.JWT_SECRET". Do not include guesses.',
        },
        rootCause: { type: 'string', description: 'The specific underlying cause, and why the evidence supports it.' },
        suggestedFix: { type: 'string', description: 'Concrete steps a developer should take, including exact values or commands.' },
        // Deliberately accepts a string as well as a number. The provider
        // validates tool arguments against this schema server-side and rejects
        // the call outright on a mismatch - which happens upstream of our own
        // code, so a strict "integer" here turns a good report into a hard 400.
        // parser.js coerces "85", "85%" and 85 to the same integer.
        confidence: {
          type: ['integer', 'string'],
          description: 'A whole number from 0 to 100. See the confidence scale in your instructions.',
        },
      },
      required: ['issue', 'evidence', 'rootCause', 'suggestedFix', 'confidence'],
    },
    // agent.js intercepts this call to end the loop; the handler exists so the
    // tool is never "missing" from the dispatch map.
    async handler() {
      return 'Report accepted. Investigation complete.';
    },
  },
];


export const toolSchemas = TOOLS.map(({ name, description, parameters }) => ({
  type: 'function',
  function: { name, description, parameters },
}));

export const toolHandlers = new Map(TOOLS.map((t) => [t.name, t.handler]));

export { LIMITS, resolveInside };
