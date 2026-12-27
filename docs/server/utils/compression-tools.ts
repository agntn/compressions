import { limitedTools } from "../../../src/mcp.ts";

/** What one call fits in a 128 MB isolate: a ten layer peel at these limits peaks under 48 MB of heap. */
const WORKER_LIMITS = { input: 262_144, output: 4 * 1024 * 1024, shown: 256 * 1024 } as const;

export const compressionTools = limitedTools(WORKER_LIMITS);
