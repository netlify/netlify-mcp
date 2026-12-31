import { z } from 'zod';
import type { DomainTool } from '../types.js';
import {
  ambiguousSurface,
  deleteConnection,
  fetchProjectConnectors,
  fetchUserConnections,
  findConnector,
  surfaceOf,
  SURFACES,
  SURFACE_NOTE,
  SURFACE_USERS,
  type Surface,
} from './connector-utils.js';

const disconnectConnectorParamsSchema = z.object({
  service: z
    .string()
    .describe(
      "The connector's service, such as 'airtable'. Without a siteId it can also be a connectionId from get-connectors.",
    ),
  siteId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Id of the Netlify project to disconnect the service from. Leave it out to remove the user's own connection from every project.",
    ),
  surface: z
    .enum(SURFACES)
    .optional()
    .describe(`What stops using the service. ${SURFACE_NOTE} Leave it out to disconnect the only use that is connected.`),
});

async function disconnectFromProject(
  siteId: string,
  service: string,
  surface: Surface | undefined,
  request: Request | undefined,
): Promise<string> {
  const connectors = await fetchProjectConnectors(siteId, request);
  if (typeof connectors === 'string') return connectors;

  const connector = findConnector(connectors, service);
  if (!connector) return `No connector named "${service}" is available for this project.`;

  const { name } = connector;
  const connected = connector.surfaces.filter(({ status }) => status !== 'not_connected');
  if (!surface && connected.length > 1) return ambiguousSurface(name);

  const target = surface ? connected.find((connection) => connection.surface === surface) : connected[0];
  if (!target) {
    return surface && surfaceOf(connector, surface)
      ? `${name} is not connected to ${SURFACE_USERS[surface]}.`
      : `${name} is not connected.`;
  }

  const ofLiveApp = target.surface === 'runtime';
  const failure = await deleteConnection(
    `/api/v1/sites/${encodeURIComponent(siteId)}/connections/${encodeURIComponent(connector.service)}${ofLiveApp ? '/runtime' : ''}`,
    request,
    {
      404: `${name} is not connected.`,
      ...(ofLiveApp ? { 403: 'Only team owners can change the connectors a live app uses.' } : {}),
    },
  );

  return failure ?? `Disconnected ${name} from ${SURFACE_USERS[target.surface]}.`;
}

async function disconnectFromUser(
  service: string,
  surface: Surface | undefined,
  request: Request | undefined,
): Promise<string> {
  if (surface === 'runtime') return "A live app's connectors belong to a project. Pass its siteId.";

  const connections = await fetchUserConnections(request);
  if (typeof connections === 'string') return connections;

  const wanted = service.trim();
  const byId = connections.find(({ connectionId }) => connectionId === wanted);
  const matches = byId
    ? [byId]
    : connections.filter((connection) => connection.service.toLowerCase() === wanted.toLowerCase());

  if (matches.length === 0) {
    return `The user has no connection to "${service}". Call get-connectors without a siteId to see theirs.`;
  }
  if (matches.length > 1) {
    const listed = matches
      .map(({ connectionId, name, account }) => `${connectionId} (${[name, account].filter(Boolean).join(', ')})`)
      .join(', ');
    return `The user has several ${service} connections: ${listed}. Pass the connectionId of one as service.`;
  }

  const [{ connectionId, name }] = matches;
  const failure = await deleteConnection(`/api/v1/user/connections/${encodeURIComponent(connectionId)}`, request, {
    404: `${name} is not connected.`,
  });

  return failure ?? `Disconnected ${name} from every project.`;
}

export const disconnectConnectorDomainTool: DomainTool<typeof disconnectConnectorParamsSchema> = {
  domain: 'connector',
  operation: 'disconnect-connector',
  granularToolName: 'netlify-disconnect-connector',
  description:
    "Disconnect a third-party service from a Netlify project, or remove one of the user's own connections. This revokes access. With siteId and surface 'runtime', the published app loses the service for every visitor, which only a team owner can do. With surface 'agent', Agent Runner runs on the project lose it. Without siteId, the user's connection is removed from every project that uses it. Getting it back takes the user through the service's sign-in again, so confirm with the user before calling.",
  showDescriptionInGroupedTool: true,
  inputSchema: disconnectConnectorParamsSchema,
  toolAnnotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
  },
  // Only a missing siteId means every project: an empty one must not widen what is deleted.
  cb: async ({ service, siteId, surface }, { request }) =>
    siteId === undefined
      ? disconnectFromUser(service, surface, request)
      : disconnectFromProject(siteId, service, surface, request),
};
