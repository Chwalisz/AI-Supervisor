#!/usr/bin/env node
// Builds the Claude Code managed settings fragment for this machine (installed by deploy/install.sh as
// /etc/claude-code/managed-settings.d/50-supervisor-link-<name>.json). Managed hooks cannot be switched off by
// user or project settings, which is what makes the gate meaningful at isolation level L1.
//
// Usage: node policy.mjs --node /usr/bin/node --hooks-dir DIR --contract-dir DIR --skill-scripts-dir DIR [--allow-tool REGEX]...

const SCRIPTS = ['await', 'chain', 'next', 'progress', 'report', 'status', 'verify'];

export function buildPolicy({ node, hooksDir, contractDir, skillScriptsDir, allowTools = [] }) {
  for (const [k, v] of Object.entries({ node, hooksDir, contractDir, skillScriptsDir })) {
    if (typeof v !== 'string' || !v.startsWith('/')) throw new Error(k + ' must be an absolute path');
  }
  const extra = allowTools.flatMap((p) => ['--allow-tool', p]);
  return {
    hooks: {
      PreToolUse: [{
        matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash|Monitor|PowerShell|mcp__.*',
        hooks: [{ type: 'command', command: node, args: [hooksDir + '/supervisor-gate.mjs', '--dir', contractDir, ...extra], timeout: 10, onFailure: 'block' }],
      }],
      Stop: [{ hooks: [{ type: 'command', command: node, args: [hooksDir + '/supervisor-stop.mjs', '--dir', contractDir], timeout: 10 }] }],
    },
    permissions: {
      // Pre-approval of the skill scripts only, by their absolute root-owned path.
      allow: SCRIPTS.flatMap((s) => ['Bash(node ' + skillScriptsDir + '/' + s + '.mjs)', 'Bash(node ' + skillScriptsDir + '/' + s + '.mjs *)']),
    },
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const a = process.argv.slice(2);
  const get = (n) => a[a.indexOf(n) + 1];
  const allowTools = a.flatMap((x, i) => (x === '--allow-tool' ? [a[i + 1]] : []));
  process.stdout.write(JSON.stringify(buildPolicy({ node: get('--node'), hooksDir: get('--hooks-dir'), contractDir: get('--contract-dir'), skillScriptsDir: get('--skill-scripts-dir'), allowTools }), null, 2) + '\n');
}
