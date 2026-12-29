// Makes one Word, one Excel and one PowerPoint file, to compare libraries for #81.
// Usage: node experiments/office.mjs LIBRARY_FOLDER OUTPUT_FOLDER
// LIBRARY_FOLDER holds node_modules with docx, exceljs and pptxgenjs. It is never part of Protheon's own package.json.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const [libraries, out] = process.argv.slice(2).map((path) => resolve(path));
const require = createRequire(join(libraries, 'package.json'));
const rows = [['รายการ', 'จำนวน', 'ราคา'], ['น้ำทะเล', 3, 120.5], ['ปลาทู', 12, 45]];
const font = 'Sarabun';

const { Document, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } = require('docx');
const text = (value) => new Paragraph({ children: [new TextRun({ text: String(value), font })] });
writeFileSync(join(out, 'quote.docx'), await Packer.toBuffer(new Document({ sections: [{ children: [
  text('ใบเสนอราคา ที่นี่มีวรรณยุกต์ซ้อน: น้ำ ปู่ ผู้ใหญ่'),
  new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: rows.map((row) => new TableRow({ children: row.map((cell) => new TableCell({ children: [text(cell)] })) })) }),
] }] })));

const ExcelJS = require('exceljs');
const book = new ExcelJS.Workbook();
const sheet = book.addWorksheet('ใบเสนอราคา');
sheet.addRows(rows);
sheet.getCell('C4').value = { formula: 'SUMPRODUCT(B2:B3,C2:C3)' };
await book.xlsx.writeFile(join(out, 'quote.xlsx'));
// Changing a file that exists, which people ask for next.
const again = new ExcelJS.Workbook();
await again.xlsx.readFile(join(out, 'quote.xlsx'));
again.worksheets[0].getCell('B2').value = 4;
await again.xlsx.writeFile(join(out, 'quote-edited.xlsx'));

const PptxGenJS = require('pptxgenjs');
const deck = new PptxGenJS();
const slide = deck.addSlide();
slide.addText('ใบเสนอราคา', { x: 0.5, y: 0.3, w: 9, h: 1, fontSize: 32, fontFace: font });
slide.addTable(rows.map((row) => row.map((cell) => ({ text: String(cell) }))), { x: 0.5, y: 1.5, w: 9, fontFace: font });
await deck.writeFile({ fileName: join(out, 'quote.pptx') });
