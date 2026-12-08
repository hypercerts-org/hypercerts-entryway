const RESERVED_TAG_KEYS = new Set(["$date", "$map", "$object"]);
function encodeObject(record: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [key, encode(item)]),
  );
}
/** Values used by the concrete OAuth provider include nested Dates and Maps. */
function encode(value: unknown): unknown {
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof Map)
    return {
      $map: [...value].map(([key, item]) => [encode(key), encode(item)]),
    };
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === "object") {
    const encoded = encodeObject(value as Record<string, unknown>);
    const keys = Object.keys(encoded);
    if (keys.length === 1 && RESERVED_TAG_KEYS.has(keys[0]!))
      return { $object: encoded };
    return encoded;
  }
  return value;
}
function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1 && typeof record.$date === "string")
      return new Date(record.$date);
    if (keys.length === 1 && Array.isArray(record.$map))
      return new Map(
        record.$map.map((entry: unknown) => {
          if (!Array.isArray(entry) || entry.length !== 2)
            throw new Error("InvalidStoredMap");
          return [decode(entry[0]), decode(entry[1])];
        }),
      );
    if (
      keys.length === 1 &&
      record.$object &&
      typeof record.$object === "object" &&
      !Array.isArray(record.$object)
    )
      return Object.fromEntries(
        Object.entries(record.$object as Record<string, unknown>).map(
          ([key, item]) => [key, decode(item)],
        ),
      );
    return Object.fromEntries(
      Object.entries(record).map(([key, item]) => [key, decode(item)]),
    );
  }
  return value;
}
export const serialize = (value: unknown): string =>
  JSON.stringify(encode(value));
export const deserialize = (value: string): unknown =>
  decode(JSON.parse(value) as unknown);
