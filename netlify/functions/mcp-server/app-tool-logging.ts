import { NetlifyApiError, NetlifyUnauthError } from '../../../src/utils/api-networking.ts';
import { log } from './logger.ts';

// Match the domain tools' failure severity, with the tool name as the operation.
export async function withToolLogging<T>(toolName: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof NetlifyUnauthError) throw err;
    if (err instanceof NetlifyApiError && err.status < 500) {
      log.warn('tool operation client error', { operation: toolName, toolName, status: err.status });
    } else {
      log.error('tool operation failed', { operation: toolName, toolName, err });
    }
    throw err;
  }
}
