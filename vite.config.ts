import { readFileSync } from "node:fs";
import oxfmt from "@agntn/ox/oxfmt";
import oxlint from "@agntn/ox/oxlint";
import { defineConfig } from "vite-plus";

const [severity, options] = oxlint.rules["typescript/prefer-readonly-parameter-types"];

const { compilerOptions } = JSON.parse(
  readFileSync(new URL("tsconfig.json", import.meta.url), "utf8"),
) as { compilerOptions: { target?: string; verbatimModuleSyntax?: boolean } };

/** Root tsconfig for every transform: docs/tsconfig.json only points at a `.nuxt/` CI never has. */
const transformOverride: object = {
  tsconfig: {
    compilerOptions: {
      target: compilerOptions.target,
      verbatimModuleSyntax: compilerOptions.verbatimModuleSyntax,
    },
  },
};

export default defineConfig({
  oxc: { ...transformOverride },
  fmt: { ...oxfmt, ignorePatterns: ["docs", ".scratch"] },
  lint: {
    ...oxlint,
    rules: {
      ...oxlint.rules,
      "typescript/prefer-readonly-parameter-types": [
        severity,
        {
          ...options,
          allow: [
            ...options.allow,
            /* Decoders write into the output, move the readers and adapt the models: mutable by design. */
            {
              from: "file",
              name: [
                "BackwardReader",
                "Block",
                "Blocks",
                "Compression",
                "CompressionCandidate",
                "CompressionContainer",
                "CompressionInfo",
                "CompressionOption",
                "CompressionSpec",
                "Decompressed",
                "Deflater",
                "Details",
                "ForwardBits",
                "FrameState",
                "LiteralCursor",
                "IdentifyCandidate",
                "InflateReader",
                "LengthProbabilities",
                "LengthRun",
                "MetaBlock",
                "LsbReader",
                "LsbWriter",
                "LzmaEncoder",
                "LzmaModel",
                "MsbReader",
                "MsbWriter",
                "Output",
                "RangeDecoder",
                "RangeEncoder",
                "Sorted",
                "StreamState",
              ],
            },
            { from: "package", name: ["OmpResultView"], package: "@agntn/tools" },
          ],
        },
      ],
    },
    ignorePatterns: ["docs", ".scratch"],
  },
});
