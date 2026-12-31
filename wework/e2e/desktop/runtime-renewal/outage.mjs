export let faultUrl
export async function prepareRemoteEnvironment({ appEnvironment, dockerEnvironment }) {
  const net = await import('node:net')
  const http = await import('node:http')
  const target =
    process.env.WEWORK_E2E_RENEWAL_CASE === 'outage-remote' ? dockerEnvironment : appEnvironment
  const upstream = new URL(target.WEGENT_SOCKET_URL)
  const sockets = new Set()
  let offline = false
  const listen = async server => {
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    server.unref()
    return 'http://127.0.0.1:' + server.address().port
  }
  target.WEGENT_SOCKET_URL = await listen(
    net.createServer(client => {
      if (offline) return client.destroy()
      const host = net.connect(+upstream.port, '127.0.0.1')
      for (const socket of [host, client]) {
        sockets.add(socket)
        socket.unref()
        socket.on('error', () => socket.destroy())
        socket.on('close', () => {
          sockets.delete(socket)
          host.destroy()
          client.destroy()
        })
      }
      host.pipe(client).pipe(host)
    })
  )
  let injected = false
  faultUrl = await listen(
    http.createServer(async (req, res) => {
      if (injected) return res.end('skip')
      injected = true
      if (!sockets.size) {
        res.end('not-connected')
        return
      }
      const expiry = Number(req.url.slice(1)) * 1000
      if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + 8000) {
        return res.end('invalid expiry at disconnection')
      }
      offline = true
      for (const c of sockets) c.destroy()
      console.log('CUT', Date.now())
      const boundary = expiry + 2000
      await new Promise(r => setTimeout(r, Math.max(0, boundary - Date.now())))
      offline = false
      console.log('RESTORE', Date.now())
      // Let the plugin race the production reconnect backoff.
      res.end('restored')
    })
  )
}
