import { connectConnectorDomainTool } from './connect-connector.js';
import { disconnectConnectorDomainTool } from './disconnect-connector.js';
import { getConnectorsDomainTool } from './get-connectors.js';

export const connectorDomainTools = [getConnectorsDomainTool, connectConnectorDomainTool, disconnectConnectorDomainTool];
