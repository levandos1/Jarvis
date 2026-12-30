// Document toolkit: create → read back → edit, for DOCX and PPTX (pure Node, no Electron needed).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import JSZip from 'jszip'
import { buildDocx } from '../src/main/docs/docx.ts'
import { buildPptx } from '../src/main/docs/pptx.ts'
import { readDocument } from '../src/main/docs/read.ts'
import { editDocx, editPptx } from '../src/main/docs/edit.ts'
import { attr, decode, encode, splitBody } from '../src/main/docs/xml.ts'
import { imageSize, type DocSpec } from '../src/main/docs/spec.ts'
import { COURSEWORK, DECK } from './fixtures/docs-specs.mts'

const dir = mkdtempSync(join(tmpdir(), 'jarvis-docs-'))
after(() => rmSync(dir, { recursive: true, force: true }))

async function makeCoursework(name: string) {
  const p = join(dir, name)
  writeFileSync(p, await buildDocx(COURSEWORK))
  return p
}

test('docx: GOST coursework builds and reads back with headings, lists and table', async () => {
  const p = await makeCoursework('kurs-build.docx')
  const t = await readDocument(p)
  assert.match(t, /^DOCX · \d+ paragraphs · 1 tables/)
  assert.match(t, /# ВВЕДЕНИЕ/)
  assert.match(t, /## 1\.1 Свёрточные сети/)
  assert.match(t, /• сегментация опухолей/)
  assert.match(t, /\| ResNet-50 \| 92 % \| 25 млн \|/)
  assert.match(t, /Таблица 1 – Сравнение архитектур/)
  assert.match(t, /КУРСОВАЯ РАБОТА/)
})

test('docx: edits keep indexes of the original file and formatting', async () => {
  const p = await makeCoursework('kurs-edit-src.docx')
  const before = await readDocument(p)
  const idx = (re: RegExp) => +new RegExp(String.raw`\[#(\d+)\] [^\n]*` + re.source).exec(before)![1]
  const intro = idx(/Цель работы/)
  const concl = idx(/Нейросети уже сегодня/)
  const out = join(dir, 'kurs-edited.docx')
  const r = await editDocx(
    p,
    [
      { op: 'set_paragraph', index: intro, text: 'Цель работы — оценить эффективность нейросетей в диагностике.' },
      { op: 'insert_after', index: intro, blocks: [{ type: 'heading', level: 2, text: 'Задачи исследования' }, { type: 'bullet', text: 'собрать данные' }] },
      { op: 'delete', index: concl },
      { op: 'replace_text', find: 'быстрым ростом', replace: 'стремительным ростом' }
    ],
    out,
    join(dir, 'bak')
  )
  assert.match(r, /set #\d+; inserted 2 after #\d+; deleted #\d+; replaced "быстрым ростом" ×1/)
  const t = await readDocument(out)
  assert.match(t, /оценить эффективность/)
  assert.doesNotMatch(t, /проанализировать применение/)
  assert.match(t, /## Задачи исследования/)
  assert.match(t, /• собрать данные/)
  assert.doesNotMatch(t, /Нейросети уже сегодня/)
  assert.match(t, /стремительным ростом/)
})

test('docx: replace_text across differently formatted runs', async () => {
  const p = await makeCoursework('kurs-span-src.docx')
  const out = join(dir, 'kurs-span.docx')
  // "**быстрым ростом** объёма" is split into a bold run and a normal run
  await editDocx(p, [{ op: 'replace_text', find: 'ростом объёма', replace: 'увеличением объёма' }], out, join(dir, 'bak'))
  assert.match(await readDocument(out), /быстрым увеличением объёма медицинских данных/)
})

test('pptx: every layout builds and reads back', async () => {
  const p = join(dir, 'deck.pptx')
  writeFileSync(p, await buildPptx(DECK))
  const t = await readDocument(p)
  assert.match(t, /^PPTX · 9 slides/)
  assert.match(t, /Jarvis: голосовой ИИ-агент/)
  assert.match(t, /Десятки окон и вкладок/)
  assert.match(t, /notes: Начать с боли пользователя\./)
  assert.match(t, /\| Управляет ПК \| да \| нет \|/)
  const out = join(dir, 'deck2.pptx')
  await editPptx(p, [{ op: 'replace_text', find: 'Рутинные клики', replace: 'Бесконечные клики' }], out, join(dir, 'bak'))
  assert.match(await readDocument(out), /Бесконечные клики каждый день/)
})

// 1×1 PNG, enough to place a picture
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

test('pptx: diagram slides and credited images', async () => {
  const img = join(dir, 'chart.png')
  writeFileSync(img, PNG)
  const p = join(dir, 'deck-visual.pptx')
  writeFileSync(
    p,
    await buildPptx({
      title: 'Visual',
      theme: 'clean',
      slides: [
        { layout: 'diagram', title: 'Как это работает', image: img, fit: 'contain', caption: 'Схема процесса' },
        { layout: 'bullets', title: 'Фото', bullets: ['один', 'два'], image: img, credit: 'Автор, CC BY-SA 4.0, Wikimedia Commons' },
        { layout: 'image', title: 'Во весь экран', image: img, credit: 'Public domain' }
      ]
    })
  )
  const t = await readDocument(p)
  assert.match(t, /^PPTX · 3 slides/)
  assert.match(t, /Схема процесса/)
  assert.match(t, /CC BY-SA 4\.0, Wikimedia Commons/)
  assert.equal(t.match(/\[image\]/g)?.length, 3)
})

test('docx: figures get numbered captions and source lines', async () => {
  const img = join(dir, 'chart.png')
  writeFileSync(img, PNG)
  const p = join(dir, 'fig.docx')
  writeFileSync(p, await buildDocx({ title: 'Отчёт', template: 'modern', blocks: [{ type: 'image', path: img, caption: 'Солнечная станция', credit: 'Автор, CC BY 4.0' }] }))
  const t = await readDocument(p)
  assert.match(t, /\[image\]/)
  assert.match(t, /Рисунок 1 – Солнечная станция/)
  assert.match(t, /Источник: Автор, CC BY 4\.0/)
})

test('xml/spec helpers: safe decode, control-char encode, body attrs, attr boundaries, JPEG padding', () => {
  assert.equal(decode('&#x110000;'), '&#x110000;')
  assert.equal(decode('&#55296;'), '&#55296;')
  assert.equal(decode('A &amp; B'), 'A & B')
  assert.equal(encode('ok\u0000\u000b&<>'), 'ok&amp;&lt;&gt;')
  const sb = splitBody('<w:document><w:body w:foo="1"><w:p><w:r><w:t>hi</w:t></w:r></w:p></w:body></w:document>')
  assert.equal(sb.items.length, 1)
  assert.equal(sb.items[0].kind, 'p')
  assert.equal(attr('<tag myname="bad" name="a&amp;b"/>', 'name'), 'a&b')
  // JPEG with 0xFF padding before SOF0 (16x12)
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x0c, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9])
  assert.deepEqual(imageSize(jpg), { w: 16, h: 12, type: 'jpg' })
  // Reject 0x0 JPEG
  const zeroJpg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x00, 0x00, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9])
  assert.equal(imageSize(zeroJpg), null)
})

