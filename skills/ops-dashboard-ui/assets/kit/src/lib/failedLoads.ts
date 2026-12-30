const broken = new Set<() => void>();
let retried = false;

export function watchLoad<T>(load: Promise<T>, renew: () => void): Promise<T> {
  return load.then(
    (value) => {
      retried = false;
      return value;
    },
    (error: unknown) => {
      broken.add(renew);
      throw error;
    },
  );
}

export function retryFailed() {
  broken.forEach((renew) => renew());
  broken.clear();
}

export const markRetried = () => { retried = true; };

export function takeRetried(): boolean {
  const was = retried;
  retried = false;
  return was;
}
