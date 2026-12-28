// Classification helpers shared by the supervisor hooks (kept in a separate module so that the hook
// scripts themselves always run their main code and can never silently act as a mere library).

export const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
export const SHELL_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell']);
export const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch', 'TodoWrite', 'Task', 'Agent', 'Skill', 'ExitPlanMode', 'AskUserQuestion', 'TaskOutput', 'TaskStop', 'BashOutput', 'KillShell']);
const META = /[;&|<>`$()\n\\]/;
const SCRIPT = /^node\s+[\w./~@+-]*ai-supervisor\/scripts\/(?:await|chain|next|progress|report|status|verify)\.mjs(?:\s+[^;&|<>`$()\n\\]*)?$/;
const READONLY = /^(?:pwd|ls|cat|head|tail|wc|sleep\s+\d{1,3}|git\s+(?:status|diff|log|show))(?:\s+[^;&|<>`$()\n\\]*)?$/;

export function shellAllowed(command) {
  const c = String(command ?? '').trim();
  if (!c || (META.test(c) && !SCRIPT.test(c))) return false;
  if (SCRIPT.test(c)) return true;
  return READONLY.test(c) && !/--output/.test(c);
}

export function waitingTasks(view) {
  return Object.entries(view?.tasks ?? {})
    .filter(([, t]) => t.mode === 'SEQUENTIAL' && t.state === 'AWAITING_REVIEW')
    .map(([id, t]) => ({ id, run: Object.entries(t.runs ?? {}).find(([, r]) => r.state === 'AWAITING_REVIEW')?.[0] ?? '?' }));
}
