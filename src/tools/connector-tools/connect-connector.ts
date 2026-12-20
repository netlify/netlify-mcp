import { z } from 'zod';
import type { DomainTool } from '../types.js';
import {
  ambiguousSurface,
  connectorsPageUrl,
  connectUrl,
  fetchProjectConnectors,
  fetchSiteName,
  findConnector,
  surfaceOf,
  SURFACES,
  SURFACE_NOTE,
  SURFACE_USERS,
} from './connector-utils.js';

const NEXT_STEP =
  "Give the user the url. It opens the project's Connectors page with the service ready to connect, and the user finishes there. When they say it is done, call connect-connector again with the same arguments to confirm. Don't call it in a loop.";

const connectConnectorParamsSchema = z.object({
  siteId: z.string().describe('Id of the Netlify project to connect the service to.'),
  service: z.string().describe("The connector's service, such as 'airtable' or 'resend'."),
  surface: z
    .enum(SURFACES)
    .optional()
    .describe(`What will use the service. ${SURFACE_NOTE} Leave it out to connect the only use that is left.`),
});

export const connectConnectorDomainTool: DomainTool<typeof connectConnectorParamsSchema> = {
  domain: 'connector',
  operation: 'connect-connector',
  granularToolName: 'netlify-connect-connector',
  description:
    "Connect a third-party service, such as Airtable or Resend, to a Netlify project. The user connects it in the Netlify dashboard, where they sign in to the service, so this changes nothing itself: it returns status 'pending' with the url to give the user, or status 'connected' when the service already is. Call it again once the user says they are done, to confirm. An Agent Runner run waiting for that service resumes on its own once it is connected.",
  showDescriptionInGroupedTool: true,
  inputSchema: connectConnectorParamsSchema,
  toolAnnotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  cb: async ({ siteId, service, surface }, { request }) => {
    const [site, connectors] = await Promise.all([
      fetchSiteName(siteId, request),
      fetchProjectConnectors(siteId, request),
    ]);
    if (typeof connectors === 'string') return connectors;
    if (typeof site === 'string') return site;

    const connector = findConnector(connectors, service);
    if (!connector) {
      return `No connector named "${service}" is available for ${site.name}. The user can see the ones that are at ${connectorsPageUrl(site.name)}`;
    }

    const { service: slug, name } = connector;
    const left = connector.surfaces.filter(({ status }) => status !== 'connected');
    if (!surface && left.length > 1) return ambiguousSurface(name);

    const target = surface ? surfaceOf(connector, surface) : left[0];
    if (surface && !target) return `${name} can't be connected to ${SURFACE_USERS[surface]}.`;
    if (!target) return JSON.stringify({ service: slug, name, status: 'connected' });
    if (target.status === 'connected') {
      return JSON.stringify({ service: slug, name, surface: target.surface, status: 'connected' });
    }

    return JSON.stringify({
      service: slug,
      name,
      surface: target.surface,
      status: 'pending',
      url: connectUrl(site.name, slug, target.surface),
      nextStep: NEXT_STEP,
    });
  },
};
