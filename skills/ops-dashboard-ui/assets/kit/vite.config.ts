import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';

const SONNER_INJECT = 'function __insertCSS(code) {';

// IMPORTANT: a server that sends style-src 'self' blocks the <style> tag sonner adds at runtime, so its stylesheet is imported in main.tsx and the injection is switched off here.
function sonnerStaticCss(): Plugin {
  let patched = false;
  return {
    name: 'sonner-static-css',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (!/[\\/]sonner[\\/]dist[\\/]index\.m?js$/.test(id.split('?')[0] ?? '')) return null;
      if (!code.includes(SONNER_INJECT)) this.error('sonner no longer injects its stylesheet the way this build removes it');
      patched = true;
      return { code: code.replace(SONNER_INJECT, `${SONNER_INJECT}\n  return`), map: null };
    },
    buildEnd(error) {
      if (!error && !patched) this.error('sonner was not found where this build switches off its runtime stylesheet');
    },
  };
}

export default defineConfig({
  plugins: [sonnerStaticCss(), tailwindcss(), react()],
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
  build: { assetsInlineLimit: 0 },
});
