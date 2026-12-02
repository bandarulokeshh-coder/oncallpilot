# OnCallPilot

**An AI on-call engineer you can actually trust: it investigates a production incident, asks a human before it touches anything, rolls back the bad deploy, verifies recovery and writes the postmortem. The backend is 12 plain JavaScript methods, and Graftcode turns them into MCP tools.**

**Track: PS11 – AI Agents & MCP** · Built for *Build with GraftCode* · #BuildWithGraftCode

---

## The problem

At 3 a.m., on-call engineers lose most of an incident to *finding* the cause: jumping between dashboards, log tools and deploy histories to answer one question, "what changed?" AI agents can do that legwork in seconds. Two things hold teams back:

1. **Plumbing.** Giving an agent safe access to internal tools usually means writing an MCP server, hand-maintaining JSON tool schemas and keeping them in sync with the code.
2. **Trust.** Nobody wants an autonomous agent rolling back production on a hunch.

OnCallPilot solves both. The investigation tools are ordinary functions, and the dangerous ones sit behind a human-only approval gate with a full audit trail.

## Architecture

```mermaid
flowchart LR
    A["AI Agent<br/>(Cursor / Claude / any MCP client)"] -- "MCP over HTTP<br/>tools/list, tools/call" --> G["Graftcode Gateway (gg)<br/>/mcp  ·  Vision"]
    G -- "calls public static methods" --> M["OnCallPilot class<br/>index.js (12 methods)"]
    M --> S[("JSON state<br/>data/*.json")]
    H["Human on-call<br/>node scripts/approve.js"] -- "only path to approved" --> S
    M -. "audit entry per call" .-> S
    D["Static dashboard<br/>(reads the JSON)"] -.-> S
```

## How Graftcode is used

**There is no MCP server, no tool schema, no REST route, no controller and no wrapper anywhere in this repository.** `index.js` is one class of public static methods with JSDoc. That is the entire integration surface.

`gg` reads `package.json`, finds the exported `OnCallPilot` class, and:

- serves **MCP at `/mcp`**: every public static method becomes a tool, with name, typed parameters and description taken from the code and JSDoc;
- serves **Graftcode Vision** with a "Try it out" button for every method, which is a handy way to test before connecting an agent.

What that saved: the MCP server and transport, 12 hand-written JSON tool schemas, request validation and routing, and the glue to keep them in sync. When a method's signature or JSDoc changes, the tool changes with it, because the code is the schema. The repo even enforces this: a test fails if any source file contains MCP or HTTP server code.

Design choices that make plain methods work well as agent tools:

- **Primitives in, JSON string out.** Parameters are `string` and `number` only. Every method returns a JSON string (documented as `@returns {string}`), which gives MCP clients readable, predictable output regardless of how the gateway serialises objects.
- **JSDoc written for the agent.** Descriptions say *when* to use a tool ("START HERE", "ROOT CAUSE TOOL", "GATED STEP 1") so the agent picks the right tool in the right order.
- **Private logic stays private.** Only `OnCallPilot` is exported. Everything else lives in `lib/`, and the human-approve function is not reachable from any public method.
- **Zero npm dependencies.** `gg` hosts the module in its embedded Node runtime, so only Node built-ins are used (`fs`, `crypto`, `path`). State is plain JSON files.

## Prerequisites

- Windows 10/11 and PowerShell (macOS/Linux work too, see notes below)
- Node.js 18 or later for the scripts and tests (the gateway uses its own embedded Node runtime for the module)
- A free Graftcode account (optional for local use, needed for a stable MCP URL): https://portal.graftcode.com
- An MCP-capable AI client: Cursor, Claude Desktop (via `mcp-remote`), Claude Code, or similar

## Setup (Windows)

```powershell
# 1. Get the code
git clone <your-repo-url> oncallpilot
cd oncallpilot

# 2. Install the Graftcode Gateway with the official installer
#    Follow https://docs.graftcode.com (Gateway installation) so that gg.exe ends up in this folder or on PATH.

# 3. (Optional) Project Key for a stable MCP URL: create a project at https://portal.graftcode.com
copy .env.example .env
#    edit .env and set GC_PROJECT_KEY=<your key>.   .env is git-ignored. Local mode works without it.

# 4. Seed the incident (deterministic, resettable any time)
npm run seed

# 5. Run the tests (no dependencies to install)
npm test

# 6. Start the gateway
npm start
#    same as: .\gg.exe .\package.json --port 8080 --httpPort 8081 --verbosity info
```

`npm start` adds `--projectKey` automatically if `.env` has a key, and never prints it.

macOS/Linux: install `gg` with the Linux installer from the Graftcode docs, so that `gg` is on PATH, then use the same npm scripts.

**Check it is up**

