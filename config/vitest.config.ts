import * as path from 'path'
import { defineConfig } from 'vitest/config'

const rootDir = path.resolve(__dirname, '..')

export default defineConfig({
  root: rootDir,
  resolve: {
    alias: {
      '@shared': path.resolve(rootDir, 'src/shared')
    }
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15000,
    hookTimeout: 15000
  }
})
