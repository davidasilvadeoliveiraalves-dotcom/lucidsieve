/**
 * Fast, deterministic token estimation and model context-window lookup.
 * Designed for zero dependencies and sub-millisecond evaluation per hook step.
 */

const MODEL_CONTEXT_LIMITS = [
  [/gemini[-_ ]?(?:2\.5|3|4|1\.5)/i, 1000000],
  [/beam[-_ /]?1(?:\.0)?|beam[-_ /]?contributor|tinsel[-_ /]?alpha/i, 1000000],
  [/claude[-_ ]?(?:sonnet|opus|haiku)?[-_ ]?(?:3\.5|3\.7|4)/i, 200000],
  [/claude/i, 200000],
  [/gpt[-_ ]?5/i, 272000],
  [/gpt[-_ ]?4\.1/i, 1000000],
  [/gpt[-_ ]?4o/i, 128000],
  [/o3|o4[-_ ]?mini/i, 200000],
  [/big[-_ /]?pickle|nemotron.*ultra/i, 200000],
  [/deepseek/i, 128000],
  [/qwen/i, 128000],
  [/llama[-_ ]?(?:3|4)/i, 128000],
  [/kimi|moonshot/i, 200000],
  [/glm/i, 128000],
  [/nemotron|ernie|mimo|gemma|flint|subq|muse|tidepool|iceman|hy4|orion|glyph|particle/i, 128000],
];

const CACHE_WRITE_PENALTIES = [
  [/claude/i, 12.5],
  [/gpt[-_ ]?5/i, 10.0],
  [/gemini/i, 4.0],
  [/deepseek/i, 3.9],
  [/gpt[-_ ]?4o|gpt[-_ ]?4/i, 2.0],
];

const TOOL_CONTENT_PART_TYPES = new Set([
  'tool-result',
  'tool_result',
  'tool-invocation',
  'tool-call',
  'tool_use',
]);

export function resolveCacheWritePenalty(modelId) {
  if (typeof modelId === 'string' && modelId.trim()) {
    for (const [pattern, penalty] of CACHE_WRITE_PENALTIES) {
      if (pattern.test(modelId)) return penalty;
    }
  }
  return 10.0;
}

export function estimateTokens(value) {
  if (value == null) return 0;
  let text = '';
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  if (!text) return 0;
  // Code & JSON average ~3.6 chars/token; prose averages ~4.0 chars/token.
  // Use 3.7 as a conservative middle ground so compaction fires safely before limits.
  let charsPerToken = 3.7;
  const sampleLen = Math.min(text.length, 1024);
  let nonAscii = 0;
  for (let i = 0; i < sampleLen; i++) {
    if (text.charCodeAt(i) > 127) nonAscii++;
  }
  const nonAsciiRatio = nonAscii / sampleLen;
  if (nonAsciiRatio > 0.15) {
    const t = Math.min(1, (nonAsciiRatio - 0.15) / 0.85);
    charsPerToken = 3.7 - t * (3.7 - 2.2);
  }
  return Math.ceil(text.length / charsPerToken);
}

export function resolveContextLimit(modelId, fallback = 200000, options = {}) {
  const { providerID = '', hostLimit = null } = options || {};
  const numericHost = Number(hostLimit);
  if (hostLimit !== null && hostLimit !== undefined && Number.isFinite(numericHost) && numericHost >= 1024) {
    return Math.round(numericHost);
  }

  const rawModel = typeof modelId === 'string' ? modelId.trim() : '';
  const m = rawModel.toLowerCase();
  const p = String(providerID || '').trim().toLowerCase();

  if (m) {
    if (/\((?:1m|1000k)\)|\b1m\b/i.test(m)) {
      return 1000000;
    }
    const kMatch = m.match(/\((\d{1,3})k\)/i);
    if (kMatch) {
      return Number(kMatch[1]) * 1024;
    }
  }

  if (
    /(koboldcpp|gguf|nvfp4|stheno|super[-_ ]?nova[-_ ]?rp|s5[-_ ]?nano|0\.8b|1\.7b|lfm[-_ ]?3)/i.test(m) ||
    /beaver/i.test(p)
  ) {
    return 16384;
  }
  if (
    /(horde|ai[-_ ]?horde)/i.test(p) ||
    /(\(horde\)|horde|meromero|skyfall|heretic|unbound)/i.test(m)
  ) {
    return 24576;
  }
  if (
    /(llm7|vireonix|jarvisclaw|apisfreellm)/i.test(p) ||
    /(llm7|vireonix|jarvisclaw|free[-_ /]?ai[-_ /]?35b|kilo[-_ /]?auto|openrouter[-_ /]?(?:free|auto)|olala)/i.test(m)
  ) {
    return 32768;
  }

  if (rawModel) {
    for (const [pattern, limit] of MODEL_CONTEXT_LIMITS) {
      if (pattern.test(rawModel)) return limit;
    }
  }
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 200000;
}

