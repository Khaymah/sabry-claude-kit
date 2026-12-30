export interface Fold {
  all: boolean;
  except: string[];
}

export const isFolded = (fold: Fold | undefined, key: string) => Boolean(fold?.all) !== Boolean(fold?.except.includes(key));

export function toggleFold(fold: Fold | undefined, key: string): Fold {
  const { all, except } = fold ?? { all: false, except: [] };
  return { all, except: except.includes(key) ? except.filter((x) => x !== key) : [...except, key] };
}

export const foldEvery = (all: boolean): Fold => ({ all, except: [] });
