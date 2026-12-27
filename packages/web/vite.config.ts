import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: '/web/',
  server: {
    port: 5174,
    proxy: {
      '/api': 'http://localhost:3201',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
