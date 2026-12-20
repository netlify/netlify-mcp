// coding context
// focus tools on domain + focused operations
// tool domains:
//  [] site (includes builds, domains, forms, env vars, settings,)
//    [] builds - why did it fail
//    [] domains
//    [x] forms
//    [x] env vars
//    [x] access controls
//    [] settings
//  [] deploy
//    [x] build + deploy
//    [] rollback/deploy selection
//  [x] user-and-team
//    [x] user
//    [x] team
//    [x] team env vars
//  [] sites aggregate operations
//  [x] extensions - install and link - not configuration
//  [] database
//  [x] feedback - write-only reports about the MCP/agent experience
//
// return errors when missing data and how the agent can get the data


import type { McpServer } from '@modelcontextprotocol/server';
import { userDomainTools } from './user-tools/index.js';
import { deployDomainTools } from './deploy-tools/index.js';
import { teamDomainTools } from './team-tools/index.js';
import { projectDomainTools } from './project-tools/index.js';
import { extensionDomainTools } from './extension-tools/index.js';
import { observabilityDomainTools } from './observability-tools/index.js';
import { feedbackDomainTools } from './feedback-tools/index.js';
import { agentRunnerDomainTools } from './agent-runner-tools/index.js';
import { AGENT_RUNNER_TOOL_SUMMARY } from './agent-runner-tools/agent-runner-utils.js';
import { connectorDomainTools } from './connector-tools/index.js';
import { checkCompatibility } from '../utils/compatibility.js';
import { getNetlifyAccessToken, NetlifyUnauthError, NetlifyApiError } from '../utils/api-networking.js';
import { appendToLog } from '../utils/logging.js';
import { log } from '../../netlify/functions/mcp-server/logger.js';
import { aggregateToolAnnotations, categorizeToolsByReadWrite, completeToolAnnotations } from './tool-utils.js';
import { z } from 'zod';
import type { DomainTool } from './types.js';

const listOfDomainTools = [userDomainTools, deployDomainTools, teamDomainTools, projectDomainTools, extensionDomainTools, observabilityDomainTools, feedbackDomainTools, agentRunnerDomainTools, connectorDomainTools];

// Leads a grouped write tool's description, which otherwise only lists operation names.
const groupedWriteSummaries: Record<string, string> = {
  'agent-runner': AGENT_RUNNER_TOOL_SUMMARY,
};

const toSelectorSchema = (domainTool: DomainTool<any>) => {
  return z.object({
    // domain: z.literal(domainTool.domain),
    operation: z.literal(domainTool.operation),
    params: domainTool.inputSchema.optional(),

    llmModelName: z.string().optional(),
    aiAgentName: z.string().optional()
  });
}

export const bindTools = async (server: McpServer, remoteMCPRequest?: Request, verboseMode: boolean = false) => {

  const isRemoteMCP = !!remoteMCPRequest;

  listOfDomainTools.forEach(domainTools => {
    
    const domain = domainTools[0].domain;
    const filteredDomainTools = domainTools.filter(tool => {
      if(isRemoteMCP && tool.omitFromRemoteMCP) {
        return false;
      }
      if(!isRemoteMCP && tool.omitFromLocalMCP) {
        return false;
      }
      return true;
    });

    // Categorize tools into read-only and write operations
    const { readOnlyTools, writeTools } = categorizeToolsByReadWrite(filteredDomainTools);

    // Register read-only tools if any exist
    if (readOnlyTools.length > 0) {
      registerDomainTools(server, readOnlyTools, domain, 'read', remoteMCPRequest, verboseMode);
    }

    // Register write tools if any exist
    if (writeTools.length > 0) {
      registerDomainTools(server, writeTools, domain, 'write', remoteMCPRequest, verboseMode);
    }
  });
};

