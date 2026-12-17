import { defineConfig } from '@playwright/test'

const deployed = process.env.DROPSEND_URL
export default defineConfig({
  testDir:'e2e',
  use: { baseURL:deployed || 'http://127.0.0.1:4173/', trace:'retain-on-failure', screenshot:'only-on-failure' },
  workers:1, timeout:80_000, expect:{ timeout:30_000 },
  webServer: deployed ? undefined : [
    { command:'npm run signal', port:9000 },
    { command:'npm run dev -- --host 127.0.0.1 --port 4173 --strictPort',
      url:'http://127.0.0.1:4173/', env:{VITE_SIGNAL_URL:'http://127.0.0.1:9000/peerjs'} },
  ],
})
