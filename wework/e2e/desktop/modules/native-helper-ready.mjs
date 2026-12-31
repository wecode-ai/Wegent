// Keep the real OS helper alive after it acknowledges its prerequisite.
export function waitForNativeHelper(child, label, acknowledgement, timeoutMs) {
  return new Promise((resolve, reject) => {
    let output = ''
    let stderr = ''
    const finish = error => {
      clearTimeout(timer)
      child.off('error', onError)
      child.off('close', onClose)
      child.stdout.off('data', onOutput)
      child.stderr.off('data', onStderr)
      error ? reject(error) : resolve()
    }
    const diagnostic = message =>
      new Error(
        `${message}; pid=${child.pid ?? 'unavailable'}; stderr=${stderr.trim() || '(empty)'}`
      )
    const onError = error => finish(diagnostic(`${label} failed to start: ${error.code}`))
    const onClose = (code, signal) =>
      finish(diagnostic(`${label} exited before readiness: code=${code}, signal=${signal}`))
    const onStderr = data => {
      stderr = (stderr + data.toString()).slice(-4096)
    }
    const onOutput = data => {
      output += data.toString()
      const newline = output.indexOf('\n')
      if (newline === -1 && output.length <= acknowledgement.length + 1) return
      finish(
        newline !== -1 && output.slice(0, newline).trim() === acknowledgement
          ? undefined
          : diagnostic(`Invalid ${label} acknowledgement`)
      )
    }
    const timer = setTimeout(
      () => finish(diagnostic(`${label} did not become ready within ${timeoutMs}ms`)),
      timeoutMs
    )
    child.once('error', onError)
    child.once('close', onClose)
    child.stdout.on('data', onOutput)
    child.stderr.on('data', onStderr)
  })
}
