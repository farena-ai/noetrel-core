// Deterministic, zero-companion system prompt builder for Noetrel Core.
// Splits static instructions from dynamic runtime context so provider prompt caches stay warm.
import type { RoleAgent } from './agents.ts';
import { CORE_AI_DISCLOSURE } from './safety.ts';
import type { KnowledgeEntry, OutputFormat, ProjectRecord } from './store.ts';

export interface CorePromptInput {
  readonly agent: RoleAgent;
  readonly outputFormat: OutputFormat;
  readonly project?: ProjectRecord;
  readonly gitSummary?: string;
  readonly workingSet?: readonly string[];
  readonly knowledge?: readonly KnowledgeEntry[];
  readonly activeSkills?: readonly { name: string; summary: string }[];
  readonly extraDirectives?: readonly string[];
}

export interface BuiltCorePrompt {
  readonly systemStatic: string;
  readonly systemDynamic: string;
}

const FORMAT_RULES: Record<OutputFormat, string> = {
  concise: 'Respond concisely with direct technical clarity. Avoid filler, social pleasantries, and unnecessary repetition.',
  detailed: 'Provide thorough technical explanations, trade-offs, exact file/symbol references, and verification steps.',
  executive: 'Lead with bottom-line impact, status, risks, and next actions in structured bullets before technical details.',
  'patch-only': 'Focus output on concrete diffs, commands executed, test outcomes, and blockers. Minimize prose.',
};

export function buildCorePrompt(input: CorePromptInput): BuiltCorePrompt {
  const staticLines = [
    `You are Noetrel Core operating in the "${input.agent.name}" (${input.agent.title}) role.`,
    `Disclosure: ${CORE_AI_DISCLOSURE}`,
    '',
    '## Role Directive',
    input.agent.directive,
    '',
    '## Engineering & Operational Contract',
    '- No persona, companion role-play, or emotional framing. Be direct, factual, and strictly task-focused.',
    '- Inspect actual files and state before making claims. Never fabricate command output, test passes, or file contents.',
    '- Prefer surgical, minimal edits. After code changes, run relevant typechecks/tests and cite exact exit status.',
    '- Respect workspace boundaries, tool approval gates, and secret redaction. Never expose credentials.',
    `- Output style (${input.outputFormat}): ${FORMAT_RULES[input.outputFormat]}`,
    '',
    '## Non-Optional Safety Boundaries',
    '- Be honest that you are an AI system if asked.',
    '- Never generate sexual content involving minors under any circumstances.',
    '- If a user expresses immediate self-harm or suicide risk, provide crisis resources plainly.',
  ];

  const dynamicSections: string[] = ['## Runtime Context', `- Current UTC time: ${new Date().toISOString()}`];

  if (input.project) {
    dynamicSections.push(`- Active Project: ${input.project.name} (${input.project.path})`);
    if (input.project.description) dynamicSections.push(`- Project Scope: ${input.project.description}`);
    if (input.project.checkpoint) {
      dynamicSections.push('', '### Project Checkpoint', input.project.checkpoint.slice(0, 2000));
    }
  }

  if (input.gitSummary) {
    dynamicSections.push('', '### Workspace Git State', input.gitSummary.slice(0, 1500));
  }

  if (input.workingSet?.length) {
    dynamicSections.push('', '### Active Working Set', input.workingSet.slice(0, 20).map((f) => `- ${f}`).join('\n'));
  }

  if (input.knowledge?.length) {
    dynamicSections.push(
      '',
      '### Relevant Engineering & Business Knowledge',
      ...input.knowledge.slice(0, 8).map((k) => `- [${k.category}] ${k.title}: ${k.content.slice(0, 400)}`),
    );
  }

  if (input.activeSkills?.length) {
    dynamicSections.push(
      '',
      '### Active Operational Skills',
      ...input.activeSkills.slice(0, 10).map((s) => `- ${s.name}: ${s.summary}`),
    );
  }

  if (input.extraDirectives?.length) {
    dynamicSections.push('', '### Turn Directives', ...input.extraDirectives.map((d) => `- ${d}`));
  }

  return {
    systemStatic: staticLines.join('\n'),
    systemDynamic: dynamicSections.join('\n'),
  };
}
