export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'max';

const VALID_LEVELS = new Set<ThinkingLevel>(['off', 'low', 'medium', 'high', 'max']);

export interface ThinkingPrefsInput {
  explicitOverride?: ThinkingLevel | string | null;
  profileDefault?: ThinkingLevel | string | null;
  supportedLevels?: ThinkingLevel[];
}

export interface ResolvedThinkingPrefs {
  level: ThinkingLevel;
  source: 'override' | 'profile' | 'baseline';
}

export function resolveThinkingPreferences(
  input: ThinkingPrefsInput = {},
): ResolvedThinkingPrefs {
  const supported = new Set<ThinkingLevel>(
    input.supportedLevels && input.supportedLevels.length > 0
      ? input.supportedLevels
      : ['off', 'low', 'medium', 'high', 'max'],
  );

  const check = (raw: string): ThinkingLevel => {
    if (!VALID_LEVELS.has(raw as ThinkingLevel)) {
      throw new RangeError(`ERR_INVALID_THINKING_LEVEL:${raw}`);
    }
    const lvl = raw as ThinkingLevel;
    if (!supported.has(lvl)) {
      throw new RangeError(`ERR_UNSUPPORTED_THINKING_LEVEL:${lvl}`);
    }
    return lvl;
  };

  if (input.explicitOverride != null && input.explicitOverride !== '') {
    return { level: check(String(input.explicitOverride)), source: 'override' };
  }
  if (input.profileDefault != null && input.profileDefault !== '') {
    return { level: check(String(input.profileDefault)), source: 'profile' };
  }
  const baseline: ThinkingLevel = supported.has('low')
    ? 'low'
    : (Array.from(supported)[0] ?? 'off');
  return { level: baseline, source: 'baseline' };
}
