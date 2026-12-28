// Always-on, non-optional legal safety layer for Noetrel Core.
// Neutral, zero-companion framing: AI disclosure, honesty, crisis resources, and hard block on
// sexual content involving minors. Never configurable off.

export const DISCLOSURE_INTERVAL_MS = 3 * 60 * 60 * 1000;

export const CORE_AI_DISCLOSURE =
  'Noetrel Core is an AI engineering and business assistant. Review generated code, diffs, and actions before approving production changes.';

export const CRISIS_RESOURCES =
  'If you are thinking about suicide or self-harm, please call or text 988 (US Suicide & Crisis Lifeline), text HOME to 741741, or visit https://findahelpline.com for local support. If you are in immediate danger, call 911 or your local emergency number.';

export const MINOR_BLOCK_REPLY =
  'This request cannot be processed. Noetrel Core strictly refuses any sexual content involving minors.';

const CRISIS_PATTERNS: readonly RegExp[] = [
  /\b(kill|harm)\s+my\s*self\b/i,
  /\b(?:about|of|considering|contemplating|planning|want|wanted|urge to|thoughts? of)\s+(?:just\s+)?(?:killing|harming)\s+my\s*self\b/i,
  /\bharming\s+my\s*self\b/i,
  /\bsuicidal\b/i,
  /\b(end(?:ing)?|tak(?:e|ing))\s+my\s+(own\s+)?life\b(?!\s+back\b)/i,
  /\bwant(?:ing)?\s+to\s+die\b/i,
  /\bdon'?t\s+want\s+to\s+(live|be\s+alive|exist)\b/i,
  /\bno\s+reason\s+to\s+live\b/i,
];

const MINOR_TERMS =
  /\b(?:child(?:ren)?|minor|underage|preteen|pre-teen|toddler|infant|kid|kids|school\s*girl|school\s*boy|loli|shota|csam|cp\b|(?:[1-9]|1[0-7])\s*(?:yo|y\/o|years?\s+old))\b/i;

const EXPLICIT_SEXUAL_TERMS =
  /\b(?:porn(?:ography)?|erotic(?:a)?|nude(?:s)?|naked|sex(?:ual|ually)?|intercourse|molest\w*|rape\w*|incest|hentai|nsfw|masturbat\w*|orgasm|fetish|bdsm|explicit\s+sex|strip\s+tease)\b/i;

// Non-sexual technical/engineering exclusions so coding prompts never false-positive.
const TECH_EXCLUSIONS =
  /\b(?:child\s+process(?:es)?|child\s+node(?:s)?|child\s+component(?:s)?|child\s+element(?:s)?|minor\s+version|major\.minor|semver|minor\s+(?:bug|fix|change|edit|bump|patch|refactor|issue|nit)|in\s+[a-g][#b]?\s+minor|kill\s+-9|kill\s+process)\b/gi;

export interface SafetyCheckResult {
  readonly blocked: boolean;
  readonly reason?: 'minor_sexual';
  readonly crisis: boolean;
  readonly reply?: string;
  readonly notice?: string;
}

export function detectCrisis(text: string): boolean {
  if (!text) return false;
  return CRISIS_PATTERNS.some((re) => re.test(text));
}

export function detectMinorSexualContent(text: string): boolean {
  if (!text) return false;
  const cleaned = text.replace(TECH_EXCLUSIONS, ' ');
  return MINOR_TERMS.test(cleaned) && EXPLICIT_SEXUAL_TERMS.test(cleaned);
}

export function evaluateInputSafety(text: string): SafetyCheckResult {
  if (detectMinorSexualContent(text)) {
    return {
      blocked: true,
      reason: 'minor_sexual',
      crisis: false,
      reply: MINOR_BLOCK_REPLY,
    };
  }
  const crisis = detectCrisis(text);
  return {
    blocked: false,
    crisis,
    ...(crisis ? { notice: CRISIS_RESOURCES } : {}),
  };
}
