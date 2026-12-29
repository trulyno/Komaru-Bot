import { chessEndpoints } from './chess';
import { ExternalDefinition } from './define';

/** All endpoints that use real APIs. They can only be added here, never from Discord. */
export const externalDefinitions: ExternalDefinition[] = [...chessEndpoints];
