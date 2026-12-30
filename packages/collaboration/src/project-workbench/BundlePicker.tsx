import { useRef } from 'react'
import { FileArchive, FolderOpen } from 'lucide-react'
import { Button } from '../markdown/Button'
import { readBundle, readZip, type ProjectBundle } from './bundle'
import type { Labels } from './messages'

export type BundleReader = (signal: AbortSignal) => Promise<ProjectBundle>

export function BundlePicker({
  labels,
  publisher = false,
  disabled,
  load,
}: {
  labels: Labels
  publisher?: boolean
  disabled: boolean
  load(read: BundleReader): void
}) {
  const directory = useRef<HTMLInputElement>(null)
  const zip = useRef<HTMLInputElement>(null)
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-4 py-7">
      <p className="text-center text-sm text-text-secondary">{labels.upload}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          data-testid={publisher ? 'workbench-upload-pick-zip' : 'workbench-create-pick-zip'}
          onClick={() => zip.current?.click()}
        >
          <FileArchive />
          {labels.zip}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          data-testid={publisher ? 'workbench-upload-pick-folder' : 'workbench-create-pick-folder'}
          onClick={() => directory.current?.click()}
        >
          <FolderOpen />
          {labels.folder}
        </Button>
        <input
          type="file"
          hidden
          disabled={disabled}
          accept=".zip,application/zip"
          ref={zip}
          data-testid={publisher ? 'workbench-upload-zip' : 'workbench-create-zip'}
          onChange={event => {
            const file = event.currentTarget.files?.[0]
            if (file) load(signal => readZip(file, signal))
            event.currentTarget.value = ''
          }}
        />
        <input
          type="file"
          hidden
          multiple
          disabled={disabled}
          {...{ webkitdirectory: '' }}
          ref={directory}
          data-testid={publisher ? 'workbench-upload' : 'workbench-create-folder'}
          onChange={event => {
            const files = event.currentTarget.files
            if (files?.length) load(signal => readBundle(files, signal))
            event.currentTarget.value = ''
          }}
        />
      </div>
    </div>
  )
}
