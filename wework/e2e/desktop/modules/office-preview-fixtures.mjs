import { createZipFixture } from './zip-fixtures.mjs'

const RELATIONSHIPS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE_RELATIONSHIPS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const CONTENT_TYPES = 'application/vnd.openxmlformats-officedocument.'

function relationships(entries) {
  return `<Relationships xmlns="${RELATIONSHIPS}">${entries
    .map(
      ([id, type, target]) =>
        `<Relationship Id="rId${id}" Type="${OFFICE_RELATIONSHIPS}/${type}" Target="${target}"/>`
    )
    .join('')}</Relationships>`
}

async function createOfficePackage(path, main, files, types) {
  await createZipFixture(path, {
    '_rels/.rels': relationships([[1, 'officeDocument', main]]),
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      ${Object.entries(types)
        .map(
          ([part, type]) => `<Override PartName="/${part}" ContentType="${CONTENT_TYPES}${type}"/>`
        )
        .join('')}
    </Types>`,
    ...files,
  })
}

/** Create external links with valid OOXML IDs, including forged relationship types. */
export async function createLinkedDocumentFixture(path, links) {
  const xml = value =>
    String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;')
      .replaceAll('\n', '&#10;')
  await createOfficePackage(
    path,
    'word/document.xml',
    {
      'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${OFFICE_RELATIONSHIPS}"><w:body>${links.map((link, index) => `<w:p><w:hyperlink r:id="rId${index}"><w:r><w:t>${xml(link.label)}</w:t></w:r></w:hyperlink></w:p>`).join('')}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`,
      'word/_rels/document.xml.rels': `<Relationships xmlns="${RELATIONSHIPS}">${links.map((link, index) => `<Relationship Id="rId${index}" Type="${OFFICE_RELATIONSHIPS}/${xml(link.type ?? 'hyperlink')}" TargetMode="External" Target="${xml(link.target)}"/>`).join('')}</Relationships>`,
    },
    { 'word/document.xml': 'wordprocessingml.document.main+xml' }
  )
}

/**
 * Create a workbook whose inputs changed without recalculation: A3 is
 * SUM(A1:A2) but still stores `savedTotal`. Wrapped text makes the viewer
 * render cells as page text instead of drawing them on its canvas.
 */
export async function createStaleWorkbookFixture(path, { inputs: [first, second], savedTotal }) {
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  await createOfficePackage(
    path,
    'xl/workbook.xml',
    {
      'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${OFFICE_RELATIONSHIPS}"><sheets><sheet name="Totals" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': relationships([
        [1, 'worksheet', 'worksheets/sheet1.xml'],
        [2, 'styles', 'styles.xml'],
      ]),
      'xl/styles.xml': `<styleSheet xmlns="${main}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1"/></xf></cellXfs></styleSheet>`,
      'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}"><sheetData><row r="1"><c r="A1" s="1"><v>${first}</v></c></row><row r="2"><c r="A2" s="1"><v>${second}</v></c></row><row r="3"><c r="A3" s="1"><f>SUM(A1:A2)</f><v>${savedTotal}</v></c></row></sheetData></worksheet>`,
    },
    {
      'xl/workbook.xml': 'spreadsheetml.sheet.main+xml',
      'xl/worksheets/sheet1.xml': 'spreadsheetml.worksheet+xml',
      'xl/styles.xml': 'spreadsheetml.styles+xml',
    }
  )
}
