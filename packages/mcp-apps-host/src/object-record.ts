/**
 * The one plain-object guard this package's readers take on an `unknown`: not `null`, not an array, not a scalar. Its
 * members stay `unknown` until the reader at the call site narrows the one it reads. (`block-ui.ts`'s `isJsonObject` is
 * the other guard here, and only for a value already typed `JsonValue`.) Internal: not exported from the package.
 */
export function isObjectRecord(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
