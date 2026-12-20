/**
 * String-aware JSONC comment and trailing-comma stripper.
 * Preserves comment-like sequences (e.g. URLs `http://...`) and commas inside
 * double-quoted JSON strings.
 */
export function stripJsonc(input: string): string {
  let withoutComments = "";
  let index = 0;
  let inString = false;
  let escaped = false;

  while (index < input.length) {
    const ch = input[index];
    const next = input[index + 1];

    if (inString) {
      withoutComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      index += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      withoutComments += " ";
      index += 2;
      while (index < input.length && input[index] !== "\n") {
        index += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      let replacement = " ";
      index += 2;
      let closed = false;
      while (index < input.length) {
        if (input[index] === "*" && input[index + 1] === "/") {
          closed = true;
          index += 2;
          break;
        }
        if (input[index] === "\n") replacement += "\n";
        index += 1;
      }
      if (!closed) {
        throw new SyntaxError("unterminated block comment");
      }
      withoutComments += replacement;
      continue;
    }

    withoutComments += ch;
    index += 1;
  }

  let output = "";
  index = 0;
  inString = false;
  escaped = false;

  while (index < withoutComments.length) {
    const ch = withoutComments[index];
    if (inString) {
      output += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      output += ch;
      index += 1;
      continue;
    }

    if (ch === ",") {
      let look = index + 1;
      while (look < withoutComments.length && /\s/.test(withoutComments[look]!)) {
        look += 1;
      }
      const nextToken = withoutComments[look];
      if (nextToken === "}" || nextToken === "]") {
        index += 1;
        continue;
      }
    }

    output += ch;
    index += 1;
  }

  return output;
}

export function parseJsonc(
  raw: string,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  try {
    return { ok: true, value: JSON.parse(stripJsonc(raw)) };
  } catch (error) {
    if (error instanceof SyntaxError && error.message === "unterminated block comment") {
      return { ok: false, reason: "unterminated block comment" };
    }
    return { ok: false, reason: "malformed JSONC" };
  }
}
