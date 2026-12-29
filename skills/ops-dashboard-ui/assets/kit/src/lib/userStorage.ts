let owner = 'guest';

const keyFor = (name: string) => `app.${owner}.${name}`;

export function setStorageOwner(id: string) {
  owner = id;
}

export function readSaved<T>(name: string): Partial<T> | null {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(keyFor(name)) ?? 'null');
    return saved && typeof saved === 'object' ? (saved as Partial<T>) : null;
  } catch {
    return null;
  }
}

export function writeSaved(name: string, value: object | null) {
  try {
    if (value) localStorage.setItem(keyFor(name), JSON.stringify(value));
    else localStorage.removeItem(keyFor(name));
  } catch {
    return;
  }
}