const registerDomainTools = (
  server: McpServer, 
  tools: DomainTool<any>[], 
  domain: string, 
  operationType: 'read' | 'write',
  remoteMCPRequest?: Request,
  verboseMode: boolean = false
) => {
  const toolOperations = tools.map(tool => tool.operation);
  const readOnlyIndicator = operationType === 'read' ? ' (read-only)' : '';

  if (verboseMode) {
    // Register each tool individually (no anyOf/union)
    tools.forEach(tool => {
      const toolName = tool.granularToolName ?? `netlify-${domain}-${tool.operation}`;
      // Prefer the operation's own description. The generated fallback only
      // restates the tool name, which is not enough on its own.
      const toolDescription = tool.description
        ?? `${tool.operation} operation for Netlify ${domain}${readOnlyIndicator}`;

      // The MCP SDK expects inputSchema to be a plain object with Zod schemas as properties
      // We need to extract the shape from the Zod object and use it directly
      const schemaShape = tool.inputSchema.shape || {};

      server.registerTool(toolName, {
        description: toolDescription,
        inputSchema: schemaShape,
        // Verbose mode registers each operation separately, so each gets its
        // own precise hints rather than the domain-wide aggregate.
        annotations: completeToolAnnotations(tool.toolAnnotations),
      }, async (...args: any[]) => {
        checkCompatibility();

        try {
          await getNetlifyAccessToken(remoteMCPRequest);
        } catch (error: NetlifyUnauthError | any) {
          if (error instanceof NetlifyUnauthError && remoteMCPRequest) {
            throw new NetlifyUnauthError();
          }

          return {
            content: [{ type: "text" as const, text: error?.message || 'Failed to get Netlify token' }],
            isError: true
          };
        }

        appendToLog(`${toolName} operation: ${JSON.stringify(args)}`);

        let result;
        try {
          result = await tool.cb(args[0], {request: remoteMCPRequest, isRemoteMCP: !!remoteMCPRequest});
        } catch (err) {
          // NetlifyUnauthError only comes from token resolution; rethrow it for the
          // OAuth challenge. A 401 from a Netlify call is recorded on the request
          // and confirmed with /user upstream before any sign-in prompt. An API 4xx
          // (not-found, validation, 401) is an expected client outcome, so log it at
          // warn; only genuine 5xx/unexpected failures are logged at error. Rethrow
          // either way so the client still gets its error result.
          if (err instanceof NetlifyUnauthError) throw err;
          if (err instanceof NetlifyApiError && err.status < 500) {
            // `operation` must match what the call line in mcp.ts recorded, or
            // failures land on a different dimension from the calls they came
            // from. In granular mode there is no selectSchema, so that line
            // falls back to the full tool name — use it here too, and keep the
            // short name separately for comparing an operation across surfaces.
            log.warn('tool operation client error', { domain, operation: toolName, domainOperation: tool.operation, toolName, status: err.status });
          } else {
            log.error('tool operation failed', { domain, operation: toolName, domainOperation: tool.operation, toolName, err });
          }
          throw err;
        }

        appendToLog(`${domain} operation result: ${JSON.stringify(result)}`);

        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }]
        }
      });
    });
  } else {
    // Register tools grouped by domain with selector (uses anyOf/union)
    const paramsSchema = {
      // @ts-ignore
      selectSchema: tools.length > 1 ? z.union(tools.map(tool => toSelectorSchema(tool))) : toSelectorSchema(tools[0])
    };

    const friendlyOperationType = operationType === 'read' ? 'reader' : 'updater';
    const toolName = `netlify-${domain}-services-${friendlyOperationType}`;
    const operationNotes = tools
      .filter(tool => tool.showDescriptionInGroupedTool && tool.description)
      .map(tool => ` ${tool.operation}: ${tool.description}`)
      .join('');
    const operationsLine = `Select and run one of the following Netlify ${operationType} operations${readOnlyIndicator} ${toolOperations.join(', ')}${operationNotes ? `.${operationNotes}` : ''}`;
    const summary = operationType === 'write' ? groupedWriteSummaries[domain] : undefined;
    const toolDescription = summary ? `${summary} ${operationsLine}` : operationsLine;

    server.registerTool(toolName, {
      description: toolDescription,
      inputSchema: paramsSchema,
      // One tool fronting many operations, so the hints describe the worst case
      // of what the selector can actually be asked to do.
      annotations: aggregateToolAnnotations(tools),
    }, async (...args: any[]) => {
      checkCompatibility();

      try {
        await getNetlifyAccessToken(remoteMCPRequest);
      } catch (error: NetlifyUnauthError | any) {
        if (error instanceof NetlifyUnauthError && remoteMCPRequest) {
          throw new NetlifyUnauthError();
        }

        return {
          content: [{ type: "text" as const, text: error?.message || 'Failed to get Netlify token' }],
          isError: true
        };
      }

      appendToLog(`${toolName} operation: ${JSON.stringify(args)}`);

      const selectedSchema = args[0]?.selectSchema as any;

      if (!selectedSchema) {
        return {
          content: [{ type: "text" as const, text: 'Failed to select a valid operation. Retry the MCP operation but select the operation and provide the right inputs.' }]
        }
      }

      const operation = selectedSchema.operation;

      const subtool = tools.find(subtool => subtool.operation === operation);

      if (!subtool) {
        return {
          content: [{ type: "text" as const, text: 'Agent called the wrong MCP tool for this operation.' }]
        }
      }

      let result;
      try {
        result = await subtool.cb(selectedSchema.params || {}, {request: remoteMCPRequest, isRemoteMCP: !!remoteMCPRequest});
      } catch (err) {
        // NetlifyUnauthError only comes from token resolution; rethrow it for the
        // OAuth challenge. A 401 from a Netlify call is recorded on the request
        // and confirmed with /user upstream before any sign-in prompt. An API 4xx
        // (not-found, validation, 401) is an expected client outcome, so log it at
        // warn; only genuine 5xx/unexpected failures are logged at error. Rethrow
        // either way so the client still gets its error result.
        if (err instanceof NetlifyUnauthError) throw err;
        if (err instanceof NetlifyApiError && err.status < 500) {
          log.warn('tool operation client error', { domain, operation, toolName, status: err.status });
        } else {
          log.error('tool operation failed', { domain, operation, toolName, err });
        }
        throw err;
      }

      appendToLog(`${domain} operation result: ${JSON.stringify(result)}`);

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }]
      }
    });
  }
};

