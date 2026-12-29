export function recordOf(name: string | undefined, sheetId: string): string | null {
  const id = sheetId.split(':')[0]!;
  return !name || !id || id === 'new' || id.includes(',') ? null : `${name}:${id}`;
}
