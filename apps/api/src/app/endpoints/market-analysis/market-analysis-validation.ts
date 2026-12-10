export function validateAnalysisContent(
  kind: string,
  content: Record<string, unknown>
) {
  const invalid = () => {
    throw new Error('Invalid Market Analysis document');
  };
  let encoded: string;
  try {
    encoded = JSON.stringify(content);
  } catch {
    return invalid();
  }
  if (Buffer.byteLength(encoded, 'utf8') > 1048576) invalid();
  const visit = (value: unknown, depth: number) => {
    if (depth > 24) invalid();
    if (value && typeof value === 'object')
      Object.values(value).forEach((item) => visit(item, depth + 1));
  };
  visit(content, 0);
  const validSource = (source: unknown) =>
    typeof source === 'string' && source.length > 0 && source.length <= 65536;
  if (kind === 'SCRIPT') {
    if (!validSource(content.source)) invalid();
  } else if (kind === 'LAYOUT') {
    const workspace = content.workspace as
      { version?: number; charts?: { bars?: number }[] } | undefined;
    const scripts = content.scripts as
      { name?: string; script?: string }[] | undefined;
    if (
      content.schemaVersion !== 1 ||
      workspace?.version !== 1 ||
      !Array.isArray(workspace.charts) ||
      workspace.charts.length !== 1 ||
      !Array.isArray(scripts) ||
      scripts.length > 40
    )
      return invalid();
    if (
      workspace.charts.some(
        (chart) =>
          chart.bars !== undefined &&
          (!Number.isInteger(chart.bars) || chart.bars < 1 || chart.bars > 5000)
      )
    )
      invalid();
    if (
      scripts.some(
        (script) =>
          typeof script.name !== 'string' ||
          script.name.length > 120 ||
          !validSource(script.script)
      )
    )
      invalid();
  } else invalid();
}
