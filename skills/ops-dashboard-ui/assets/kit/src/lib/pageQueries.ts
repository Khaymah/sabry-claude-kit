export interface QueryOnScreen {
  meta?: Record<string, unknown>;
  observers: ReadonlyArray<{ getCurrentResult: () => { data?: unknown } }>;
}

export function nothingToShow(queries: ReadonlyArray<QueryOnScreen>): boolean {
  const page = queries.filter((query) => !query.meta?.shell);
  return page.length > 0 && page.every((query) => query.observers.every((observer) => observer.getCurrentResult().data === undefined));
}
