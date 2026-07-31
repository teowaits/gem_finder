import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // Project Pages URL: https://teowaits.github.io/gem_finder/
  base: '/gem_finder/',
})
