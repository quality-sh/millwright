// @provenance rule: rule_mw_patch_count
export function replaceExact(source: string, label: string, target: string, replacement: string) {
  const first = source.indexOf(target);
  const end = first + target.length;
  if (first < 0 || source.indexOf(target, end) !== -1) {
    const count = first < 0 ? 0 : source.split(target).length - 1;
    throw new Error(
      `[millwright] Failed to apply patch "${label}": expected 1 target(s), found ${count} (Playwright v1.62.1 mismatch)`,
    );
  }
  return source.slice(0, first) + replacement + source.slice(end);
}
