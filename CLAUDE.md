# DevInsight AI

A CLI root-cause-analysis agent. The developer describes a bug in natural
language; the LLM decides which tools to call and in what order, gathers
evidence, and emits a Root Cause Analysis report.

Built to a written PRD as an interview/internship task. The author demos it live
and explains every design decision, so **readability and defensibility beat
cleverness**. Do not add abstraction layers, frameworks, or dependencies.

## Running it

```bash
npm install
node agent.js "C:/Users/saidu/Desktop/broken-demo" --issue "Login API returns 500"
```

`.env` is gitignored and must exist locally with a Groq key (free, no card:
https://console.groq.com/keys):

```
OPENAI_API_KEY=gsk_...
OPENAI_BASE_URL=https://api.groq.com/openai/v1
OPENAI_MODEL=llama-3.3-70b-versatile
```

`broken-demo/` lives on the Desktop, **outside this repo on purpose** — it is a
deliberately broken project used as a demo target (a `lodahs` typo in
`src/auth.js` plus an empty `JWT_SECRET`). A fresh clone will not have it.

## Layout

Six code files, matching PRD section 11. Do not consolidate or rename them.

| File | Owns |
|---|---|
| `agent.js` | The tool-calling loop, CLI args, the three input modes |
| `tools.js` | All 11 tools, the filesystem sandbox, output limits |
| `llm.js` | The only file that speaks HTTP to an LLM |
| `prompts/systemPrompt.js` | The agent's behaviour (a prompt, not an if-chain) |
| `utils/logger.js` | Everything printed to the screen |
| `utils/parser.js` | Everything written to disk or validated |

`logger.js` owns the screen; `parser.js` owns disk and data. Keep that line.

## Things that look like bugs but are deliberate

Verified by live testing. Reverting any of these breaks the agent:

- **`confidence: { type: ['integer', 'string'] }`** in `submitReport`. Looks
  sloppy; is load-bearing. The provider validates tool arguments server-side,
  *upstream of our code*, and the model regularly sends `"85"`. A strict
  `integer` turns a good report into a hard 400 before `parser.js` can coerce
  it. Permissive at the boundary, strict inside.
- **`const { x } = rawArgs ?? {}`** in every handler. Models send
  `arguments: null` for no-arg tools. A `= {}` parameter default does *not*
  catch this — it only applies to `undefined`.
- **`path.relative` rather than `startsWith`** in `resolveInside`.
  `startsWith` treats `C:\project-evil` as inside `C:\project`.
- **`parallel_tool_calls: false`** in `llm.js`. One tool per turn keeps the live
  reasoning trace legible, which is the demo.
- **The last step forces `submitReport`** via `tool_choice`, so the agent can
  never exhaust its budget with nothing to show.
- **Tool errors are returned to the model as `ERROR: ...` text, never thrown.**
  A missing file is a finding the agent should adapt to.
- **`readEnv` returns names and set/empty status, never values.** Secrets must
  not reach the inference API.
- **`runTests`/`runLint` use `execFile` with hardcoded argv.** The model
  supplies no part of the command line. Never interpolate model output into a
  shell string.
- **Local time, not UTC**, in report metadata and filenames (`parser.js`
  `formatTimestamp`). The author is in IST (UTC+05:30); a UTC stamp is
  unreadable to the person using the output.

## Known limitation

`runTests` executes the target project's own scripts, so an untrusted repo runs
arbitrary code. Reads are sandboxed; execution is not. Documented in the README.
Containerising tool execution is the real v2.

## Verifying changes

There is no test framework — a deliberate scope choice. Verify by hand:

```bash
node agent.js --help
node agent.js "C:/Users/saidu/Desktop/broken-demo" --issue "Login API returns 500"
node agent.js "C:/Users/saidu/Desktop/broken-demo" --issue "I think an env var is missing"
```

The two runs must produce **different tool sequences** (the first reproduces via
`runTests`; the second goes straight to `readEnv`). That divergence is the whole
point of the project — if both runs look identical, something is wrong.
