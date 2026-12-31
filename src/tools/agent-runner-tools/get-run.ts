import { z } from 'zod';
import type { DomainTool } from '../types.js';
import { fetchRunSnapshot, summarizeRun, UNTRUSTED_FIELDS_NOTE } from './agent-runner-utils.js';

const getRunParamsSchema = z.object({
  runId: z.string().describe('Id of the Agent Runner run, as returned by start-run or list-runs.'),
});

export const getRunDomainTool: DomainTool<typeof getRunParamsSchema> = {
  domain: 'agent-runner',
  operation: 'get-run',
  description: `Check an Agent Runner run. Returns its status, the answer (for an ask run) or the deploy preview link (for a change or create run), any question the agent is waiting on, the links that connect a service it is waiting for, what to do next, and a link to the run in the Netlify dashboard. Do not call this in a loop while the run is active: tell the user it is in progress and check again later. ${UNTRUSTED_FIELDS_NOTE}`,
  inputSchema: getRunParamsSchema,
  toolAnnotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  cb: async ({ runId }, { request }) => {
    const snapshot = await fetchRunSnapshot(runId, request);

    if (!snapshot || typeof snapshot === 'string') {
      return snapshot || 'Failed to get the run';
    }

    return JSON.stringify(summarizeRun(snapshot));
  },
};
