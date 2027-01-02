import JSZip from 'jszip'
import { describe, expect, it, vi } from 'vitest'
import { recalculateXlsxForPreview } from './xlsx-preview-recalc'

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const CHART = 'http://schemas.openxmlformats.org/drawingml/2006/chart'

function sheetXml(rows: string) {
  return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN}" xmlns:r="${REL}"><sheetData>${rows}</sheetData></worksheet>`
}

/** The stale workbook from the bug report: B2 was edited from 123 to 260 without recalculation. */
async function staleWorkbook(dataRows: string, chartPoints = [123, 136, 149, 162, 175, 188]) {
  const archive = new JSZip()
  archive.file(
    'xl/workbook.xml',
    `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Dashboard" sheetId="2" r:id="rId1"/><sheet name="Data" sheetId="1" r:id="rId2"/></sheets><calcPr calcId="191029"/></workbook>`
  )
  archive.file(
    'xl/_rels/workbook.xml.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>`
  )
  archive.file('xl/sharedStrings.xml', `<sst xmlns="${MAIN}"><si><t>M</t></si></sst>`)
  archive.file(
    'xl/worksheets/sheet1.xml',
    sheetXml('<row r="1"><c r="A1"><f>Data!D8</f><v>501</v></c></row>')
  )
  archive.file('xl/worksheets/sheet2.xml', sheetXml(dataRows))
  const points = chartPoints.map(
    (value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`
  )
  archive.file(
    'xl/charts/chart1.xml',
    `<c:chartSpace xmlns:c="${CHART}"><c:chart><c:plotArea><c:lineChart><c:ser><c:val><c:numRef><c:f>Data!$B$2:$B$7</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="6"/>${points.join('')}</c:numCache></c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>`
  )
  const bytes = await archive.generateAsync({ type: 'arraybuffer' })
  return new File([bytes], 'W04A-R2.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
}

async function singleSheetWorkbook(rows: string) {
  const archive = new JSZip()
  archive.file(
    'xl/workbook.xml',
    `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`
  )
  archive.file(
    'xl/_rels/workbook.xml.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`
  )
  archive.file('xl/worksheets/sheet1.xml', sheetXml(rows))
  return new File([await archive.generateAsync({ type: 'arraybuffer' })], 'single.xlsx')
}

function dataRows(profitFormula: (row: number) => string) {
  const sales = [260, 136, 149, 162, 175, 188]
  const cost = [57, 63, 69, 75, 81, 87]
  const cached = [66, 73, 80, 87, 94, 101]
  const rows = sales.map((value, index) => {
    const row = index + 2
    return `<row r="${row}"><c r="A${row}" t="s"><v>0</v></c><c r="B${row}"><v>${value}</v></c><c r="C${row}"><v>${cost[index]}</v></c><c r="D${row}">${profitFormula(row)}<v>${cached[index]}</v></c></row>`
  })
  return `${rows.join('')}<row r="8"><c r="D8"><f>SUM(D2:D7)</f><v>501</v></c></row>`
}

async function readCells(file: File, path: string) {
  const archive = await JSZip.loadAsync(await file.arrayBuffer())
  const document = new DOMParser().parseFromString(
    await archive.file(path)!.async('string'),
    'application/xml'
  )
  return Object.fromEntries(
    Array.from(document.getElementsByTagNameNS(MAIN, 'c')).map(cell => [
      cell.getAttribute('r'),
      cell.getElementsByTagNameNS(MAIN, 'v')[0]?.textContent,
    ])
  )
}

async function readChartPoints(file: File) {
  const archive = await JSZip.loadAsync(await file.arrayBuffer())
  const document = new DOMParser().parseFromString(
    await archive.file('xl/charts/chart1.xml')!.async('string'),
    'application/xml'
  )
  return Array.from(document.getElementsByTagNameNS(CHART, 'pt')).map(point =>
    Number(point.textContent)
  )
}

describe('recalculateXlsxForPreview', () => {
  it('replaces stale formula, cross-sheet and chart caches with current results', async () => {
    const source = await staleWorkbook(
      dataRows(row =>
        row === 2 ? '<f t="shared" ref="D2:D7" si="0">B2-C2</f>' : '<f t="shared" si="0"/>'
      )
    )

    const { file, report } = await recalculateXlsxForPreview(source)

    expect(report).toEqual({
      status: 'checked',
      recalculatedFormulas: 3,
      unverifiedFormulas: 0,
      recalculatedChartSeries: 1,
      unverifiedChartSeries: 0,
    })
    expect(await readCells(file, 'xl/worksheets/sheet2.xml')).toMatchObject({
      D2: '203',
      D3: '73',
      D8: '638',
    })
    expect(await readCells(file, 'xl/worksheets/sheet1.xml')).toEqual({ A1: '638' })
    expect(await readChartPoints(file)).toEqual([260, 136, 149, 162, 175, 188])
  })

  it('keeps the original file when every cache is current', async () => {
    const current = dataRows(row => `<f>B${row}-C${row}</f>`)
      .replace('<v>66</v>', '<v>203</v>')
      .replace(/<v>501<\/v>/g, '<v>638</v>')
    const archive = await JSZip.loadAsync(
      await (await staleWorkbook(current, [260, 136, 149, 162, 175, 188])).arrayBuffer()
    )
    archive.file(
      'xl/worksheets/sheet1.xml',
      sheetXml('<row r="1"><c r="A1"><f>Data!D8</f><v>638</v></c></row>')
    )
    const source = new File([await archive.generateAsync({ type: 'arraybuffer' })], 'a.xlsx')

    const result = await recalculateXlsxForPreview(source)

    expect(result.file).toBe(source)
    expect(result.report.recalculatedFormulas).toBe(0)
    expect(result.report.recalculatedChartSeries).toBe(0)
  })

  it('reports formulas it cannot evaluate and every formula depending on them', async () => {
    const source = await staleWorkbook(
      dataRows(row =>
        row === 2 ? '<f>VLOOKUP(A2,A2:C7,2,FALSE)-C2</f>' : `<f>B${row}-C${row}</f>`
      )
    )

    const { file, report } = await recalculateXlsxForPreview(source)

    // D2 is unsupported; D8 and Dashboard!A1 depend on it and keep their cached values.
    expect(report.unverifiedFormulas).toBe(3)
    expect(report.recalculatedChartSeries).toBe(1)
    expect(await readCells(file, 'xl/worksheets/sheet2.xml')).toMatchObject({
      D2: '66',
      D8: '501',
    })
  })

  it('does not trust cells written by an array formula it cannot evaluate', async () => {
    // B1:B2 = {A1:A2*2} was saved when A2 was 20; A2 is now 30, so the saved B2 (40) is stale.
    const source = await singleSheetWorkbook(
      '<row r="1"><c r="A1"><v>10</v></c><c r="B1"><f t="array" ref="B1:B2">A1:A2*2</f><v>20</v></c></row>' +
        '<row r="2"><c r="A2"><v>30</v></c><c r="B2"><v>40</v></c><c r="C2"><f>B2+A2</f><v>60</v></c></row>'
    )

    const { file, report } = await recalculateXlsxForPreview(source)

    expect(report.recalculatedFormulas).toBe(0)
    // B1 (anchor), B2 (array output) and C2 (depends on B2).
    expect(report.unverifiedFormulas).toBe(3)
    expect(file).toBe(source)
  })

  it('evaluates aggregates exactly and rejects non-finite results', async () => {
    const source = await singleSheetWorkbook(
      '<row r="1"><c r="A1"><v>1000000000000</v></c><c r="B1"><v>-4</v></c><c r="C1"><v>9</v></c></row>' +
        // Differs from the cache only after 12 digits; still a real change.
        '<row r="2"><c r="A2"><f>A1+0.5</f><v>1000000000000</v></c>' +
        '<c r="B2"><f>MIN(B1:C1)</f><v>0</v></c><c r="C2"><f>MAX(B1:C1)</f><v>0</v></c>' +
        '<c r="D2"><f>ROUND(123,309)</f><v>123</v></c></row>' +
        // Infinite intermediates that would still yield a finite result.
        '<row r="3"><c r="A3"><v>1E308</v></c><c r="B3"><v>1E308</v></c>' +
        '<c r="C3"><f>IF(1E309&gt;0,1,2)</f><v>7</v></c><c r="D3"><f>IF(SUM(A3:B3)&gt;0,1,2)</f><v>7</v></c></row>' +
        '<row r="4"><c r="A4"><f>MIN(1E309,1)</f><v>7</v></c><c r="B4"><f>COUNT(1E309)</f><v>7</v></c>' +
        '<c r="C4"><f>MAX(SUM(A3:B3),1)</f><v>7</v></c></row>'
    )

    const { file, report } = await recalculateXlsxForPreview(source)

    expect(report.recalculatedFormulas).toBe(3)
    expect(report.unverifiedFormulas).toBe(6)
    expect(await readCells(file, 'xl/worksheets/sheet1.xml')).toMatchObject({
      A2: '1000000000000.5',
      B2: '-4',
      C2: '9',
      D2: '123',
      C3: '7',
      D3: '7',
      A4: '7',
      B4: '7',
      C4: '7',
    })
  })

  it.each([
    ['2^3^2', '64'],
    ['-2^2', '4'],
    ['50%*A1', '5'],
    ['AVERAGE(A1:C1)', '2'],
    ['ABS(B1)', '4'],
    ['ROUND(2.345,2)', '2.35'],
    ['ROUND(-2.5,0)', '-3'],
    ['ROUND(1234,-2)', '1200'],
    ['A1>B1', '1'],
    ['A1<=B1', '0'],
    ['A1<>B1', '1'],
    ['A1=10', '1'],
    ['IF(A1>5,1,2)', '1'],
    ['IF(A1<5,1,2)', '2'],
    ['IF(A1<5,1)', '0'],
  ])('evaluates %s like Excel', async (formula, expected) => {
    const escaped = formula.replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const source = await singleSheetWorkbook(
      '<row r="1"><c r="A1"><v>10</v></c><c r="B1"><v>-4</v></c><c r="C1"><v>0</v></c></row>' +
        `<row r="2"><c r="A2"><f>${escaped}</f><v>-999</v></c></row>`
    )

    const { file, report } = await recalculateXlsxForPreview(source)

    expect(report).toMatchObject({ recalculatedFormulas: 1, unverifiedFormulas: 0 })
    expect(await readCells(file, 'xl/worksheets/sheet1.xml')).toMatchObject({ A2: expected })
  })

  it('changes only the rewritten cells and keeps every other character of the sheet', async () => {
    const before =
      '<row r="1" spans="1:2"><c r="A1" s="3"><v>1</v></c>\n  <c r="B1" t="inlineStr"><is><t xml:space="preserve"> a&amp;b </t></is></c></row>'
    const source = await singleSheetWorkbook(
      `${before}<row r="2"><c r="A2" s="7"><f>A1+1</f><v>9</v></c></row>`
    )

    const { file } = await recalculateXlsxForPreview(source)

    const archive = await JSZip.loadAsync(await file.arrayBuffer())
    expect(await archive.file('xl/worksheets/sheet1.xml')!.async('string')).toBe(
      sheetXml(`${before}<row r="2"><c r="A2" s="7"><f>A1+1</f><v>2</v></c></row>`)
    )
  })

  it('keeps emoji intact in a large rewritten sheet', async () => {
    const text = '表😀'.repeat(20_000)
    const label = `<c r="B1" t="inlineStr"><is><t>${text}</t></is></c>`
    const archive = await JSZip.loadAsync(await (await singleSheetWorkbook('')).arrayBuffer())
    archive.file(
      'xl/worksheets/sheet1.xml',
      new Blob([sheetXml(`<row r="1"><c r="A1"><f>1+1</f><v>9</v></c>${label}</row>`)])
    )
    const source = new File([await archive.generateAsync({ type: 'arraybuffer' })], 'emoji.xlsx')

    const { file, report } = await recalculateXlsxForPreview(source)

    expect(report.recalculatedFormulas).toBe(1)
    const result = await JSZip.loadAsync(await file.arrayBuffer())
    const bytes = await result.file('xl/worksheets/sheet1.xml')!.async('uint8array')
    expect(new TextDecoder().decode(bytes).includes(text)).toBe(true)
  })

  it('keeps saved results it cannot reproduce: off-sheet references and dates', async () => {
    const workbook = await singleSheetWorkbook(
      // C1 shifts the shared XFD1 one column past the last one, so its saved #REF! is right.
      '<row r="1"><c r="B1"><f t="shared" ref="B1:C1" si="0">XFD1</f><v>0</v></c>' +
        '<c r="C1" t="e"><f t="shared" si="0"/><v>#REF!</v></c></row>' +
        // Dates need the workbook date system; COUNT and date results stay as saved.
        '<row r="2"><c r="A2" t="d"><v>2026-01-01T00:00:00</v></c><c r="B2"><f>COUNT(A2)</f><v>1</v></c>' +
        '<c r="D2" t="d"><f>1+1</f><v>2026-01-02T00:00:00</v></c><c r="E2"><f>1+1</f><v>5</v></c>' +
        // F2 reads the date formula, so it is as unverifiable as D2.
        '<c r="F2"><f>D2+1</f><v>46025</v></c></row>'
    )
    // A chart series over the date formula cannot be verified either.
    const archive = await JSZip.loadAsync(await workbook.arrayBuffer())
    archive.file(
      'xl/charts/chart1.xml',
      `<c:chartSpace xmlns:c="${CHART}"><c:chart><c:plotArea><c:lineChart><c:ser><c:val><c:numRef><c:f>Sheet1!$D$2:$D$2</c:f><c:numCache><c:ptCount val="1"/><c:pt idx="0"><c:v>9</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>`
    )
    const source = new File([await archive.generateAsync({ type: 'arraybuffer' })], 'dates.xlsx')

    const { file, report } = await recalculateXlsxForPreview(source)

    expect(report.recalculatedFormulas).toBe(1)
    expect(report.unverifiedFormulas).toBe(4)
    expect(report.unverifiedChartSeries).toBe(1)
    expect(report.recalculatedChartSeries).toBe(0)
    expect(await readCells(file, 'xl/worksheets/sheet1.xml')).toEqual({
      B1: '0',
      C1: '#REF!',
      A2: '2026-01-01T00:00:00',
      B2: '1',
      D2: '2026-01-02T00:00:00',
      E2: '2',
      F2: '46025',
    })
  })

  it('writes rebuilt caches in schema order, before any extension list', async () => {
    const archive = await JSZip.loadAsync(
      await (
        await staleWorkbook(
          dataRows(row => `<f>B${row}-C${row}</f>`).replace(
            '<c r="D8"><f>SUM(D2:D7)</f><v>501</v></c>',
            '<c r="D8"><f>SUM(D2:D7)</f><is><t>old</t></is><extLst/></c>'
          )
        )
      ).arrayBuffer()
    )
    const chart = await archive.file('xl/charts/chart1.xml')!.async('string')
    archive.file('xl/charts/chart1.xml', chart.replace('</c:numCache>', '<c:extLst/></c:numCache>'))
    // A second series with no cache yet, whose numRef already carries an extension.
    archive.file(
      'xl/charts/chart2.xml',
      `<c:chartSpace xmlns:c="${CHART}"><c:chart><c:plotArea><c:lineChart><c:ser><c:val><c:numRef><c:f>Data!$C$2:$C$3</c:f><c:extLst/></c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>`
    )
    const source = new File([await archive.generateAsync({ type: 'arraybuffer' })], 'order.xlsx')

    const { file } = await recalculateXlsxForPreview(source)

    const result = await JSZip.loadAsync(await file.arrayBuffer())
    const parse = async (path: string) =>
      new DOMParser().parseFromString(await result.file(path)!.async('string'), 'application/xml')
    const names = (element: Element) => Array.from(element.children).map(child => child.localName)
    const sheet = await parse('xl/worksheets/sheet2.xml')
    const d8 = Array.from(sheet.getElementsByTagNameNS(MAIN, 'c')).find(
      cell => cell.getAttribute('r') === 'D8'
    )!
    expect(names(d8)).toEqual(['f', 'v', 'extLst'])
    expect(d8.textContent).toBe('SUM(D2:D7)638')
    const cache = (await parse('xl/charts/chart1.xml')).getElementsByTagNameNS(CHART, 'numCache')[0]
    expect(names(cache)).toEqual([
      'formatCode',
      'ptCount',
      'pt',
      'pt',
      'pt',
      'pt',
      'pt',
      'pt',
      'extLst',
    ])
    const numRef = (await parse('xl/charts/chart2.xml')).getElementsByTagNameNS(CHART, 'numRef')[0]
    expect(names(numRef)).toEqual(['f', 'numCache', 'extLst'])
    expect(names(numRef.children[1])).toEqual(['ptCount', 'pt', 'pt'])
  })

  it('returns the original file and no counts when the rewritten package cannot be built', async () => {
    const source = await staleWorkbook(dataRows(row => `<f>B${row}-C${row}</f>`))
    const generateAsync = JSZip.prototype.generateAsync
    const generate = vi
      .spyOn(JSZip.prototype, 'generateAsync')
      .mockImplementationOnce(async function (this: JSZip, options, onUpdate) {
        // Consume the pending Blob reads before simulating a failed archive write.
        await generateAsync.call(this, options, onUpdate)
        throw new Error('zip failed')
      })

    try {
      const result = await recalculateXlsxForPreview(source)

      expect(result.file).toBe(source)
      expect(result.report).toEqual({
        status: 'skipped',
        recalculatedFormulas: 0,
        unverifiedFormulas: 0,
        recalculatedChartSeries: 0,
        unverifiedChartSeries: 0,
      })
    } finally {
      generate.mockRestore()
    }
  })

  it('skips files that are not readable workbooks without throwing', async () => {
    const source = new File([new Uint8Array([1, 2, 3])], 'broken.xlsx')

    const result = await recalculateXlsxForPreview(source)

    expect(result.file).toBe(source)
    expect(result.report.status).toBe('skipped')
  })
})
