const maxBytes = 16 * 1024;
const maxKeys = 32;
const maxValueLength = 1024;
const appKey = /^TEST_[A-Z][A-Z0-9_]{0,58}(?![\s\S])/;
const literalValue = /^[A-Za-z0-9_./:@%+,=~-]*(?![\s\S])/;

export type ProjectTestEnvInput =
  | { readonly kind: "decoded"; readonly variables: Readonly<Record<string, string>> }
  | { readonly kind: "unsupported"; readonly reason: "contract" | "size" | "syntax" | "key" | "duplicate" };

/** Decode already-acquired bytes, not a path. This narrow test-input format is
 * not full dotenv: only explicitly approved TEST_* names and literal ASCII
 * values. No evaluation, inherited environment, IO, logging, or launch.
 * The caller must preserve custody of the private decoded values. */
export function decodeProjectTestEnvInput(
  bytes: Uint8Array,
  allowedKeys: readonly string[],
): ProjectTestEnvInput {
  if (!allowedKeys.length || allowedKeys.length > maxKeys
      || !Array.from(allowedKeys).every(key => typeof key === "string" && appKey.test(key))
      || new Set(allowedKeys).size !== allowedKeys.length) {
    return { kind: "unsupported", reason: "contract" };
  }
  if (bytes.byteLength > maxBytes) return { kind: "unsupported", reason: "size" };
  // Validate before decoding: no BOM, Unicode confusables or control bytes.
  for (const byte of bytes) {
    if (byte !== 10 && byte !== 13 && (byte < 32 || byte > 126)) {
      return { kind: "unsupported", reason: "syntax" };
    }
  }
  const allowed = new Set(allowedKeys);
  const variables: Record<string, string> = Object.create(null);
  const lines = new TextDecoder().decode(bytes).split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = index < lines.length - 1 && raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") continue;
    const equals = line.indexOf("=");
    if (equals < 1) return { kind: "unsupported", reason: "syntax" };
    const key = line.slice(0, equals);
    const value = line.slice(equals + 1);
    if (!allowed.has(key)) return { kind: "unsupported", reason: "key" };
    if (value.length > maxValueLength) return { kind: "unsupported", reason: "size" };
    if (!literalValue.test(value)) return { kind: "unsupported", reason: "syntax" };
    if (Object.hasOwn(variables, key)) return { kind: "unsupported", reason: "duplicate" };
    variables[key] = value;
  }
  return { kind: "decoded", variables: Object.freeze(variables) };
}
