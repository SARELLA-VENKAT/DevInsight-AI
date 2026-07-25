# DevInsight AI

**Intelligent Root Cause Analysis Agent**

A command-line AI agent that investigates a software project and explains *why*
it is broken. You describe the symptom in plain English; the agent decides for
itself which files to read, which searches to run and which commands to execute,
gathers evidence, and produces a Root Cause Analysis report.

The important part: **there is no hardcoded investigation workflow.** No `if
(issue.includes('500'))` anywhere in the codebase. The model is given a set of
tools and a set of rules, and it chooses the path. Ask it about two different
bugs and it will investigate them in two different orders.

---

## Quick start

```bash
git clone https://github.com/SARELLA-VENKAT/DevInsight-AI.git
cd DevInsight-AI

npm install                 # 1. dependencies (node_modules is gitignored)

cp .env.example .env        # 2. config  (Windows CMD:  copy .env.example .env)
                            #    then open .env and paste your API key

node agent.js . --issue "Are there any missing environment variables?"
```

Get a free API key at **https://console.groq.com/keys** — no credit card
required. Paste it into `.env`:

```env
OPENAI_API_KEY=gsk_your_actual_key_here
OPENAI_BASE_URL=https://api.groq.com/openai/v1
OPENAI_MODEL=llama-3.3-70b-versatile
```

### Troubleshooting

Both of these are expected on a fresh clone — neither is a bug:

| Error | Cause | Fix |
|---|---|---|
| `ERR_MODULE_NOT_FOUND: Cannot find package 'dotenv'` | `node_modules/` is gitignored, so a clone has no dependencies | `npm install` |
| `✗ OPENAI_API_KEY is not set` | `.env` is gitignored, so a clone has no config | `cp .env.example .env`, then add your key |
| `✗ 401 Invalid API Key` | The key is wrong, revoked, or truncated | Paste a fresh key. Groq keys are 56 characters and start `gsk_` |
| `✗ 429 ...` | Genuinely rate limited (free tier) | Wait a minute and retry |

`401` and `429` are different failures: `401` means the key is rejected, `429`
means the key is fine but you are sending too fast. Check the `code` field in
the response body rather than guessing.

**Each clone needs its own `.env`.** It is gitignored on purpose — that is what
stops your API key from being published — so copying the folder or cloning it
somewhere new means setting up `.env` again in that copy.

---

## Usage

Three input modes:

```bash
# 1. A local project
node agent.js ./my-project --issue "Login API returns 500"

# 2. A public GitHub repository (cloned automatically)
node agent.js https://github.com/user/project --issue "Build fails on Node 24"

# 3. Interactive — prompts you for the issue
node agent.js ./my-project
  Describe your issue: _
```

| Option | Meaning |
|---|---|
| `-i, --issue "text"` | Describe the problem. Omit it to be prompted. |
| `--max-steps N` | Tool-call budget. Default 12. |
| `--no-save` | Do not write a report to `reports/`. |
| `-h, --help` | Show usage. |

---

## How it works

```
        ┌──────────────────────────────────────────┐
        │  You describe the issue                  │
        └────────────────────┬─────────────────────┘
                             ▼
        ┌──────────────────────────────────────────┐
        │  LLM reasons about what it needs to know │
        └────────────────────┬─────────────────────┘
                             ▼
        ┌──────────────────────────────────────────┐
        │  It picks a tool  →  we execute it       │
        │  (readFile, searchCode, runTests, ...)   │
        └────────────────────┬─────────────────────┘
                             ▼
        ┌──────────────────────────────────────────┐
        │  Result goes back into the conversation  │
        └────────────────────┬─────────────────────┘
                             │
              enough evidence?│
               no ──── loop ──┘
               yes
                ▼
        ┌──────────────────────────────────────────┐
        │  submitReport  →  RCA report + reports/  │
        └──────────────────────────────────────────┘
```

The entire agent is one loop in [`agent.js`](agent.js). Everything else exists to
serve it.

### The five invariants of the loop

These are the things that are easy to get wrong and painful to debug:

1. **The assistant message is appended verbatim**, `tool_calls` and all, *before*
   any tool result. Rebuilding or trimming it is the most common cause of a
   `400 invalid_request` from the chat completions API.
