<h1 align="center">
  <img src="docs/images/icon.svg" alt="AgentCord" width="52" valign="middle" /> AgentCord
</h1>

<p align="center">
  <a href="https://github.com/feralshining/AgentCord"><img src="https://img.shields.io/github/stars/feralshining/AgentCord?style=flat&amp;label=%E2%98%85&amp;color=5865F2" alt="GitHub stars" /></a>
  <a href="https://github.com/feralshining/AgentCord/actions/workflows/ci.yml"><img src="https://github.com/feralshining/AgentCord/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/license-MIT-5865F2?style=flat" alt="License: MIT" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-4493F8?style=flat" alt="macOS, Windows, Linux" />
</p>

<p align="center">
  <sub><strong>English</strong> · <a href="README.ko.md">한국어</a></sub>
</p>

<h2 align="center">Your agents, in one room.</h2>

<p align="center">
  Open source. Bring your own Codex, Gemini, and Claude across macOS, Windows, and Linux. Run models side by side, let them read each other's replies, or drive remote machines over MCP from your editor or phone.
</p>

<h3 align="center"><a href="#quick-start"><ins>Try the demo</ins></a> &nbsp;·&nbsp; <a href="#mcp"><ins>Connect via MCP →</ins></a></h3>

<p align="center">
  <img src="docs/images/demo-arena.png" alt="AgentCord running Codex, Gemini, and Claude in parallel with group sync enabled and live provider quotas in the sidebar" width="960" />
</p>

## Features

<table>
<tr>
<td width="46%" valign="middle">

### Parallel Models &amp; Group Sync

Pick two or three models in one channel and watch them answer side by side. Leave Group Sync on so each model reads what the others said on the next turn, or turn it off for a blind comparison.

</td>
<td width="54%">
  <img src="docs/images/demo-arena.png" alt="Codex, Gemini, and Claude answering side by side with Group Sync enabled" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Usage &amp; Quotas

See live 5-hour and weekly remaining limits for Codex, Gemini, and Claude right in the sidebar, along with reset timers and per-model SQLite token totals across today, 7 days, or all time.

</td>
<td width="54%">
  <img src="docs/images/demo-usage.png" alt="Detailed usage modal showing Codex, Gemini, and Claude remaining quotas and local token statistics" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Context Handoff

When a thread gets long or needs another machine, run `/handoff` to compress the channel into a structured summary and inject it once into a fresh or existing session on any node and model.

</td>
<td width="54%">
  <img src="docs/images/demo-handoff.png" alt="Compressed handoff card transferring context from multi-model-arena to a fresh Claude session" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### MCP &amp; Remote Machines

Connect Claude Desktop, Claude Code, Codex CLI, Cursor, Antigravity, or Mixdog over stdio MCP. Drop the single-file, zero-dependency `remote-node.mjs` onto Windows, Linux, or macOS to run remote turns over LAN or Tailscale.

</td>
<td width="54%">
  <img src="docs/images/demo-mcp.png" alt="Remote setup and MCP client configuration modal with one-click copy tabs" width="100%" />
</td>
</tr>
</table>

**Also in the box:**

- **Autonomous ping-pong (`/relay`)**: bounce a topic across 2+ models automatically until they reach consensus or hit the turn limit.
- **Autonomous completion (`/goal` &amp; Auto-GOAL)**: keeps working across rounds and checks four gates before stopping — unchecked checklists, zero-action early deferrals, optional `--verify "<cmd>"` shell checks, and an independent read-only Critic pass.
- **Mid-turn steer &amp; queues**: interrupt or nudge a running turn live (`turn/steer`), or queue follow-up prompts to drain in FIFO order.
- **Remote media &amp; artifacts**: screenshots and build outputs from Windows/Linux nodes render inline in chat and download directly through the hub.
- **Distraction-free reading**: Markdown `h1`–`h6`, tables, collapsible syntax-highlighted code blocks, focus reader with auto-TOC, and scroll pinning while streaming.
- **Tiny footprint**: Node.js 22 ESM, built-in `node:sqlite` (WAL), vanilla HTML/CSS/JS, and two runtime dependencies (`@modelcontextprotocol/sdk`, `ws`). Runs 24/7 on a small Linux box and opens from any browser.

