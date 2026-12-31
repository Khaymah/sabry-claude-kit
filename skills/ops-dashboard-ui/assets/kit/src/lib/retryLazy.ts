import { createElement, lazy, useState, type ComponentType, type LazyExoticComponent } from 'react';
import { watchLoad } from './failedLoads';

export interface LoadedPage<P extends object> {
  (props: P): ReturnType<typeof createElement>;
  load: () => Promise<void>;
  ready: () => boolean;
}

export function retryLazy<P extends object>(load: () => Promise<{ default: ComponentType<P> }>): LoadedPage<P> {
  let view: LazyExoticComponent<ComponentType<P>>;
  let loaded: ComponentType<P> | null = null;
  const bring = () =>
    load().then((module) => {
      loaded = module.default;
      return module;
    });
  const make = () => {
    view = lazy(() => watchLoad(bring(), make));
  };
  make();
  function Retryable(props: P) {
    const [start] = useState(() => loaded);
    return createElement((start ?? view) as ComponentType<P>, props);
  }
  Retryable.load = () => bring().then(() => undefined);
  Retryable.ready = () => loaded !== null;
  return Retryable;
}
