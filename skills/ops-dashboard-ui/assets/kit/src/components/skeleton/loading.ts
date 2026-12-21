export interface QueryLoadState {
  isLoading: boolean;
  isFetching: boolean;
}

export function tableLoading(query: QueryLoadState, rows?: number) {
  return {
    isLoading: query.isLoading,
    isRefetching: query.isFetching && !query.isLoading,
    skeletonRows: rows,
  };
}

export function isRefetching(query: QueryLoadState): boolean {
  return query.isFetching && !query.isLoading;
}

export const keepPreviousFor =
  (entity: unknown, index = 1) =>
  <T>(previous: T | undefined, previousQuery?: { queryKey: readonly unknown[] }): T | undefined =>
    previousQuery?.queryKey[index] === entity ? previous : undefined;
