import { authenticatedFetch, getAPIJSONResult, NetlifyApiError } from '../../utils/api-networking.js';
import type {
  NetlifyConnectionState,
  NetlifySiteConnection,
  NetlifySiteConnectionsResponse,
  NetlifySiteResponse,
  NetlifyUserConnectionsResponse,
} from '../../utils/api-types.js';

export const SURFACES = ['agent', 'runtime'] as const;
export type Surface = (typeof SURFACES)[number];
export type ConnectionStatus = 'connected' | 'needs_reconnecting' | 'not_connected';

export const SURFACE_USERS: Record<Surface, string> = {
  agent: 'agent runs',
  runtime: 'the live app',
};

// Repeated in field descriptions: the grouped tool surface shows only those, not per-operation ones.
export const SURFACE_NOTE =
  "'agent' is what Agent Runner runs use while they build and test the app. 'runtime' is what the published app uses for every visitor.";

export const UNAVAILABLE_MESSAGE =
  'Connectors are not enabled for this project, or the project was not found. Check the siteId.';

export interface SurfaceConnection {
  surface: Surface;
  status: ConnectionStatus;
  account: string | null;
  connectedAt: string | null;
}

export type ConnectWith = 'sign_in' | 'key' | 'fields';

export interface ProjectConnector {
  service: string;
  name: string;
  surfaces: SurfaceConnection[];
  connectsWith: Record<Surface, ConnectWith>;
}

export interface UserConnection {
  connectionId: string;
  service: string;
  name: string;
  status: ConnectionStatus;
  account: string | null;
  connectedAt: string | null;
  projects: string[];
  hiddenProjects: number;
}

export const connectorsPageUrl = (siteName: string) => `https://app.netlify.com/projects/${siteName}/connections`;

// The page opens the connector's connect dialog. The user starts the service's sign-in there.
export const connectUrl = (siteName: string, service: string, surface: Surface) =>
  `${connectorsPageUrl(siteName)}?${new URLSearchParams({ connector: service, surface, source: 'mcp' }).toString()}`;

const CONNECT_ACTIONS: Record<ConnectWith, (name: string) => string> = {
  sign_in: (name) => `sign in to ${name} and approve access`,
  key: (name) => `paste your ${name} API key`,
  fields: (name) => `enter your ${name} credentials`,
};

export const connectSteps = ({ connectsWith: ways, name }: ProjectConnector, { status, surface }: SurfaceConnection) => {
  const action = CONNECT_ACTIONS[ways[surface]](name);
  // A connection that stopped working keeps its row, and the page opens that row, not the dialog.
  const steps =
    status === 'needs_reconnecting'
      ? `Open the url. In ${name}'s row there, choose Reconnect ${name}, then ${action}.`
      : `Open the url. In the dialog that opens there, ${action}.`;
  return surface === 'runtime' ? `${steps} Only a team owner can connect the live app.` : steps;
};

export const ambiguousSurface = (name: string) =>
  `${name} serves agent runs and the live app. Pass surface 'agent' or 'runtime'.`;

const statusOf = ({ connected, needs_reconsent: needsReconsent }: NetlifyConnectionState): ConnectionStatus => {
  if (!connected) return 'not_connected';
  return needsReconsent ? 'needs_reconnecting' : 'connected';
};

const toSurfaceConnection = (surface: Surface, state: NetlifyConnectionState): SurfaceConnection => ({
  surface,
  status: statusOf(state),
  account: state.external_label ?? null,
  connectedAt: state.connected_at ?? null,
});

const connectsWith = (state: NetlifyConnectionState | undefined, fields = false): ConnectWith => {
  if (fields) return 'fields';
  return state?.auth === 'token' ? 'key' : 'sign_in';
};

