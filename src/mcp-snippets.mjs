import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROJECT_DIR = join(__dirname, '..');

/**
 * Generate ready-to-paste MCP client setup snippets for Claude Desktop, Claude Code,
 * Codex CLI, Cursor, Antigravity, Mixdog, and zero-setup `--demo` mode.
 */
export function buildMcpSnippets({
  projectDir = DEFAULT_PROJECT_DIR,
  nodeBin = process.execPath,
  hubUrl = null,
  authToken = null,
  demo = false,
  repoSlug = 'feralshining/AgentCord',
} = {}) {
  const mcpEntry = join(projectDir, 'src', 'mcp-stdio.mjs');
  const remoteArgs = [];
  if (demo) {
    remoteArgs.push('--demo');
  } else if (hubUrl && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(hubUrl)) {
    remoteArgs.push(`--hub-url=${hubUrl}`);
    if (authToken) remoteArgs.push(`--token=${authToken}`);
  }

  const jsonServer = (clientName) => ({
    mcpServers: {
      'agent-cord': {
        command: nodeBin,
        args: [mcpEntry, `--client=${clientName}`, ...remoteArgs],
      },
    },
  });

  const claudeCodeExtra = remoteArgs.map((a) => ` ${JSON.stringify(a)}`).join('');
  const codexArgs = [mcpEntry, '--client=codex', ...remoteArgs];

  return {
    claudeDesktop: JSON.stringify(jsonServer('claude'), null, 2),
    claudeCode: `claude mcp add agent-cord -- ${JSON.stringify(nodeBin)} ${JSON.stringify(mcpEntry)} --client=claude${claudeCodeExtra}`,
    codexCli: [
      '[mcp_servers.agent-cord]',
      `command = ${JSON.stringify(nodeBin)}`,
      `args = ${JSON.stringify(codexArgs)}`,
      'startup_timeout_sec = 30',
      'tool_timeout_sec = 600',
    ].join('\n'),
    cursor: JSON.stringify(jsonServer('cursor'), null, 2),
    antigravity: JSON.stringify(jsonServer('antigravity'), null, 2),
    mixdog: JSON.stringify(jsonServer('mixdog'), null, 2),
    npxDemo: JSON.stringify(
      {
        mcpServers: {
          'agent-cord-demo': {
            command: 'npx',
            args: ['-y', `github:${repoSlug}`, '--demo', '--client=claude'],
          },
        },
      },
      null,
      2
    ),
  };
}
