import { defineConfig } from 'vite'
import { translationNamespaces } from '../vite/translationNamespaces'

// Do not inherit application packaging, runtime preparation or file-viewer plugins.
export default defineConfig({ plugins: [translationNamespaces] })
