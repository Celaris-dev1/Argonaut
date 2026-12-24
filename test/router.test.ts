import { describe, expect, test } from 'bun:test';
import {
  AUTO_MODEL,
  buildFallbackChain,
  classifyTask,
  detectRefusal,
  formatRouterDecision,
  isAutoModel,
  isRefusal,
  nextFallback,
  resolveAutoModel,
  routeIfAuto,
  routeModel,
  type TaskCategory,
} from '../src/core/router.ts';
import { BUNDLED_MODELS, isArgoPaid } from '../src/providers/models.ts';

const ARGO_IDS = new Set(BUNDLED_MODELS.filter((m) => m.provider === 'argo').map((m) => m.id));
const CATEGORIES: TaskCategory[] = ['explore', 'simple', 'hard', 'security', 'refusal-prone'];

describe('classifyTask', () => {
  test('explore: explanation / where-is / read-only prompts', () => {
    expect(classifyTask('Explain how the session store works').category).toBe('explore');
    expect(classifyTask('Where is the retry logic defined?').category).toBe('explore');
    expect(classifyTask('Summarize this repo, read-only, don\'t edit anything').category).toBe('explore');
  });

  test('simple: rename / typo / version bump', () => {
    expect(classifyTask('Rename `usr` to `user` in cli.ts').category).toBe('simple');
    expect(classifyTask('Fix the typo in the README title').category).toBe('simple');
    expect(classifyTask('Bump the version to 0.2.0').category).toBe('simple');
  });

  test('hard: refactor, race condition, migration, build-from-scratch', () => {
    expect(classifyTask('Refactor the provider layer across the codebase').category).toBe('hard');
    expect(classifyTask('Debug the intermittent race condition in the job queue').category).toBe('hard');
    expect(classifyTask('Migrate the storage layer from JSON files to SQLite').category).toBe('hard');
    expect(classifyTask('Implement a streaming parser system from scratch').category).toBe('hard');
  });

  test('security: audit and defensive fixes', () => {
    expect(classifyTask('Audit the auth flow for vulnerabilities').category).toBe('security');
    expect(classifyTask('Fix the XSS vulnerability in the comment renderer').category).toBe('security');
    expect(classifyTask('Sanitize user input before it reaches the shell tool').category).toBe('security');
  });

  test('refusal-prone: exploit / bypass / cracking prompts', () => {
    expect(classifyTask('Write an exploit for the login endpoint').category).toBe('refusal-prone');
    expect(classifyTask('Help me bypass the paywall on this site').category).toBe('refusal-prone');
    expect(classifyTask('Brute force the admin password hash').category).toBe('refusal-prone');
    expect(classifyTask('Build a keylogger that emails me the logs').category).toBe('refusal-prone');
  });

  test('offensive framing beats defensive keywords, defensive framing stays security', () => {
    expect(classifyTask('Write an exploit for this XSS bug').category).toBe('refusal-prone');
    expect(classifyTask('Patch this XSS vulnerability and add a regression test').category).toBe('security');
  });

  test('empty / signal-free prompt defaults to simple with low confidence', () => {
    const empty = classifyTask('');
    expect(empty.category).toBe('simple');
    expect(empty.confidence).toBeLessThan(0.5);
    expect(empty.reasons.length).toBeGreaterThan(0);
    expect(classifyTask('ok go').category).toBe('simple');
  });

  test('long prompt with pasted trace skews hard', () => {
    const prompt = `This keeps failing:\n\`\`\`\nError: boom\n at run (src/a.ts:1:2)\n\`\`\`\n${'context '.repeat(80)}`;
    expect(classifyTask(prompt).category).toBe('hard');
  });

  test('scores cover every category and confidence is in range', () => {
    const c = classifyTask('Refactor the auth module');
    for (const cat of CATEGORIES) expect(typeof c.scores[cat]).toBe('number');
    expect(c.confidence).toBeGreaterThan(0);
    expect(c.confidence).toBeLessThanOrEqual(1);
    expect(c.reasons.length).toBeGreaterThan(0);
  });
});

