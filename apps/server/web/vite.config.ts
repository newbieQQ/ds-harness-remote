import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const toPosix = (value: string) => value.replace(/\\/g, '/')
// Resolve from apps/server/package.json so the same React 19.2.3 copy is found
// in both the full workspace (hoisted root plus app-local override) and the
// trimmed Docker build where all dependencies are hoisted to /workspace.
const require = createRequire(new URL('../package.json', import.meta.url))
const packageDir = (name: string) => toPosix(path.dirname(require.resolve(`${name}/package.json`)))
const reactDir = packageDir('react')
const reactDomDir = packageDir('react-dom')

export default defineConfig({
  root,
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: [
      { find: /^react$/, replacement: reactDir },
      { find: /^react\/(.*)$/, replacement: `${reactDir}/$1` },
      { find: /^react-dom$/, replacement: reactDomDir },
      { find: /^react-dom\/(.*)$/, replacement: `${reactDomDir}/$1` },
    ],
  },
  build: { outDir: '../dist/public', emptyOutDir: true, chunkSizeWarningLimit: 1200 },
})
