#!/usr/bin/env node
/**
 * Print ready-to-paste MCP client configuration snippets for AgentCord.
 * Usage:
 *   npm run mcp:config
 *   npm run mcp:config -- --demo
 *   npm run mcp:config -- --client=claude --hub-url=http://100.64.0.10:4870 --token=...
 */
import { buildMcpSnippets } from '../src/mcp-snippets.mjs';

const args = process.argv.slice(2);
let demo = false;
let client = 'all';
let hubUrl = null;
let token = null;
let asJson = false;
let repoSlug = 'feralshining/AgentCord';

for (const arg of args) {
  if (arg === '--demo') demo = true;
  else if (arg === '--json') asJson = true;
  else if (arg.startsWith('--client=')) client = arg.slice('--client='.length).trim().toLowerCase() || 'all';
  else if (arg.startsWith('--hub-url=')) hubUrl = arg.slice('--hub-url='.length).trim() || null;
  else if (arg.startsWith('--token=')) token = arg.slice('--token='.length).trim() || null;
  else if (arg.startsWith('--repo=')) repoSlug = arg.slice('--repo='.length).trim() || repoSlug;
}

const snippets = buildMcpSnippets({ demo, hubUrl, authToken: token, repoSlug });

if (asJson) {
  console.log(JSON.stringify(snippets, null, 2));
  process.exit(0);
}

const sections = [
  ['claudeDesktop', 'Claude Desktop (claude_desktop_config.json)'],
  ['claudeCode', 'Claude Code CLI'],
  ['codexCli', 'Codex CLI (~/.codex/config.toml)'],
  ['cursor', 'Cursor (.cursor/mcp.json)'],
  ['antigravity', 'Antigravity (mcp_config.json)'],
  ['mixdog', 'Mixdog (MCP Server Config)'],
  ['npxDemo', 'Zero-Install Demo via npx (no Codex/AGY required)'],
];

const aliasMap = {
  claude: ['claudeDesktop', 'claudeCode'],
  'claude-desktop': ['claudeDesktop'],
  'claude-code': ['claudeCode'],
  codex: ['codexCli'],
  cursor: ['cursor'],
  antigravity: ['antigravity'],
  anti: ['antigravity'],
  mixdog: ['mixdog'],
  demo: ['npxDemo'],
};

const selectedKeys =
  client === 'all' ? sections.map(([k]) => k) : aliasMap[client] || sections.map(([k]) => k);

console.log(`# AgentCord MCP Client Configuration${demo ? ' (DEMO MODE — mock Codex + Gemini + Claude)' : ''}\n`);
for (const [key, title] of sections) {
  if (!selectedKeys.includes(key)) continue;
  console.log(`## ${title}`);
  console.log(snippets[key]);
  console.log('');
}
