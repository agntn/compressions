import { serverCardHook } from "@agntn/tools/toolkit";
import { serverInfo } from "../../../src/server-info.ts";
import { compressionTools } from "../utils/compression-tools.ts";

/** Docus can find the page tools on its own, but not the ones the handler adds at request time. */
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook(
    "agent-discovery:mcp-server-card",
    serverCardHook(serverInfo, compressionTools),
  );
});
