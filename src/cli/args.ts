/** Pull a flag's value from `--flag=value` or the following argv token. */
function takeValue(
  inline: string | undefined,
  argv: string[],
  index: number,
  display: string,
): { value: string; next: number } {
  if (inline !== undefined) return { value: inline, next: index };
  const next = argv[index + 1];
  // A token like `-1` or `-0.5` is a value (negative number), not a flag.
  if (next === undefined || (isFlagToken(next) && !/^-[\d.]/.test(next))) {
    throw new Error(`flag ${display} requires a value`);
  }
  return { value: next, next: index + 1 };
}
