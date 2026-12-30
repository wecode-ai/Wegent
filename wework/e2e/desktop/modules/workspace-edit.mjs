export const reportName = 'approval-report.md'
const initial = 'Initial report'
export const workspaceEdits = [
  { mode: 'manual', scenario: 'workspace_create', content: initial },
  { mode: 'automatic', scenario: 'workspace_update', content: 'Updated report', previous: initial },
].map(edit => ({
  ...edit,
  prompt: `Use the native file tool to ${edit.previous ? 'update' : 'create'} ${reportName} in the current directory with the text ${edit.content}.`,
  completion: 'Completed ' + edit.scenario,
}))
