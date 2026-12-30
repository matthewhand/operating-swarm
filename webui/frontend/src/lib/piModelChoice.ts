/** Pi inherits its native profile unless the user actually chose a model. */
export function resolvePiModelChoice(param: string, persisted: string): string {
  const chosen = param.trim() || persisted.trim()
  return !chosen || chosen.toLowerCase() === 'default' ? '' : chosen
}
