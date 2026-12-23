import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// The Signal K server that `npm run dev` uses for everything but the webapp.
const signalkUrl = process.env.SIGNALK_URL ?? 'http://localhost:3000';

export default defineConfig({
  root: fileURLToPath(new URL('./src', import.meta.url)),
  base: './',
  build: {
    outDir: fileURLToPath(new URL('./public', import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        entryFileNames: 'main.js',
        assetFileNames: '[name].[ext]'
      }
    }
  },
  server: {
    proxy: {
      '/plugins': { target: signalkUrl, ws: true },
      '/skServer': signalkUrl,
      '/signalk': signalkUrl,
      '/admin': signalkUrl
    }
  }
});
