import type { ExecutionActivity } from './chat.js';

export type ExecutionPhase = 'thinking' | 'searching' | 'writing' | 'running' | 'asking';
export type ExecutionIndicator = { phase: ExecutionPhase; label: string };

const searchTools = new Set([
  'read',
  'readfile',
  'readtextfile',
  'grep',
  'glob',
  'listfiles',
  'listdirectory',
  'findfiles',
  'search',
  'searchfiles',
  'websearch',
  'webfetch',
  'searchweb',
  'searchthreads',
]);
const writeTools = new Set([
  'edit',
  'editfile',
  'multiedit',
  'write',
  'writefile',
  'notebookedit',
  'applypatch',
]);
const shellTools = new Set([
  'bash',
  'bashoutput',
  'powershell',
  'shell',
  'execcommand',
  'runcommand',
  'runterminalcommand',
  'terminal',
]);
const questionTools = new Set(['askuserquestion', 'requestuserinput', 'askuser', 'userinput']);

/** The providers already normalize common tool names. Match names, not commands or reply text. */
export function executionToolIndicator(toolName: string): ExecutionIndicator {
  const tool =
    toolName
      .trim()
      .split('__')
      .at(-1)
      ?.toLowerCase()
      .replace(/[^a-z0-9]/g, '') ?? '';
  if (searchTools.has(tool)) return { phase: 'searching', label: 'Searching…' };
  if (writeTools.has(tool)) return { phase: 'writing', label: 'Writing…' };
  if (shellTools.has(tool)) return { phase: 'running', label: 'Running code…' };
  if (questionTools.has(tool)) return { phase: 'asking', label: 'Asking you…' };
  return { phase: 'thinking', label: 'Working…' };
}

/** An unanswered question or approval blocks the turn. Otherwise use the newest active tool. */
export function executionIndicator(activity: ExecutionActivity): ExecutionIndicator | null {
  if (activity.state !== 'running') return null;
  const pending = activity.steps.findLast(
    (step) =>
      (step.kind === 'permission' && !step.outcome) || (step.kind === 'question' && step.state === 'running'),
  );
  if (pending)
    return { phase: 'asking', label: pending.kind === 'question' ? 'Asking you…' : 'Waiting for approval…' };
  const tool = activity.steps.findLast((step) => step.kind === 'tool' && step.state === 'running');
  return tool?.kind === 'tool'
    ? executionToolIndicator(tool.toolName)
    : { phase: 'thinking', label: 'Thinking…' };
}
