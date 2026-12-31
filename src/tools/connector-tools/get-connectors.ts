import { z } from 'zod';
import type { DomainTool } from '../types.js';
import { fetchProjectConnectors, fetchUserConnections, SURFACE_NOTE } from './connector-utils.js';

const getConnectorsParamsSchema = z.object({
  siteId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Id of the Netlify project whose connectors to list. Leave it out to list the user's own connections across projects.",
    ),
});

export const getConnectorsDomainTool: DomainTool<typeof getConnectorsParamsSchema> = {
  domain: 'connector',
  operation: 'get-connectors',
  granularToolName: 'netlify-get-connectors',
  description: `List connectors: the third-party services, such as Airtable, Resend or Linear, that a Netlify project or the user has connected. With siteId, returns one entry per connected use of a service in that project, with its status and the connected account. ${SURFACE_NOTE} Without siteId, returns the user's own connections, each with a connectionId and the projects that use it. Services that could be connected but are not are left out.`,
  inputSchema: getConnectorsParamsSchema,
  toolAnnotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  cb: async ({ siteId }, { request }) => {
    if (siteId === undefined) {
      const connections = await fetchUserConnections(request);
      return typeof connections === 'string' ? connections : JSON.stringify(connections);
    }

    const connectors = await fetchProjectConnectors(siteId, request);
    if (typeof connectors === 'string') return connectors;

    return JSON.stringify(
      connectors.flatMap(({ service, name, surfaces }) =>
        surfaces.filter(({ status }) => status !== 'not_connected').map((surface) => ({ service, name, ...surface })),
      ),
    );
  },
};