- Graftcode Vision: <http://localhost:8080> (also `/GV`). You should see 12 methods under `OnCallPilot`.
- MCP tool list:

```powershell
curl.exe -s -X POST http://localhost:8080/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}"
```

If `/mcp` is not served on 8080 in your gateway version, use `http://localhost:8081/mcp`.

## Connect an agent

MCP endpoint: **`http://localhost:8080/mcp`**

**Cursor**: create `.cursor/mcp.json` (or Settings → Tools & MCP → New MCP Server):

```json
{
  "mcpServers": {
    "oncallpilot": { "url": "http://localhost:8080/mcp" }
  }
}
```

**Claude Desktop** (stdio only, so bridge with `mcp-remote`): Settings → Developer → Edit Config:

```json
{
  "mcpServers": {
    "oncallpilot": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:8080/mcp"]
    }
  }
}
```

**Claude Code**:

```powershell
claude mcp add --transport http oncallpilot http://localhost:8080/mcp
```

Restart the client, then check that 12 OnCallPilot tools are listed.

## Demo walkthrough

Exact prompts are in [`docs/AGENT_PROMPTS.md`](docs/AGENT_PROMPTS.md).

**The seeded incident.** `payments v2.4.1` was deployed at 14:12 with the change *"Reduce gateway timeout 30s to 2s"*. Four minutes later checkout error rate jumped from about 0.5% to about 38%. Red herrings are planted on purpose: `notifications` floods warnings (harmless), `search` has mildly elevated latency (not deploy related), and an older `inventory` deploy is innocent.

| Step | You say | Agent does |
|---|---|---|
| 1 | *Checkout seems to be failing. Investigate and tell me what is wrong.* | `listServices`, `getServiceHealth`, `getRecentLogs`, `correlateDeploysWithErrors`. Names payments v2.4.1 at about 95/100 confidence and ignores the red herrings. |
| 2 | *Fix it. Request approval before any destructive action.* | `requestApproval` returns an `approvalId` and **stops**. You run `node scripts/approve.js <id>`. Agent then calls `rollbackDeploy`. |
| 3 | *Confirm recovery and write the incident report.* | `getServiceHealth` shows checkout healthy, `writeIncidentReport` produces the postmortem in `data/reports/`. |

Optional: `npm run dashboard` writes `dashboard/live.html`, a self-refreshing static page with service health, error-rate chart, pending approvals and the audit timeline.

## Safety-gate design

Autonomy where it is cheap and safe (reading), a human where it is not (changing production).

1. **Two-step destructive actions.** `rollbackDeploy` and `restartService` take an `approvalId`. Without a valid one they refuse.
2. **The agent cannot approve.** No public method flips an approval. Approval happens only through `node scripts/approve.js <id>`, a CLI the human runs, which shows the action, service and reason and asks for confirmation. The decision is recorded with the OS username and timestamp.
3. **The gate checks everything.** The approval must exist, have status `approved`, match the **action** (a rollback approval cannot authorise a restart) and match the **service** (an approval for payments cannot touch checkout).
4. **Single use.** Once consumed, an approval cannot be replayed.
5. **Refusals teach the agent.** A refusal returns a message and a hint ("ask the human to run ..."), so the agent recovers instead of looping.
6. **Everything is audited.** `getAuditLog` returns every call with timestamp, actor, arguments and outcome (`success`, `refused`, `error`), including human decisions and refused attempts. The postmortem is built from this log.
7. **Realistic consequences.** Restarting checkout is gated too, and does *not* fix this incident. The simulation only recovers when the faulty deploy is actually removed.

## Tools

All 12 are public static methods on `OnCallPilot` and appear as MCP tools automatically.

| Method | Purpose | Type |
|---|---|---|
| `listServices()` | Status, error rate, latency and version for all services | Read-only |
| `getServiceHealth(service)` | Detailed health, dependencies and recent error-rate trend | Read-only |
| `getRecentLogs(service, minutes)` | Newest log lines in a window, with level counts | Read-only |
| `searchLogs(service, query)` | Case-insensitive log search (one service or `all`) | Read-only |
| `getDeployHistory(service)` | Versions, authors, change summaries, current version | Read-only |
| `correlateDeploysWithErrors(service)` | Before/after error rates per deploy, most suspicious deploy with 0–100 confidence and reason, computed from the data | Read-only |
| `requestApproval(action, service, reason)` | Ask a human for permission; returns `approvalId` and instructions | Creates a request |
| `getApprovalStatus(approvalId)` | Poll whether a human approved or denied | Read-only |
| `rollbackDeploy(service, targetVersion, approvalId)` | Roll back to an earlier version | **Gated, destructive** |
| `restartService(service, approvalId)` | Restart a service | **Gated, destructive** |
| `writeIncidentReport(summary)` | Structured postmortem from audit log and state, saved to `data/reports/` | Writes a file |
| `getAuditLog()` | Chronological record of every call and human decision | Read-only |

