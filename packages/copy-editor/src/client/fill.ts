/** Replace each `{name}` with its value. A name with no value stays as written. */
export function fillTemplate(
  text: string,
  values: Record<string, string>,
): string {
  return text.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (all, name: string) =>
    Object.hasOwn(values, name) ? values[name]! : all,
  );
}
