import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const config = defineConfig({
  plugins: [sveltekit()],
  worker: { format: 'es' },
  // Rollup loads its WASM beside the module, so it must keep its original URL in dev.
  optimizeDeps: { exclude: ['@rollup/browser'] },
  build: {
    sourcemap: true
  },
	server: {
    fs: {
      allow: ['..']
    },
    // port: 5174,
    // headers: {
    //   'Access-Control-Allow-Origin': '*',
    //   'Access-Control-Allow-Methods': 'GET,OPTIONS,PATCH,DELETE,POST,PUT',
    //   'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    // }
  },
  define: {
    '__SERVER_VERSION__': JSON.stringify(process.env.npm_package_version),
  }
});

export default config;
