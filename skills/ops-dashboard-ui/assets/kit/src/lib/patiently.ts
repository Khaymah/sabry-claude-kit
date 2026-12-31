const PATIENCE_MS = 600;

export const patiently = (wait: Promise<unknown>): Promise<unknown> => Promise.race([wait.catch(() => undefined), new Promise((done) => setTimeout(done, PATIENCE_MS))]);