test('docx: replace_text preserves literal $& and $1 patterns', async () => {
  const p = join(dir, 'dollar.docx')
  writeFileSync(p, await buildDocx({ title: 'Test', blocks: [{ type: 'paragraph', text: 'price is PLACEHOLDER today' }] }))
  const out = join(dir, 'dollar-out.docx')
  await editDocx(p, [{ op: 'replace_text', find: 'PLACEHOLDER', replace: '$& and $1' }], out, join(dir, 'bak'))
  const t = await readDocument(out)
  assert.match(t, /price is \$& and \$1 today/)
})

test('docs edge cases: missing document.xml, w:sdt, PPTX/XLSX rels ordering, editPptx attrs & $, raw text cap', async () => {
  // Missing word/document.xml
  const broken = new JSZip()
  broken.file('[Content_Types].xml', '<Types/>')
  const brokenPath = join(dir, 'broken.docx')
  writeFileSync(brokenPath, await broken.generateAsync({ type: 'nodebuffer' }))
  await assert.rejects(() => readDocument(brokenPath), /missing word\/document\.xml/)

  // <w:body attr>, <w:cr/>, <w:sdt>
  const sdt = new JSZip()
  sdt.file('word/document.xml', '<w:document><w:body w:attr="1"><w:p><w:r><w:t>Hello</w:t><w:cr/><w:t>World</w:t></w:r></w:p><w:sdt><w:sdtContent><w:p><w:r><w:t>Inside SDT</w:t></w:r></w:p></w:sdtContent></w:sdt></w:body></w:document>')
  const sdtPath = join(dir, 'sdt.docx')
  writeFileSync(sdtPath, await sdt.generateAsync({ type: 'nodebuffer' }))
  const sdtOut = await readDocument(sdtPath)
  assert.match(sdtOut, /Hello\nWorld/)
  assert.match(sdtOut, /Inside SDT/)

  // PPTX rels order (slide2 before slide1) + editPptx attrs & $1/$& + nested outPath
  const pptx = new JSZip()
  pptx.file('ppt/presentation.xml', '<p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>')
  pptx.file('ppt/_rels/presentation.xml.rels', '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>')
  pptx.file('ppt/slides/slide1.xml', '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>SECOND_SLIDE</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
  pptx.file('ppt/slides/slide2.xml', '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p attr="1"><a:r><a:t lang="ru">FIRST_SLIDE</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
  const pptxPath = join(dir, 'reordered.pptx')
  writeFileSync(pptxPath, await pptx.generateAsync({ type: 'nodebuffer' }))
  const pptxOut = await readDocument(pptxPath)
  assert.ok(pptxOut.indexOf('FIRST_SLIDE') < pptxOut.indexOf('SECOND_SLIDE'))
  const nestedOut = join(dir, 'nested', 'dir', 'edited.pptx')
  await editPptx(pptxPath, [{ op: 'replace_text', find: 'FIRST_SLIDE', replace: 'PRICE $1 & $&' }], nestedOut, join(dir, 'bak'))
  assert.match(await readDocument(nestedOut), /PRICE \$1 & \$&/)

  // XLSX rels + inlineStr multi-t + <f attr>
  const xlsx = new JSZip()
  xlsx.file('xl/workbook.xml', '<workbook><sheets><sheet name="Sales &amp; Co" sheetId="1" r:id="rId2"/></sheets></workbook>')
  xlsx.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId2" Target="worksheets/sheet7.xml"/></Relationships>')
  xlsx.file('xl/worksheets/sheet7.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><r><t>Hi </t></r><r><t>There</t></r></is></c><c r="B1"><f t="shared" si="0">SUM(A1:A2)</f><v>42</v></c></row></sheetData></worksheet>')
  const xlsxPath = join(dir, 'test.xlsx')
  writeFileSync(xlsxPath, await xlsx.generateAsync({ type: 'nodebuffer' }))
  const xlsxOut = await readDocument(xlsxPath)
  assert.match(xlsxOut, /Sales & Co/)
  assert.match(xlsxOut, /A1=Hi There/)
  assert.match(xlsxOut, /B1=42 \(=SUM\(A1:A2\)\)/)

  // Raw text cap
  const hugePath = join(dir, 'huge.txt')
  writeFileSync(hugePath, 'A'.repeat(3_000_000))
  const hugeOut = await readDocument(hugePath, 500)
  assert.ok(hugeOut.length < 2000)
  assert.match(hugeOut, /truncated/)
})

test('spec type import check', () => {
  const s: DocSpec = { title: 'T', blocks: [] }
  assert.equal(s.title, 'T')
})

test('docs audit regressions: self-closing OOXML tags, nested w:sdt, outPath bounds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-docs-audit-'))
  const { wText, aText } = await import('../src/main/docs/xml.ts')

  assert.equal(wText('<w:p><w:r><w:t xml:space="preserve"/></w:r><w:r><w:t>Hello</w:t></w:r></w:p>'), 'Hello')
  assert.equal(aText('<a:p><a:r><a:t lang="ru"/></a:r><a:r><a:t>World</a:t></a:r></a:p>'), 'World')

  // Nested w:sdt should not truncate outer content
  const docx = new JSZip()
  docx.file(
    'word/document.xml',
    '<w:document><w:body><w:sdt><w:sdtContent><w:p><w:r><w:t>OUTER_A</w:t></w:r></w:p><w:sdt><w:sdtContent><w:p><w:r><w:t>INNER</w:t></w:r></w:p></w:sdtContent></w:sdt><w:p><w:r><w:t>OUTER_B</w:t></w:r></w:p></w:sdtContent></w:sdt></w:body></w:document>'
  )
  const docxPath = join(dir, 'nested-sdt.docx')
  writeFileSync(docxPath, await docx.generateAsync({ type: 'nodebuffer' }))
  const out = await readDocument(docxPath)
  assert.match(out, /OUTER_A/)
  assert.match(out, /INNER/)
  assert.match(out, /OUTER_B/)

  // Self-closing <a:p/> with attribute in PPTX must not corrupt sibling shapes on replace_text
  const pptx = new JSZip()
  pptx.file('ppt/_rels/presentation.xml.rels', '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>')
  pptx.file(
    'ppt/slides/slide1.xml',
    '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p lang="en"/></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>KEEP </a:t></a:r><a:r><a:t>OLD</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
  )
  const pptxPath = join(dir, 'selfclose.pptx')
  const pptxOut = join(dir, 'selfclose-out.pptx')
  writeFileSync(pptxPath, await pptx.generateAsync({ type: 'nodebuffer' }))
  await editPptx(pptxPath, [{ op: 'replace_text', find: 'KEEP OLD', replace: 'NEW VALUE' }], pptxOut, join(dir, 'bak'))
  const { readFileSync: readBuf } = await import('fs')
  const editedSlide = await (await JSZip.loadAsync(readBuf(pptxOut))).file('ppt/slides/slide1.xml')!.async('string')
  assert.match(editedSlide, /<p:sp><p:txBody><a:p lang="en"\/><\/p:txBody><\/p:sp>/)
  assert.match(editedSlide, /NEW VALUE/)

  // outPath rejects "." and allows valid "..notes.docx"
  const { registerHooks } = await import('node:module')
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') return { url: new URL('./fixtures/electron-stub.mjs', import.meta.url).href, shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.endsWith('electron-stub.mjs')) {
        return {
          format: 'commonjs',
          source: `module.exports = { app: { getPath: () => ${JSON.stringify(dir)} }, shell: { openPath: async () => '' } };`,
          shortCircuit: true
        }
      }
      return nextLoad(url, context)
    }
  })
  const { outPath: outPathStubbed } = await import('../src/main/docs/index.ts?stub=1')
  assert.throws(() => outPathStubbed('.', 'T', '.docx'), /escapes/)
  const valid = outPathStubbed('..notes.docx', 'T', '.docx', true)
  assert.ok(valid.endsWith('..notes.docx'))
})