2. **Every `tool_call_id` receives exactly one `role: "tool"` reply** — including
   when the tool threw, and including `submitReport`. Miss one and the next
   request is rejected.
3. **Tool errors are returned to the model as text**, never thrown. A missing
   file is a *finding*; the agent reads `ERROR: ...` and tries another angle.
4. **`--max-steps` is a hard cap**, and on the final step `tool_choice` *forces*
   `submitReport`. The agent cannot run away, and cannot finish empty-handed.
5. **The report comes from tool arguments**, never scraped from prose.

### Two bugs worth knowing about (both found by testing)

**Tool arguments may be `null`.** When a tool takes no parameters, the model
sometimes sends `arguments: null` rather than `{}`. `= {}` as a parameter default
does *not* help — that only applies to `undefined`. Every handler normalises with
`rawArgs ?? {}` instead.

**The provider validates tool arguments server-side, before your code runs.**
`confidence` was originally declared `type: "integer"`. The model sent `"85"` as a
string, and the API rejected the entire call with a `400` — so `parser.js`, which
was written specifically to coerce that, never got the chance to run. The schema
now accepts `["integer", "string"]` and the coercion happens where it always did.

The lesson generalises: a schema is a *negotiation* with the model, not a
contract you impose on it. Be permissive at the boundary and strict inside. The
loop also catches `400`s and feeds the complaint back to the model so it can
correct itself instead of losing the whole investigation.

### Why the agent finishes with a tool call

`submitReport` is a *terminal tool*: calling it ends the loop. This is better
than parsing the report out of free text for four reasons:

- Tool arguments are schema-validated JSON. Prose is not.
- Termination becomes an **event** rather than an inference. "The model stopped
  calling tools" is also what a confused model looks like.
- `confidence` arrives as a real integer, not `"about 85%"`.
- It is **forceable**. There is no equivalent lever for prose.

[`utils/parser.js`](utils/parser.js) still normalises the result, because
"schema-validated" is a contract rather than a guarantee — models occasionally
send `evidence` as one newline-joined string. A free-text fallback exists for the
case where the model ignores the tool entirely.

---

## Project structure

```
├── agent.js                 entry point, input modes, and the agentic loop
├── tools.js                 all 11 tools + the sandbox + output limits
├── llm.js                   the only file that knows we speak HTTP to an LLM
├── prompts/systemPrompt.js  the agent's operating rules
├── utils/logger.js          everything printed to the screen
├── utils/parser.js          everything written to disk or validated
└── reports/                 generated RCA reports
```

The line that separates the two utils: **`logger.js` owns the screen;
`parser.js` owns disk and data.**

### The tools

`tools.js` is built around a single `TOOLS` array. The JSON schemas the model
sees and the functions we actually run are generated from that same array, so
they cannot drift apart:

```js
export const toolSchemas  = TOOLS.map(...)           // what the model sees
export const toolHandlers = new Map(TOOLS.map(...))  // what we execute
```

| Tool | Purpose |
|---|---|
| `listFiles` | Understand the project layout |
| `readFile` | Read a file, returned as numbered lines so evidence can cite `file:line` |
| `searchCode` | Find where a symbol or config key is used |
| `searchLogs` | Find stack traces and error messages |
| `readPackageJson` | Check declared dependencies and available scripts |
| `readEnv` | Detect missing or empty configuration |
| `getRecentGitHistory` | Find the commit that introduced a recent bug |
| `runTests` | Run `npm test` — a real failure is the strongest evidence there is |
| `runLint` | Run `npm run lint` |
| `cloneRepository` | Fetch a public repository to analyse |
| `submitReport` | Terminal tool: submit the finished RCA |

---

## Security

This tool reads a project's source and runs its commands, so the boundaries are
worth stating precisely.

**What is protected:**

- **Filesystem sandbox.** Every path-taking tool resolves through one
  `resolveInside()` function. It blocks `../` traversal, Windows-absolute paths
  (`C:\...`, other drives), null bytes, and symlinks that escape the root. It
  compares with `path.relative` rather than `startsWith`, because `startsWith`
  wrongly treats `C:\project-evil` as inside `C:\project`.
- **Secrets are never sent to the API.** `readEnv` returns variable *names* and
  whether each is set — `JWT_SECRET = <EMPTY - likely relevant>` — never values.
  Whether a variable is set is almost always the root cause; its value never is.
