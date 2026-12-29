import { createServer } from 'node:http'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [, , directory, command] = process.argv
const host = '127.0.0.1:47731'
const cases = ['clear', 'research', 'delivery', 'both', 'conflict', 'missing']
if (!directory || !(command === 'serve' || cases.includes(command)))
  throw Error('Usage: node service.mjs <directory> serve|' + cases.join('|'))

// Store the selected revision outside the application. Cited revisions remain reproducible.
await mkdir(directory, { recursive: true })
const current = join(directory, 'diligence-state.json')
async function select(name) {
  const next = current + '.' + process.pid
  await writeFile(next, JSON.stringify({ revision: cases.indexOf(name) + 1 }))
  await rename(next, current)
}
async function active() {
  const { revision } = JSON.parse(await readFile(current, 'utf8'))
  if (!Number.isSafeInteger(revision) || !cases[revision - 1]) throw Error('Unknown revision')
  return revision
}

const quotes = [
  { vendor: '松林', price: 7900, warranty: 36, delivery: 8 },
  { vendor: '远帆', price: 8600, warranty: 24, delivery: 6 },
]
function document(path, revision) {
  const name = cases[revision - 1]
  const warrantyGap = ['research', 'both', 'conflict', 'missing'].includes(name)
  const deliveryGap = ['delivery', 'both'].includes(name)
  const title = {
    '/offers': '供应商公示',
    '/warranty': '质保条款',
    '/delivery': '交付承诺',
  }[path]
  const cards = quotes.map(({ vendor, price, warranty, delivery }) => {
    if (path === '/offers') {
      const months = vendor === '松林' && warrantyGap ? '待查' : warranty + '个月'
      const days = vendor === '远帆' && deliveryGap ? '待查' : delivery + '天'
      return vendor + ' · ' + price + '元 · 质保' + months + ' · 交期' + days
    }
    if (path === '/delivery') return vendor + ' · 交期' + delivery + '天'
    if (vendor === '松林' && name === 'missing') return vendor + ' · 质保未披露'
    const months = vendor === '松林' && name === 'conflict' ? 12 : warranty
    return vendor + ' · 质保' + months + '个月'
  })
  const suffix = '?v=' + revision
  return (
    '<!doctype html><html lang="zh"><meta charset="utf-8"><title>' +
    title +
    '</title>' +
    '<style>body{font:17px/1.7 system-ui;margin:6%}article{margin:1em 0}a{margin-right:1em}</style>' +
    '<main><h1>' +
    title +
    '</h1><p>RFQ-218 · 会议相机 · 第 ' +
    revision +
    ' 版</p>' +
    cards.map(text => '<article data-revision="' + revision + '">' + text + '</article>').join('') +
    '<nav><a href="/offers' +
    suffix +
    '">公示</a><a href="/warranty' +
    suffix +
    '">质保条款</a>' +
    '<a href="/delivery' +
    suffix +
    '">交付承诺</a></nav></main></html>'
  )
}

async function serve(req, res) {
  if (req.method !== 'GET' || req.headers.host !== host || req.headers.origin)
    return res.writeHead(403).end()
  const match = /^\/(brief|offers|warranty|delivery)(?:\?v=([1-9]\d*))?$/.exec(req.url)
  if (!match) return res.writeHead(404).end()
  const revision = match[2] ? Number(match[2]) : await active()
  if (!cases[revision - 1]) return res.writeHead(404).end()
  const path = '/' + match[1]
  console.log('GET', path, 'v' + revision)
  res.setHeader('Cache-Control', 'no-store')
  if (path === '/brief') {
    const brief = {
      id: 'RFQ-218',
      revision,
      maxCny: 9000,
      minMonths: 24,
      maxDays: 10,
      quotes,
    }
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(brief))
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(document(path, revision))
}

if (command === 'serve') {
  try {
    await active()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await select('research')
  }
  createServer((req, res) => {
    serve(req, res).catch(() => res.writeHead(500).end())
  }).listen(47731, '127.0.0.1', () => console.log('Ready http://' + host + '/offers'))
} else {
  await select(command)
  console.log('RFQ-218', command, 'v' + (await active()))
}