const toProjectConnector = (connection: NetlifySiteConnection): ProjectConnector => {
  const surfaces = connection.surfaces ?? [];
  // A connection listed without surfaces carries the agent's state itself.
  const agent = surfaces.find(({ name }) => name === 'agent') ?? connection;
  const runtime = surfaces.find(({ name }) => name === 'runtime');

  return {
    service: connection.service,
    name: connection.name ?? connection.service,
    surfaces: [toSurfaceConnection('agent', agent), ...(runtime ? [toSurfaceConnection('runtime', runtime)] : [])],
    connectsWith: {
      // The page asks for a form of credentials for agent runs only.
      agent: connectsWith(agent, connection.auth_style === 'fields'),
      runtime: connectsWith(runtime),
    },
  };
};

const unavailable = (response: Response) => {
  if (response.status === 404) return UNAVAILABLE_MESSAGE;
  throw new NetlifyApiError(response.status);
};

// A 404 comes back as UNAVAILABLE_MESSAGE and other failures throw, so callers narrow the string.
export async function fetchProjectConnectors(
  siteId: string,
  request: Request | undefined,
): Promise<ProjectConnector[] | string> {
  const body = await getAPIJSONResult<NetlifySiteConnectionsResponse | string>(
    `/api/v1/sites/${encodeURIComponent(siteId)}/connections`,
    {},
    { failureCallback: unavailable },
    request,
  );

  if (!body || typeof body === 'string') return body || 'Failed to list the connectors';
  return (body.connections ?? []).map(toProjectConnector);
}

export async function fetchSiteName(siteId: string, request: Request | undefined): Promise<{ name: string } | string> {
  const site = await getAPIJSONResult<NetlifySiteResponse | string>(
    `/api/v1/sites/${encodeURIComponent(siteId)}`,
    {},
    { failureCallback: unavailable },
    request,
  );

  if (!site || typeof site === 'string') return site || 'Failed to get the project';
  return site.name ? { name: site.name } : 'Failed to get the project';
}

export async function fetchUserConnections(request: Request | undefined): Promise<UserConnection[] | string> {
  const body = await getAPIJSONResult<NetlifyUserConnectionsResponse | string>(
    '/api/v1/user/connections',
    {},
    {
      failureCallback: (response) => {
        if (response.status === 403) {
          return "This login can't read the user's own connections. Pass a siteId to work with a project's connectors.";
        }
        throw new NetlifyApiError(response.status);
      },
    },
    request,
  );

  if (!body || typeof body === 'string') return body || "Failed to list the user's connections";
  return (body.connections ?? []).map((connection) => ({
    connectionId: connection.connection_id,
    service: connection.service,
    name: connection.name ?? connection.service,
    status: connection.needs_reconsent ? 'needs_reconnecting' : 'connected',
    account: connection.external_label ?? null,
    connectedAt: connection.connected_at ?? null,
    projects: (connection.used_in ?? []).flatMap(({ projects = [] }) => projects.map(({ name }) => name)),
    hiddenProjects: (connection.used_in ?? []).reduce((total, { hidden_count: hidden = 0 }) => total + hidden, 0),
  }));
}

export const findConnector = (connectors: ProjectConnector[], service: string) => {
  const wanted = service.trim().toLowerCase();
  return connectors.find(
    (connector) => connector.service.toLowerCase() === wanted || connector.name.toLowerCase() === wanted,
  );
};

export const surfaceOf = (connector: ProjectConnector, surface: Surface) =>
  connector.surfaces.find((connection) => connection.surface === surface);

// Null once the connection is gone, or a message to return as-is. A 5xx throws so the tool
// wrapper records it as a failure, and so does a remote 401, as getAPIJSONResult does.
export async function deleteConnection(
  path: string,
  request: Request | undefined,
  messages: Partial<Record<number, string>>,
): Promise<string | null> {
  const response = await authenticatedFetch(path, { method: 'DELETE' }, request);

  if (response.ok) return null;
  if (response.status >= 500 || (response.status === 401 && request)) throw new NetlifyApiError(response.status);
  return messages[response.status] ?? `Failed to disconnect: ${response.status}`;
}
