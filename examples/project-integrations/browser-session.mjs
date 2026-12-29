import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

const host = '127.0.0.1'
const defaults = [
  { id: 'EQ-12', title: '直播收音设备', location: '录音室' },
  { id: 'EQ-13', title: '便携导播台', location: '二号棚' },
  { id: 'EQ-14', title: '户外补光灯', location: '器材室' },
]

function page(title, content) {
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>${title}</title>
    <style>body{font:16px system-ui;margin:8%;color:#192332;max-width:44em}td,th,article{padding:14px 0;text-align:left;border-bottom:1px solid #ddd}h2{font-size:1.2em}a{color:#1b5ba5}button,input,select{font:inherit;border-radius:.5em;border:1px solid #ccc;padding:8px 12px;margin:6px 10px 6px 0}button{background:#24272d;color:white}article small,p{color:#5f6975}</style><body>
    ${content}</body></html>`
}

const table =
  '<h1>设备台账</h1><table><thead><tr><th>资产号</th><th>设备名称</th></tr></thead><tbody><tr><td>T-903</td><td>相机支架</td></tr></tbody></table>'
const cards = page(
  '设备借用',
  `
<h1>拍摄设备</h1><main></main><button id="next" hidden>下一页</button>
<script>
const next=document.getElementById('next'), main=document.querySelector('main')
async function show(cursor) {
  const data=await (await fetch('/sample/list?cursor='+cursor)).json()
  main.replaceChildren()
  for (const item of data.items) {
    const row=document.createElement('article')
    row.dataset.id=item.id
    const name=document.createElement('h2')
    name.textContent=item.title
    const a=document.createElement('a')
    a.href='/sample/device/'+item.id
    a.textContent=item.id
    row.append(a,name)
    main.append(row)
  }
  main.dataset.cursor=cursor
  next.hidden=!data.next
  next.onclick=()=>show(data.next)
}
show(0)
</script>`
)

const editor = page(
  '编辑中心',
  `
<main><h1>编辑中心</h1><p>选择一个栏目</p><button>已归档</button><button>待选话题</button></main>
<script>
for (const button of document.querySelectorAll('button')) button.onclick=async()=>{
  const data=await (await fetch('/sample/news?tab='+encodeURIComponent(button.textContent))).json()
  const main=document.querySelector('main')
  main.replaceChildren()
  const title=document.createElement('h1')
  title.textContent=button.textContent
  main.append(title)
  for(const item of data){
    const row=document.createElement('article')
    row.innerText='话题编号：'+item.id+'\\n标题：'+item.title
    main.append(row)
  }
}
</script>`
)

const search = page(
  '设备搜索',
  `
<input type="search" placeholder="关键词"><select><option>全部</option><option>样片</option></select>
<button>查询</button><button>删除</button><output></output>
<script>document.querySelector('button').onclick=()=>document.querySelector('output').textContent=document.querySelector('select').value+' · '+document.querySelector('input').value</script>`
)

export async function startBrowserDemo(port = 47640, file) {
  const labels = []
  const marker = 'wework_demo_table=' + randomUUID()
  const server = createServer(async (req, res) => {
    const authority = host + ':' + server.address().port
    if (
      req.headers.host !== authority ||
      (req.method !== 'GET' &&
        !(
          req.method === 'POST' &&
          req.url === '/sample/labels' &&
          req.headers.origin === 'http://' + authority
        )) ||
      (req.headers.origin && req.headers.origin !== 'http://' + authority)
    ) {
      res.writeHead(403).end()
      return
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
    )
    const { pathname, searchParams } = new URL(req.url, 'http://' + authority)
    if (pathname === '/visit') {
      res.setHeader('Set-Cookie', marker + '; Path=/sample/; HttpOnly; SameSite=Strict')
      res.end(
        page(
          '台账访问已启用',
          '<h2>内置浏览器已获得本机演示访问标记</h2><p>本机演示 · 仅此网站使用的临时标记</p>' +
            '<a href="/sample/cards">设备卡片</a> · <a href="/sample/editor">编辑中心</a>' +
            table
        )
      )
      return
    }
    if (pathname === '/sign-in') {
      res.end(
        page(
          '等待授权',
          '<p>请在 Wework 右侧内置浏览器打开本机演示页 /visit。</p><input type="password" placeholder="本机演示，请勿填写">'
        )
      )
      return
    }
    if (!pathname.startsWith('/sample/')) return res.writeHead(404).end()
    const allowed = (req.headers.cookie ?? '').split('; ').includes(marker)
    console.log('Demo', pathname, allowed ? 'granted' : 'sign-in required')
    if (!allowed) return res.writeHead(302, { Location: '/sign-in' }).end()
    if (pathname === '/sample/desk')
      return res.end(page('设备台账', '<span id="operator">demo</span>' + table))
    if (pathname === '/sample/labels' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) return res.writeHead(413).end()
      }
      if (labels.length >= 32) return res.writeHead(429).end()
      labels.push(body)
      return json({
        receipt: 'label-' + labels.length,
        tags: new URLSearchParams(body).getAll('tags[]'),
        internal: 'not requested',
      })
    }
    if (pathname === '/sample/cards') return res.end(cards)
    if (pathname === '/sample/editor') return res.end(editor)
    if (pathname === '/sample/search') return res.end(search)
    function json(body) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify(body))
    }
    if (pathname === '/sample/news') {
      const tab = searchParams.get('tab')
      console.log('Demo section', tab === '待选话题' ? 'pending' : 'archived')
      return json(
        tab === '待选话题'
          ? [
              { id: 'WB-72', title: '地铁末班车延时' },
              { id: 'WB-81', title: '城市书房夜读' },
            ]
          : []
      )
    }
    try {
      const records = file ? JSON.parse(await readFile(file, 'utf8')) : defaults
      if (
        !records.every(
          row =>
            /^[\w-]+$/.test(row.id) &&
            typeof row.title === 'string' &&
            typeof row.location === 'string'
        )
      )
        throw Error('Invalid catalog')
      if (pathname === '/sample/list') {
        const offset = Number(searchParams.get('cursor'))
        const items = records.slice(offset, offset + 2).map(({ id, title }) => ({ id, title }))
        return json({ items, next: offset + 2 < records.length ? offset + 2 : null })
      }
      const id = pathname.split('/').pop()
      const item = records.find(row => row.id === id)
      if (item && pathname === '/sample/detail/' + id) return json(item)
      if (item && pathname === '/sample/device/' + id)
        return res.end(
          page(
            id,
            '<main><h1>' +
              id +
              '</h1><p>' +
              item.location.replaceAll('&', '&amp;').replaceAll('<', '&lt;') +
              '</p></main>'
          )
        )
      return res.writeHead(404).end()
    } catch {
      return res.writeHead(500).end()
    }
  })
  server.listen(port, host)
  await once(server, 'listening')
  return {
    url: 'http://' + host + ':' + server.address().port,
    labels,
    close: () =>
      new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { url } = await startBrowserDemo(47640, process.argv[2])
  console.log('Demo browser site at ' + url + '/visit')
}
