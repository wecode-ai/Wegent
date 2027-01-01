import { defineConfig } from 'vite'
import { translationNamespaces } from '../vite/translationNamespaces'
import { workbenchIcons } from '../vite/workbenchIcons'

// Do not inherit application packaging, runtime preparation or file-viewer plugins.
export default defineConfig({
  plugins: [translationNamespaces, workbenchIcons()],
  optimizeDeps: { rolldownOptions: { plugins: [workbenchIcons()] } },
})
