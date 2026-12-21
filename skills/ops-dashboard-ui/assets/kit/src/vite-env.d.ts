/// <reference types="vite/client" />

declare module 'lucide-react/dist/esm/icons/*.mjs' {
  import type { SVGProps } from 'react';
  const Icon: (props: SVGProps<SVGSVGElement>) => JSX.Element;
  export default Icon;
}
