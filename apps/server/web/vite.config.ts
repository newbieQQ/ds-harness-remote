import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const toPosix = (value: string) => value.replace(/\\/g, '/')
// The workspace uses pnpm's hoisted linker: apps/server has its own React 19
// copy while react-dom lives at the repo root next to react-dom's nested React.
// Pin both packages to a single React 19.2.3 copy so the browser never bundles
// the root workspace React 18 or two React instances.
const reactDir = toPosix(path.resolve(root, '../node_modules/react'))
const reactDomDir = toPosix(path.resolve(root, '../../../node_modules/react-dom'))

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