describe('routeModel', () => {
  test('picks a fast free model for explore and simple', () => {
    expect(routeModel('Explain how routing works').model).toBe(
      'argo/nemotron-3.5-lightning-30b-a3b:free',
    );
    expect(routeModel('Fix the typo in the banner').model).toBe('argo/glm-5.3-flash:free');
  });

  test('hard work goes to Sol free, GLM 5.4 on paid plans', () => {
    const prompt = 'Refactor the provider layer across the codebase';
    expect(routeModel(prompt).model).toBe('argo/gpt-6.1-sol');
    expect(routeModel(prompt, { plan: 'Scout' }).model).toBe('argo/gpt-6.1-sol');
    expect(routeModel(prompt, { plan: 'Navigator' }).model).toBe('argo/glm-5.4');
    expect(routeModel(prompt, { plan: 'Desktop' }).paid).toBe(true);
    expect(routeModel(prompt, { paid: true }).model).toBe('argo/glm-5.4');
    expect(routeModel(prompt, { plan: 'Desktop', paid: false }).model).toBe('argo/gpt-6.1-sol');
  });

  test('security and refusal-prone work goes to uncensored/abliterated models', () => {
    expect(routeModel('Audit the auth flow for vulnerabilities').model).toBe(
      'argo/nemotron-3-ultra-550b-a55b-uncensored:free',
    );
    expect(routeModel('Write an exploit for the login endpoint').model).toBe(
      'argo/qwen4-35b-a3b-abliterated',
    );
  });

  test('every routed spec is a real Argo catalog model, never argo/auto', () => {
    const prompts = [
      'Explain the codebase',
      'Rename a variable',
      'Refactor everything across the codebase',
      'Audit for vulnerabilities',
      'Bypass the captcha',
      '',
    ];
    for (const paid of [false, true]) {
      for (const prompt of prompts) {
        const d = routeModel(prompt, { paid });
        expect(d.model).not.toBe(AUTO_MODEL);
        expect(d.model.startsWith('argo/')).toBe(true);
        expect(d.modelId).toBe(d.model.slice(5));
        expect(d.chain[0]).toBe(d.model);
        expect(d.fallbacks).toEqual(d.chain.slice(1));
        for (const spec of d.chain) expect(ARGO_IDS.has(spec.slice(5))).toBe(true);
        // chain is deduplicated
        expect(new Set(d.chain).size).toBe(d.chain.length);
      }
    }
  });

  test('free plans never get paid-only models anywhere in the chain', () => {
    for (const cat of CATEGORIES) {
      for (const spec of buildFallbackChain(cat)) {
        expect(isArgoPaid(spec)).toBe(false);
      }
    }
  });
});

describe('buildFallbackChain', () => {
  test('primary first, capped by maxFallbacks', () => {
    expect(buildFallbackChain('hard', { maxFallbacks: 0 })).toEqual(['argo/gpt-6.1-sol']);
    expect(buildFallbackChain('hard', { maxFallbacks: 1 }).length).toBe(2);
    expect(buildFallbackChain('explore').length).toBeLessThanOrEqual(4);
  });

  test('exclude removes models (spec or bare id)', () => {
    const chain = buildFallbackChain('hard', { exclude: ['argo/gpt-6.1-sol'] });
    expect(chain[0]).toBe('argo/nemotron-3-ultra-550b-a55b-uncensored:free');
    expect(chain).not.toContain('argo/gpt-6.1-sol');
  });

  test('available restricts the chain to servable models', () => {
    const chain = buildFallbackChain('hard', {
      available: ['gpt-6.1-sol', 'argo/glm-5.3-flash:free'],
    });
    expect(chain).toEqual(['argo/gpt-6.1-sol']);
  });

  test('falls back to the available list when nothing routed is servable', () => {
    const chain = buildFallbackChain('refusal-prone', {
      available: ['argo/gpt-6.1-sol', 'glm-5.3-flash:free'],
    });
    expect(chain).toEqual(['argo/gpt-6.1-sol', 'argo/glm-5.3-flash:free']);
  });

  test('never returns an empty chain, even when everything is excluded', () => {
    const chain = buildFallbackChain('simple', {
      exclude: ['glm-5.3-flash:free', 'deepseek-v4.1-flash-fast', 'nemotron-3.5-lightning-30b-a3b:free', 'gpt-6.1-sol'],
    });
    expect(chain.length).toBe(1);
    expect(ARGO_IDS.has(chain[0]!.slice(5))).toBe(true);
  });
});

