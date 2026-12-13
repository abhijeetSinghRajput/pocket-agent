/** Exact normalized aliases. Identity matching never uses fuzzy Browse search. */
export function normalizeConnectorName(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** A public package identifier, without version, arguments, paths or environment values. */
export function integrationPackage(value: string): string | undefined {
  const match = /^((?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*)(?:@[a-z\d.^~<>=*+_-]+)?$/i.exec(value);
  return match?.[1] && match[1].length <= 160 ? match[1].toLowerCase() : undefined;
}

export function launchedIntegrationPackage(command: string, args: readonly string[]): string | undefined {
  const launcher = command
    .split(/[\\/]/)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.(?:cmd|exe)$/, '');
  const direct = launcher === 'npx' || launcher === 'uvx' || launcher === 'bunx';
  const exec = (launcher === 'npm' || launcher === 'pnpm') && args[0] === 'exec';
  const dlx = (launcher === 'pnpm' || launcher === 'yarn') && args[0] === 'dlx';
  if (!direct && !exec && !dlx) return undefined;
  const flags = new Set(['--yes', '-y', '--quiet', '-q', '--']);
  const values = direct ? args : args.slice(1);
  const flag = values.findIndex((arg) => arg === '--package' || (launcher === 'uvx' && arg === '--from'));
  if (flag >= 0 && values[flag + 1]) return integrationPackage(values[flag + 1]!);
  const packageArg = values.find(
    (arg, index) => !flags.has(arg) && arg !== '--python' && values[index - 1] !== '--python',
  );
  return packageArg ? integrationPackage(packageArg) : undefined;
}

export function connectorHandle(toolName: string): string | undefined {
  return /^mcp__pa_([\w-]{1,80})__.+$/.exec(toolName)?.[1];
}

export function activityConnectorHandles(names: Iterable<unknown>): string[] {
  const handles = new Set<string>();
  for (const name of names) {
    const handle = typeof name === 'string' ? connectorHandle(name) : undefined;
    if (handle) handles.add(handle);
    if (handles.size >= 4) break;
  }
  return [...handles];
}

export function connectorHandleName(handle: string): string {
  const name =
    handle
      .replace(/_(?:\d+|[a-z0-9]{6,})$/i, '')
      .replace(/[_-]+/g, ' ')
      .trim() || handle;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
