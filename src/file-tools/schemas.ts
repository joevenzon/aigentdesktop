import { z } from "zod";

const requiredPath = z
  .string()
  .min(1)
  .describe("Absolute path or path relative to the first workspace folder.");
const optionalPath = requiredPath
  .optional()
  .describe("Search/list path; omitted means the first workspace folder.");
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

// Strict objects prevent callers from inventing flags that could relax the
// workspace filesystem policy. Defaults remain consistent across tool surfaces.
export const schemas = {
  read: z.strictObject({
    path: requiredPath,
    offset: positiveInteger.default(1).describe("First text line to read (1-based)."),
    limit: positiveInteger
      .default(2_000)
      .describe("Maximum text lines; the 51,200-byte ceiling also applies."),
  }),
  edit: z.strictObject({
    path: requiredPath,
    edits: z
      .array(
        z.strictObject({
          oldText: z.string().min(1).describe("Exact, unique text in the original file."),
          newText: z.string().describe("Replacement text; may be empty."),
        }),
      )
      .min(1)
      .describe("Nonintersecting replacements, all matched against the original file."),
  }),
  write: z.strictObject({
    path: requiredPath,
    content: z.string().describe("Complete UTF-8 content to write."),
  }),
  grep: z.strictObject({
    pattern: z
      .string()
      .refine(
        (value) => !/[\r\n]/u.test(value),
        "Patterns must be line-oriented; embedded newlines are unsupported.",
      )
      .describe("Ripgrep regex, or a fixed string when literal is true."),
    path: optionalPath,
    glob: z
      .string()
      .min(1)
      .optional()
      .describe("Filename glob, or slash-containing glob relative to the search directory."),
    ignoreCase: z.boolean().default(false).describe("Match case insensitively."),
    literal: z.boolean().default(false).describe("Use fixed-string matching instead of regex."),
    context: z
      .number()
      .int()
      .min(0)
      .max(1_000)
      .default(0)
      .describe("Before/after context lines (maximum 1,000)."),
    limit: positiveInteger
      .default(100)
      .describe("Global maximum matching lines across all files, excluding context."),
  }),
  find: z.strictObject({
    pattern: z
      .string()
      .min(1)
      .describe("Glob; without '/' matches filenames at any depth, otherwise relative paths."),
    path: optionalPath,
    limit: positiveInteger.default(1_000).describe("Maximum regular files to return."),
  }),
  ls: z.strictObject({
    path: optionalPath,
    limit: positiveInteger.default(500).describe("Maximum immediate entries to return."),
  }),
};

export type ReadInput = z.infer<typeof schemas.read>;
export type WriteInput = z.infer<typeof schemas.write>;
export type EditInput = z.infer<typeof schemas.edit>;
export type GrepInput = z.infer<typeof schemas.grep>;
export type FindInput = z.infer<typeof schemas.find>;
export type LsInput = z.infer<typeof schemas.ls>;
export type ToolName = keyof typeof schemas;
