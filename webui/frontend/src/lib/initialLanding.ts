/** Any root deep link belongs to chat, including unrecognised query/hash keys. */
export function showsProviderOverview(search: string, hash: string): boolean {
  return search === '' && hash === ''
}