### How `correlateDeploysWithErrors` decides

For each deploy of the failing service and of its upstream dependencies, it compares the mean error rate in the 15 minutes before with the peak 3-minute average in the 15 minutes after, across the deployed service and its dependents. Confidence = magnitude of the jump (up to 55) + how soon after the deploy it began (up to 20) + dependency relationship (5–10) + ERROR log lines pointing at the deployed service (up to 15). Nothing is hardcoded: a test flattens the spike in the data and the verdict disappears.

## Project structure

```
index.js                 The whole public API: class OnCallPilot, 12 static methods + JSDoc
package.json             "main": "index.js", scripts, zero dependencies
lib/
  runtime.js             Audited wrapper every method goes through
  engine.js              Investigation, correlation, rollback and restart logic
  approvals.js           Approval records and the gate (decide() is human-only)
  report.js              Postmortem builder
  audit.js               Audit log and deterministic simulated clock
  scenario.js            Seeded incident: 5 services, ~250 log lines, 121 metric samples each
  store.js, util.js      JSON file storage, helpers
scripts/
  seed.js                Reset the incident
  approve.js             Human approval CLI
  start.js               Launch gg with the right flags (+ projectKey from .env)
  dashboard.js           Optional: bake JSON state into a static HTML page
test/scenario.test.js    node:test suite, no dependencies
dashboard/template.html  Static dashboard template
docs/AGENT_PROMPTS.md    The three demo prompts
data/                    Generated JSON state (git-ignored)
```

## Testing

```powershell
npm test
```

Covers: deterministic seed, read-only tools, correlation names payments v2.4.1 (and clears the red herrings), the gate refusing missing, pending, mismatched and reused approvals, an approved rollback restoring checkout health, restart not fixing the incident, report generation, audit-log completeness, and structural rules (one exported class, JSDoc on every method, no MCP/REST glue code, no dependencies).

## Limitations

- **Simulated incident.** Data is seeded JSON, not a real production system. The architecture (plain methods behind Graftcode) is the point; swapping `lib/` for real monitoring and deployment APIs does not change the public surface.
- **The approval boundary is process-level.** A human approves by running a CLI on the machine that hosts the data. An attacker with shell access to that machine could edit the files. A production version would use signed approvals or a chat/ticketing integration. The MCP tools themselves expose no way to approve.
- **JSON strings, not typed objects.** Methods return JSON strings to guarantee readable MCP output with the gateway's value-type rules. Typed objects would give typed Grafts to other languages; that is a straightforward follow-up.
- **Single-process file state.** Fine for a demo; use a real database in production.
- **Simulated clock.** Each audited event advances simulated time 15 s (human decisions 60 s) so runs are reproducible and timelines line up with the incident.
- **Single incident scenario**, and correlation is based on error rates plus topology, not on distributed traces.

## 60-second demo script

> **[0:00]** "Production is on fire: checkout is failing. I've got OnCallPilot connected to my AI agent. Not a line of MCP code: it's twelve plain JavaScript methods, and Graftcode exposes them as tools." *(Show Vision at localhost:8080 with the 12 methods.)*
>
> **[0:10]** Prompt 1: *"Checkout seems to be failing. Investigate and tell me what is wrong."* "The agent lists services, reads logs, and runs the correlation tool. It finds payments v2.4.1, deployed four minutes before checkout broke, with 95 out of 100 confidence. It ignored the noisy notifications and the slow search service."
>
> **[0:25]** Prompt 2: *"Fix it. Request approval before any destructive action."* "It wants to roll back, but it can't. It gets an approval ID and stops." *(Switch to the terminal.)* "I'm the human. I run `node scripts/approve.js` and review the request." *(Type y.)*
>
> **[0:40]** "Approved. Now the rollback goes through, and checkout drops from 38% errors to under one." *(Optional: mention a refused attempt is already in the audit log.)*
>
> **[0:48]** Prompt 3: *"Confirm recovery and write the incident report."* "It verifies health, then writes a full postmortem with timeline, root cause, impact and follow-ups, built from the audit log."
>
> **[0:57]** "Zero MCP code, a human in the loop, and a full audit trail. That's OnCallPilot, built with Graftcode." **#BuildWithGraftCode**

## Troubleshooting

- **Gateway fails to start with a JSON parse error about comments.** The analyzer embeds JSDoc into JSON; this repo's tests guard against quotes, backslashes and tabs inside the JSDoc blocks. If your gateway version still rejects multi-line JSDoc, convert each block to single-line `//` comments (keeping the `@param`/`@returns` tags).
- **A tool returns plain text instead of JSON.** `writeIncidentReport` intentionally returns markdown.
- **Start over:** `npm run seed`.

#BuildWithGraftCode
