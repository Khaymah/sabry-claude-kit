import { me } from '@/app/directory';
import { createStore } from '@/lib/store';
import { readSaved, writeSaved } from '@/lib/userStorage';
import { RELEASES } from './content';

const read = () => readSaved<{ version: string }>('news')?.version ?? '';
const store = createStore({ owner: me().id, version: read() });

export function useUnseen(): number {
  const { version } = store.use();
  const at = RELEASES.findIndex((r) => r.version === version);
  return at < 0 ? RELEASES.length : at;
}

export function seeReleases() {
  const version = RELEASES[0]!.version;
  writeSaved('news', { version });
  store.set({ version });
}

export function readFor(owner: string) {
  if (store.get().owner !== owner) store.set({ owner, version: read() });
}
