import { defineConfig } from 'vite';

// Web workbench build: source root is src/web, output goes to dist-web/ at the
// repo root (never touching the tsc dist/ used by the CLI/core packages).
// base './' keeps the bundle relocatable for GitHub Pages project sites.
export default defineConfig({
  root: 'src/web',
  base: './',
  worker: {
    format: 'es',
    // Vite normally strips worker exports. Keep compile() for the main-thread fallback.
    plugins: () => [{
      name: 'preserve-compiler-export',
      options: input => ({ ...input, preserveEntrySignatures: 'strict' }),
    }],
  },
  build: {
    outDir: '../../dist-web',
    emptyOutDir: true,
    target: 'es2022',
  },
  server: {
    port: 5173,
  },
});
