import { createElement, lazy, type ComponentType, type LazyExoticComponent } from 'react';
import { watchLoad } from './failedLoads';

export function retryLazy<P extends object>(load: () => Promise<{ default: ComponentType<P> }>): ComponentType<P> {
  let view: LazyExoticComponent<ComponentType<P>>;
  const make = () => {
    view = lazy(() => watchLoad(load(), make));
  };
  make();
  return function Retryable(props: P) {
    return createElement(view as ComponentType<P>, props);
  };
}