- **No command injection.** `runTests`/`runLint` use `execFile` with a
  **hardcoded argv array**. The model supplies zero characters of the command
  line. There is no shell string to inject into.
- **Bounded execution.** 60-second timeout with `SIGKILL`, so a watch-mode test
  runner cannot hang the agent. Output is capped and truncation is announced.
- **Clone allowlist.** Only `https://` URLs on `github.com`, `gitlab.com` or
  `bitbucket.org`, cloned shallowly into a directory we choose.

**⚠️ What is NOT protected — read this:**

> `runTests` executes whatever the target project's `package.json` says. If you
> point DevInsight AI at an untrusted repository, you are running that
> repository's code on your machine. Filesystem *reads* are sandboxed; process
> *execution* is not.
>
> **Only analyse repositories you trust, or run this inside a container or VM.**

A production version would execute tools inside a disposable container with no
network access and no host mounts. That is the honest next step, and it is out of
scope for v1.

---

## Context window discipline

Every turn appends to the message array, so unbounded tool output is the fastest
way to break an agent. `tools.js` opens with a single `LIMITS` table — 200 lines
or 8 000 characters per file read, 40 search matches, 4 000 characters of process
output, and so on.

The important detail: **truncation is always announced.**

```
[truncated: showing lines 1-200 of 1,842. Call readFile again with startLine: 201]
```

A silent cut makes the model confidently wrong about what a file contains. An
announced one makes it ask for the rest.

---

## Why Groq when the PRD says OpenAI?

The PRD specifies the OpenAI API, and this project uses the **official `openai`
npm package** exactly as written. Only the endpoint differs.

OpenAI discontinued its free API trial credits in 2025 — there is no free tier,
and a ChatGPT subscription grants zero API credit (they are separate billing
systems). Groq serves an **OpenAI-compatible** endpoint on a free tier, so the
same SDK and the same function-calling code work unchanged.

That is the whole reason [`llm.js`](llm.js) exists as its own file:

```env
OPENAI_API_KEY=gsk_...
OPENAI_BASE_URL=https://api.groq.com/openai/v1
OPENAI_MODEL=llama-3.3-70b-versatile
```

Switching to real OpenAI is deleting one line from `.env`:

```env
OPENAI_API_KEY=sk-...
OPENAI_MODEL=gpt-4o-mini
```

**Zero code changes.** Provider choice is configuration, not architecture.

---

## Trying it on a real bug

Create a deliberately broken project outside this repository:

```
broken-demo/
├── package.json      declares "lodash"
├── src/auth.js       requires 'lodahs'  ← typo
├── test.js           imports src/auth.js
├── logs/app.log      contains the 500 traces
└── .env              JWT_SECRET=        ← empty
```

```bash
node agent.js ../broken-demo --issue "Login API returns 500"
```

There are **two** plausible faults here — a misspelt dependency and an empty
`JWT_SECRET` — so the agent has to work out which one actually fires.

Now ask about the *same project* two different ways. These are real runs:

```bash
node agent.js ../broken-demo --issue "Login API returns 500"
```
```
listFiles → readPackageJson → runTests → searchCode → readFile → submitReport
7 tool calls, 34s  ·  found the lodahs typo  ·  80% confidence
```

```bash
node agent.js ../broken-demo --issue "Is my auth config right? I think an env var is missing."
```
```
readEnv → readPackageJson → searchCode → submitReport
4 tool calls, 3.3s  ·  found the empty JWT_SECRET  ·  90% confidence
```

The first run executed the test suite, because "returns 500" implies a crash worth
reproducing. The second went straight to `readEnv` and **never ran the tests at
all**, because the developer's phrasing pointed at configuration.

Same codebase, same tools, two different investigations. **Nothing in the code
chose either path** — that is the entire point of the project, made visible.

---

## Tech stack

- **Node.js** ≥ 20 (developed on 24), ES2022, ESM. No build step.
- **Dependencies: 3** — `openai`, `simple-git`, `dotenv`. Terminal colour uses
  Node's built-in `util.styleText`, so there is no `chalk`.

## Future work

Automatic fix suggestions and patch generation · GitHub PR creation · container
sandboxing for tool execution · embedding-based code search instead of substring
matching · a `--json` output mode for CI · a VS Code extension.

---

Author: **Sarella Venkat** · Licence: MIT
