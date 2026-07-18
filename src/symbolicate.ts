// Stack-trace symbolication.
//
// Takes a minified React Native stack trace (as produced by V8/Hermes error
// stacks) plus a parsed source map, and rewrites each frame's
// `bundle:line:column` coordinates back to the original source location.

import type { SourceMapConsumer } from "source-map";

// Matches the trailing `line:column` of a stack frame, capturing an optional
// leading location/function label so we can preserve the rest of the line.
//
// Handles the common shapes:
//   at fn (main.jsbundle:123:456)
//   at main.jsbundle:123:456
//   at fn (address at main.jsbundle:123:456)   <- Hermes bytecode frames
const FRAME_RE = /(\b[^\s():]+):(\d+):(\d+)/;

export interface SymbolicateResult {
  stack: string;
  /** Number of frames whose coordinates were successfully mapped. */
  mapped: number;
}

/** Symbolicate a single frame's `line:column`, returning original coordinates. */
function mapFrame(
  consumer: SourceMapConsumer,
  line: number,
  column: number,
): { source: string; line: number; column: number; name: string | null } | null {
  const pos = consumer.originalPositionFor({ line, column });
  if (pos.source == null || pos.line == null) return null;
  return {
    source: pos.source,
    line: pos.line,
    column: pos.column ?? 0,
    name: pos.name ?? null,
  };
}

/**
 * Rewrite every mappable frame in a raw stack string. Frames that cannot be
 * mapped (e.g. native frames) are left untouched so no information is lost.
 */
export function symbolicateStack(
  consumer: SourceMapConsumer,
  rawStack: string,
): SymbolicateResult {
  let mapped = 0;

  const stack = rawStack
    .split("\n")
    .map((frameLine) => {
      const match = frameLine.match(FRAME_RE);
      if (!match) return frameLine;

      const line = Number(match[2]);
      const column = Number(match[3]);
      const orig = mapFrame(consumer, line, column);
      if (!orig) return frameLine;

      mapped++;
      // Replace only the coordinate token so surrounding text (the "at ",
      // function name, and any parentheses) is preserved.
      const location = `${orig.source}:${orig.line}:${orig.column}`;
      return frameLine.replace(match[0], location);
    })
    .join("\n");

  return { stack, mapped };
}
