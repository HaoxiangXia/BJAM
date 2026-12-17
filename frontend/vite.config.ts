import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiTarget = env.VITE_API_TARGET || 'http://127.0.0.1:8000'

  return {
    plugins: [vue()],
    test: {
      testTransformMode: {
        web: [
          '**/slicerComponents.spec.ts',
          '**/uiFoundation.spec.ts',
          '**/uiBusinessComponents.spec.ts',
          '**/appDragDrop.spec.ts',
        ],
      },
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
        },
      },
    },
    build: {
      chunkSizeWarningLimit: 900,
    },
  }
})