export function adaptConfigForContextLimit(config, contextLimit) {
  if (!config || config.adaptiveSmallWindow === false || !Number.isFinite(contextLimit) || contextLimit > 65536) {
    return config;
  }

  const comp = config.compaction || {};
  const rawHotMax = config.maxHotToolOutputChars;
  const hotDisabled = rawHotMax !== undefined && rawHotMax !== null && Number(rawHotMax) === 0;

  if (contextLimit <= 32768) {
    const ultraTight = contextLimit <= 16384;
    const safeHotChars = Math.max(4000, Math.round(contextLimit * 0.18 * 3.7));
    return {
      ...config,
      hotTurns: Math.min(Number(config.hotTurns) || 6, ultraTight ? 3 : 4),
      cacheEpochStep: Math.min(Number(config.cacheEpochStep) || 4, 2),
      minEpochSavingsTokens: Math.min(Number(config.minEpochSavingsTokens) || 6000, ultraTight ? 1000 : 2000),
      maxOldToolOutputChars: Math.min(Number(config.maxOldToolOutputChars) || 1800, ultraTight ? 1000 : 1800),
      maxWriteInputChars: Math.min(Number(config.maxWriteInputChars) || 1800, ultraTight ? 1200 : 2400),
      maxHotToolOutputChars: hotDisabled
        ? 0
        : Math.min(Number(rawHotMax) || 12000, safeHotChars),
      compaction: {
        ...comp,
        triggerRatio: Math.min(comp.triggerRatio ?? 0.62, 0.58),
        warnRatio: Math.min(comp.warnRatio ?? 0.50, 0.45),
        maxLedgerChars: Math.min(comp.maxLedgerChars ?? 4500, ultraTight ? 2600 : 4000),
        maxVaultIndexEntries: Math.min(comp.maxVaultIndexEntries ?? 25, ultraTight ? 12 : 20),
      },
    };
  }

  // 32768 < contextLimit <= 65536
  return {
    ...config,
    hotTurns: Math.min(Number(config.hotTurns) || 6, 6),
    maxOldToolOutputChars: Math.min(Number(config.maxOldToolOutputChars) || 1800, 3600),
    maxWriteInputChars: Math.min(Number(config.maxWriteInputChars) || 1800, 4800),
    maxHotToolOutputChars: hotDisabled ? 0 : Math.min(Number(rawHotMax) || 12000, 24000),
    compaction: {
      ...comp,
      maxLedgerChars: Math.min(comp.maxLedgerChars ?? 4500, 5500),
    },
  };
}

export function estimateMessageTokens(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  let total = 12; // role + framing overhead
  const parts = Array.isArray(msg.parts)
    ? msg.parts
    : Array.isArray(msg.content)
      ? msg.content
      : typeof msg.content === 'string'
        ? [{ type: 'text', text: msg.content }]
        : [];

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const hasText = typeof part.text === 'string';
    if (hasText) {
      total += estimateTokens(part.text);
    }
    if (typeof part.reasoning === 'string') {
      total += estimateTokens(part.reasoning);
    }
    if (typeof part.thinking === 'string') {
      total += estimateTokens(part.thinking);
    }
    if (!hasText && TOOL_CONTENT_PART_TYPES.has(part.type)) {
      if (typeof part.content === 'string') {
        total += estimateTokens(part.content);
      } else if (Array.isArray(part.content)) {
        for (const sub of part.content) {
          if (typeof sub === 'string') {
            total += estimateTokens(sub);
          } else if (sub && typeof sub === 'object' && typeof sub.text === 'string') {
            total += estimateTokens(sub.text);
          }
        }
      }
    }
    if (part.state && typeof part.state === 'object') {
      if (part.state.input !== undefined) total += estimateTokens(part.state.input);
      if (part.state.output !== undefined) total += estimateTokens(part.state.output);
      if (part.state.error !== undefined) total += estimateTokens(part.state.error);
    }
    if (part.input !== undefined) total += estimateTokens(part.input);
    if (part.args !== undefined) total += estimateTokens(part.args);
    if (part.output !== undefined) total += estimateTokens(part.output);
    if (part.result !== undefined) total += estimateTokens(part.result);
    if (typeof part.url === 'string' && part.url.startsWith('data:image/')) {
      total += Math.max(1200, Math.ceil(part.url.length / 6));
    }
  }
  return total;
}

export function estimateConversationTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let sum = 0;
  for (const m of messages) {
    sum += estimateMessageTokens(m);
  }
  return sum;
}
