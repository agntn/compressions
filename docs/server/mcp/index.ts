import { toToolkitTools } from "@agntn/tools/toolkit";
import { defineMcpHandler, getMcpTools } from "@nuxtjs/mcp-toolkit/server";
import { serverInfo } from "../../../src/server-info.ts";
import { compressionTools } from "../utils/compression-tools.ts";

const compressionMcpTools = toToolkitTools(serverInfo, compressionTools);

/** Introduces itself like `compressions mcp`, and serves its tools after the Docus page tools. */
export default defineMcpHandler({
  ...serverInfo,
  tools: async (event) => [...(await getMcpTools({ event })), ...compressionMcpTools],
});
