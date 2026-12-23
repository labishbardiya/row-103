import { AgentWorkflowRunner, createProviderFromModel } from '@future-agi/omega-core';
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep } from '@future-agi/omega-core/framework';

const MODEL = 'ollama:qwen2.5vl:3b';
const DEADLINE_MS = 45_000;
const ROLES = {
  investigate: {
    name: 'investigator',
    instructions: 'Use the replay totals and the healthy no-tie control to pick a cursor failure hypothesis: tie-break means continuation omits the ID at equal timestamps; sort-direction means it compares that ID in the wrong direction.',
    choices: {
      'tie-break': 'Check whether continuation omits the ID tie-break at equal timestamps.',
      'sort-direction': 'Check whether continuation compares equal-timestamp IDs in the wrong direction.',
    },
  },
  review: {
    name: 'reviewer',
    instructions: 'Pick one mixed-direction cursor regression to prioritize, with timestamp direction first and ID direction second; the verifier still runs every check. If mixed failures are provided, prefer the direction with more failures.',
    choices: {
      'asc/desc': 'Prioritize the ascending timestamp, descending ID regression check.',
      'desc/asc': 'Prioritize the descending timestamp, ascending ID regression check.',
    },
  },
};

export function mixedFailures(failures) {
  const counts = { 'asc/desc': 0, 'desc/asc': 0 };
  for (const { options } of failures) {
    const key = options?.timeDirection + '/' + options?.idDirection;
    if (Object.hasOwn(counts, key)) counts[key]++;
  }
  return counts;
}

function directionCounts(metrics) {
  const counts = {};
  for (const key of Object.keys(ROLES.review.choices)) {
    const value = metrics.mixed[key];
    if (!Number.isSafeInteger(value) || value < 0 || value > metrics.failures) throw new RangeError('invalid direction count');
    counts[key] = value;
  }
  return counts;
}

export async function consult(role, metrics, emit, onChoice = () => {}) {
  if (role !== 'investigate' && role !== 'review') throw new TypeError('invalid specialist role');
  const { name, instructions, choices } = ROLES[role];
  let guidance = null;
  let selected = null;
  let timer;
  try {
    const totals = {};
    for (const key of ['cases', 'failures', 'missing', 'controls']) {
      const value = metrics?.[key];
      const rounded = typeof value === 'number' ? Math.round(value) : Number.NaN;
      if (!Number.isSafeInteger(rounded) || value < 0) throw new TypeError('invalid replay total');
      totals[key] = rounded;
    }

    if (role === 'review' && metrics.mixed) totals.mixed = directionCounts(metrics);
    const specialist = agent({ name, model: MODEL, tools: [], instructions:
      `${instructions} Reply with exactly ${Object.keys(choices).join(' or ')} and no other text.` });
    const workflow = defineWorkflow({ name: `cursor-${role}`, steps: [inputStep(),
      agentStep(role, specialist, { inline: true, input: 'Replay totals (controls are passing no-tie cases): {{input}}' }),
      outputStep('output', { input: `{{nodes.${role}.content}}` }),
    ] });
    const app = createOmega({ providers: [createProviderFromModel(MODEL, { env: {}, retry: false })],
      tools: [], autoTracing: false, journal: false, maxModelCalls: 1, modelRetry: false });
    const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents: [specialist.spec], journal: false,
      stepHooks: { agentRunOptions: () => ({ deadline: { inMs: DEADLINE_MS },
        deadlineFinishNudge: false, modelSettings: { maxOutputTokens: 24 } }) },
    });
    const abort = new AbortController();
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { abort.abort(); resolve(null); }, DEADLINE_MS);
    });
    const result = await Promise.race([runner.run(workflow.workflow, {
      input: JSON.stringify(totals), signal: abort.signal,
    }), timeout]);
    if (result?.status === 'succeeded') {
      const content = result.output;
      const text = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text'
        ? content[0].text : content;
      const choice = typeof text === 'string' ? text.trim() : null;
      if (Object.hasOwn(choices, choice)) selected = choice;
    }
  } catch {
    // The deterministic verifier does not depend on the specialist.
  } finally {
    clearTimeout(timer);
  }
  if (selected) {
    guidance = choices[selected];
    onChoice(selected);
  }
  emit(`${role} (${name}): ${guidance ?? 'unavailable; continue without specialist guidance.'}`);
  return guidance;
}