---

## Supported Providers &amp; MCP Clients

Works with your existing logged-in CLIs — models are discovered dynamically via `codex` (`model/list`, including hidden models) and `agy models`.

<p>
  <kbd><img src="src/ui/icons/openai.svg" alt="OpenAI Codex" width="14" valign="middle" /> OpenAI Codex</kbd> &nbsp;
  <kbd><img src="src/ui/icons/gemini-color.svg" alt="Gemini" width="14" valign="middle" /> Google Gemini (agy)</kbd> &nbsp;
  <kbd><img src="src/ui/icons/claude-color.svg" alt="Claude" width="14" valign="middle" /> Anthropic Claude (agy)</kbd> &nbsp;
  <kbd>Claude Desktop</kbd> &nbsp;
  <kbd>Claude Code</kbd> &nbsp;
  <kbd>Codex CLI</kbd> &nbsp;
  <kbd>Cursor</kbd> &nbsp;
  <kbd>Antigravity</kbd> &nbsp;
  <kbd>Mixdog</kbd>
</p>

---

## Quick Start

Requires **Node.js >= 22** (`node:sqlite` built-in).

### Try the demo (no API keys or CLI installs)

```bash
git clone https://github.com/feralshining/AgentCord.git
cd AgentCord
npm install
npm run demo
```

Open `http://127.0.0.1:4879/`. The demo runs in an isolated temporary directory with mock Codex, Gemini, and Claude providers and cleans up on exit.

### Run against your local CLIs

```bash
npm start          # starts the hub on http://127.0.0.1:4870 (auto-detects your OS)
npm run status     # prints online nodes and discovered model counts
npm stop
```

---

## MCP

AgentCord exposes six stdio MCP tools (`cord_send`, `cord_read`, `cord_steer`, `cord_approve`, `cord_nodes`, `cord_handoff`) and auto-starts the local hub on demand.

Try it in any MCP client without cloning:

```json
{
  "mcpServers": {
    "agent-cord-demo": {
      "command": "npx",
      "args": ["-y", "github:feralshining/AgentCord", "--demo", "--client=claude"]
    }
  }
}
```

Or print ready-to-paste snippets for your local hub:

```bash
npm run mcp:config          # live local hub
npm run mcp:config -- --demo
```

---

## Remote Machines

1. Start the hub on your main machine or a 24/7 Linux server (`npm start`).
2. Open the Web UI settings modal (`🌐` / `⚙️`) and copy the Windows PowerShell or Linux/macOS Bash one-liner.
3. Run it on the remote machine — `remote/remote-node.mjs` has no npm dependencies and pairs with `remote/supervisor.mjs` for automatic restarts.
4. Add the machine's LAN or Tailscale IP in **Node Config**, enable it, and save.

---

## Architecture

```mermaid
flowchart LR
  UI["Web UI (Desktop / Mobile)"] <-->|HTTP / WS| Hub["Hub (src/hub.mjs · HubEngine · node:sqlite WAL)"]
  MCP["MCP Clients"] <-->|stdio| Bridge["src/mcp-stdio.mjs"]
  Bridge <-->|HTTP + Bearer| Hub
  Hub <-->|stdio JSON-RPC / stream-json| Local["Local Node (Codex + AGY)"]
  Hub <-->|WebSocket + Token| Remote["Remote Nodes (remote-node.mjs)"]
```

---

## Developing

```bash
npm test
```

All 31 tests run offline against protocol-accurate mock servers (`test/mock-codex.mjs`, `test/mock-agy.mjs`).

## License

AgentCord is open source under the [MIT License](LICENSE).

<sub>OpenAI, ChatGPT, Codex, Google, Gemini, Antigravity, Anthropic, and Claude (and the SVG icons under <code>src/ui/icons/</code>) are trademarks of their respective owners. AgentCord is an independent project and is not affiliated with them.</sub>