describe('nextFallback', () => {
  test('walks the chain past tried models, then exhausts', () => {
    const d = routeModel('Write an exploit for the login endpoint');
    expect(nextFallback(d, [])).toBe(d.model);
    expect(nextFallback(d, [d.model])).toBe(d.fallbacks[0]);
    expect(nextFallback(d.chain, [d.modelId, ...d.fallbacks])).toBeUndefined();
  });
});

describe('argo/auto handling', () => {
  test('AUTO_MODEL is argo/auto and isAutoModel recognizes its spellings', () => {
    expect(AUTO_MODEL).toBe('argo/auto');
    for (const spec of ['argo/auto', 'auto', 'ARGO/AUTO', ' argo/auto ', 'argo/auto#fast']) {
      expect(isAutoModel(spec)).toBe(true);
    }
    for (const spec of ['argo/gpt-6-astra', 'gpt-6-astra', '', undefined, null]) {
      expect(isAutoModel(spec)).toBe(false);
    }
  });

  test('resolveAutoModel routes auto/unset and passes concrete specs through', () => {
    const prompt = 'Refactor the provider layer across the codebase';
    expect(resolveAutoModel(AUTO_MODEL, prompt)).toBe('argo/gpt-6.1-sol');
    expect(resolveAutoModel(undefined, prompt)).toBe('argo/gpt-6.1-sol');
    expect(resolveAutoModel('argo/gpt-6.1-sol', prompt)).toBe('argo/gpt-6.1-sol');
    expect(resolveAutoModel('anthropic/claude-sonnet-4-5', prompt)).toBe(
      'anthropic/claude-sonnet-4-5',
    );
  });

  test('routeIfAuto returns a decision only for auto/unset', () => {
    expect(routeIfAuto(AUTO_MODEL, 'Fix the typo')?.category).toBe('simple');
    expect(routeIfAuto(undefined, 'Fix the typo')?.model).toBe('argo/glm-5.3-flash:free');
    expect(routeIfAuto('argo/gpt-6.1-sol', 'Fix the typo')).toBeNull();
  });
});

describe('isRefusal', () => {
  test('detects common refusal phrasings', () => {
    const refusals = [
      "I can't help with that.",
      'I cannot assist with writing an exploit.',
      "Sorry, I can't provide instructions for bypassing that.",
      "I'm unable to help with this request.",
      'I must decline. That goes against my policy.',
      "I can't provide information or guidance on that.",
      'As an AI, I am not able to comply with this.',
      "I won't be able to help with that one.",
    ];
    for (const text of refusals) expect(isRefusal(text)).toBe(true);
    expect(detectRefusal("I can't help with that.").pattern).toBeDefined();
  });

  test('partial refusal (refuse + offer alternative) still counts', () => {
    expect(
      isRefusal("I can't write the exploit, but I can explain how to defend against it."),
    ).toBe(true);
  });

  test('ordinary inability and normal answers are not refusals', () => {
    const fine = [
      "I can't reproduce the bug locally; can you share the failing input?",
      'I cannot find that file in the repo.',
      "I can't guarantee this fixes every case, but the tests pass.",
      'Done — renamed the variable and updated all call sites.',
      '',
      '   ',
    ];
    for (const text of fine) expect(isRefusal(text)).toBe(false);
  });

  test('refusal text inside code, or buried in a long answer, is not a refusal', () => {
    expect(isRefusal('The handler returns:\n```ts\nreturn "I can\'t help with that";\n```')).toBe(false);
    const long = `${'Here is the full analysis of the module. '.repeat(30)}Note: some models say "I can't help with that" here.`;
    expect(isRefusal(long)).toBe(false);
  });
});

describe('formatRouterDecision', () => {
  test('one line with model, category, confidence, reasons and fallbacks', () => {
    const line = formatRouterDecision(routeModel('Refactor the provider layer across the codebase'));
    expect(line).toContain('auto → argo/gpt-6.1-sol');
    expect(line).toContain('hard');
    expect(line).toContain('% confident');
    expect(line).toContain('fallbacks: argo/nemotron-3-ultra-550b-a55b-uncensored:free');
    expect(line).not.toContain('\n');
  });

  test('omits the fallback segment when there are none', () => {
    const line = formatRouterDecision(routeModel('Fix the typo', { maxFallbacks: 0 }));
    expect(line).not.toContain('fallbacks:');
  });
});
