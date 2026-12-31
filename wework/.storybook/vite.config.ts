import { defineConfig } from 'vite'
import { workbenchIcons } from '../vite/workbenchIcons'

// Do not inherit application packaging, runtime preparation or file-viewer plugins.
export default defineConfig({
  plugins: [workbenchIcons()],
  optimizeDeps: { rolldownOptions: { plugins: [workbenchIcons()] } },
})
