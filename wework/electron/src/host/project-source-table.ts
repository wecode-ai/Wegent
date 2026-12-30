import { withTimeout } from './browser-operation-timeout.js'
import { createSourcePage } from './project-source-page.js'

/** Serialized into an isolated world. Arguments are a validated numeric index and a boolean. */
function readVisibleRows(
  index: number,
  headersOnly: boolean
): Promise<Record<string, string>[] | string[]> {
  return new Promise((resolve, reject) => {
    const finish = (rows?: Record<string, string>[] | string[]) => {
      observer.disconnect()
      if (rows) resolve(rows)
      else reject(new Error('Table unavailable'))
    }
    const tables = document.getElementsByTagName('table')
    let observed: HTMLTableElement | null = null
    const collect = (changes?: MutationRecord[]) => {
      const table = index < tables.length ? tables.item(index) : null
      if (!table) {
        observed = null
        return
      }
      if (
        table === observed &&
        changes &&
        !changes.some(
          ({ target, type }) =>
            table.contains(target) || (type === 'attributes' && target.contains(table))
        )
      )
        return
      observed = table
      if (
        table.closest('[aria-busy=true]') ||
        table.rows.length < (headersOnly ? 1 : 2) ||
        !table.offsetHeight ||
        getComputedStyle(table).visibility !== 'visible'
      )
        return
      if (document.querySelector('input[type=password]')) return finish()
      if (!headersOnly && table.rows.length > 201) return finish()
      const result: Record<string, string>[] = []
      let names: string[] = []
      let size = 0
      for (const row of table.rows) {
        if (row.hidden || !row.getClientRects().length) continue
        if (row.cells.length > 50 || row.querySelector('input,textarea,select')) return finish()
        const values: string[] = []
        for (const cell of row.cells) {
          if (
            cell.rowSpan !== 1 ||
            cell.colSpan !== 1 ||
            !cell.getClientRects().length ||
            getComputedStyle(cell).visibility !== 'visible'
          )
            return finish()
          const value = cell.innerText.trim().replace(/\s+/g, ' ')
          size += value.length
          if (value.length > 4096 || size > 512 * 1024) return finish()
          values.push(value)
        }
        if (!names.length) {
          if (
            !values.length ||
            values.some(name => !name || name.length > 160) ||
            new Set(values).size !== values.length
          )
            return finish()
          if (headersOnly) return finish(values)
          names = values
        } else {
          if (values.length !== names.length) return finish()
          result.push(Object.fromEntries(names.map((name, i) => [name, values[i]])))
        }
      }
      if (result.length) finish(result)
    }
    const observer = new MutationObserver(collect)
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['aria-busy', 'hidden', 'class', 'style'],
    })
    collect()
  })
}

export async function readProjectTable(raw: string, index: number, headersOnly: boolean) {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('Table unavailable')
  const page = createSourcePage(raw, false)
  async function read() {
    await page.open()
    const result = await page.evaluate(
      '(' + readVisibleRows.toString() + ')(' + index + ',' + headersOnly + ')'
    )
    if (!Array.isArray(result)) throw new Error('Table unavailable')
    return result
  }
  try {
    return await withTimeout(read(), 15000, 'Project table deadline')
  } finally {
    page.close()
  }
}
