import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import { getServiceSupabase } from '@/lib/supabase/server'

// Extras de cont de REZERVA: cand un extras a fost importat din CSV si PDF-ul original al bancii nu a
// fost atasat (vezi tab-ul "Extras PDF" -> "fara PDF"), contul respectiv ar lipsi complet din pachetul
// descarcat (PDF/ZIP). Randam atunci tranzactiile lui ca tabel PDF, ca sa nu lipseasca nimic din ce a
// fost pus in aplicatie. E clar etichetat ca generat din CSV, nu e documentul oficial al bancii.

const DIACRITICS: Record<string, string> = {
  'ă':'a','â':'a','î':'i','ș':'s','ş':'s','ț':'t','ţ':'t',
  'Ă':'A','Â':'A','Î':'I','Ș':'S','Ş':'S','Ț':'T','Ţ':'T',
}
function safe(value: unknown, fallback = '') {
  const withDiacritics = String(value ?? fallback).replace(/[ăâîșşțţĂÂÎȘŞȚŢ]/g, ch => DIACRITICS[ch] || ch)
  return withDiacritics.replace(/[^\x20-\x7E]/g, '')
}
function fmtDataRo(s: string) {
  const [y, m, d] = String(s || '').split('-')
  return y && m && d ? `${d}.${m}.${y}` : String(s || '')
}
function lei(n: unknown) {
  const v = Number(n)
  return Number.isFinite(v) ? v.toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0,00'
}
function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = text.split(' ')
  const lines: string[] = []
  let line = ''
  for (const w of words) {
    const test = line ? `${line} ${w}` : w
    if (font.widthOfTextAtSize(test, size) > maxWidth && line) { lines.push(line); line = w }
    else line = test
  }
  if (line) lines.push(line)
  return lines.length ? lines : ['']
}

export type ExtrasTx = { data_tranzactie: string; descriere_curatata: string | null; descriere: string | null; suma: number | null; valuta: string | null; tip: string | null }

// Citeste tranzactiile extrasului si le randeaza. Separat de render ca randarea sa fie testabila fara DB.
export async function generateExtrasTablePdfBytes(extrasId: string, opts: { firmaNume?: string; lunaLabel?: string; valuta?: string | null; iban?: string | null }): Promise<Uint8Array | null> {
  const sb = getServiceSupabase()
  const { data: txsRaw } = await sb.from('tranzactii')
    .select('data_tranzactie,descriere_curatata,descriere,suma,valuta,tip')
    .eq('extras_id', extrasId)
    .order('data_tranzactie', { ascending: true })
  return renderExtrasTablePdf((txsRaw || []) as ExtrasTx[], opts)
}

export async function renderExtrasTablePdf(txs: ExtrasTx[], opts: { firmaNume?: string; lunaLabel?: string; valuta?: string | null; iban?: string | null }): Promise<Uint8Array | null> {
  if (!txs.length) return null

  const valuta = String(opts.valuta || txs.find(t => t.valuta)?.valuta || 'RON').toUpperCase()
  const pdfDoc = await PDFDocument.create()
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold)
  const margin = 42
  const pageWidth = 595.28, pageHeight = 841.89

  // Coloane: Data | Descriere | Debit | Credit (sumele aliniate la dreapta)
  const colDate = margin
  const colDesc = margin + 62
  const creditRight = pageWidth - margin          // ~553
  const debitRight = creditRight - 80             // ~473
  const colDescMax = debitRight - 80 - colDesc    // latimea descrierii
  const rowFontSize = 9

  let page = pdfDoc.addPage([pageWidth, pageHeight])
  let y = pageHeight - margin
  const right = (font: PDFFont, text: string, rightX: number, yy: number, size: number, color: ReturnType<typeof rgb>) =>
    page.drawText(text, { x: rightX - font.widthOfTextAtSize(text, size), y: yy, size, font, color })

  function header() {
    page.drawText(safe(`${opts.firmaNume || ''} - Extras de cont ${valuta}`), { x: margin, y, size: 14, font: fontBold, color: rgb(0.1, 0.1, 0.1) })
    y -= 17
    if (opts.lunaLabel) { page.drawText(safe(opts.lunaLabel), { x: margin, y, size: 10, font: fontRegular, color: rgb(0.4, 0.4, 0.4) }); y -= 14 }
    if (opts.iban) { page.drawText(safe(`Cont: ${opts.iban}`), { x: margin, y, size: 9, font: fontRegular, color: rgb(0.45, 0.45, 0.45) }); y -= 13 }
    page.drawText(safe('Generat din tranzactiile importate (CSV) - PDF-ul original al bancii nu a fost atasat.'), { x: margin, y, size: 8, font: fontRegular, color: rgb(0.6, 0.35, 0) })
    y -= 18
    page.drawText('Data', { x: colDate, y, size: 8.5, font: fontBold, color: rgb(0.3, 0.3, 0.3) })
    page.drawText('Descriere', { x: colDesc, y, size: 8.5, font: fontBold, color: rgb(0.3, 0.3, 0.3) })
    right(fontBold, 'Debit', debitRight, y, 8.5, rgb(0.3, 0.3, 0.3))
    right(fontBold, 'Credit', creditRight, y, 8.5, rgb(0.3, 0.3, 0.3))
    y -= 4
    page.drawLine({ start: { x: margin, y }, end: { x: pageWidth - margin, y }, thickness: 0.7, color: rgb(0.75, 0.75, 0.75) })
    y -= 12
  }
  header()

  let totalDebit = 0, totalCredit = 0
  for (const t of txs) {
    const desc = safe(t.descriere_curatata || t.descriere)
    const descLines = wrapText(desc, fontRegular, rowFontSize, colDescMax)
    const rowHeight = descLines.length * 11 + 5
    if (y - rowHeight < margin) { page = pdfDoc.addPage([pageWidth, pageHeight]); y = pageHeight - margin; header() }

    const suma = Number(t.suma) || 0
    const credit = t.tip === 'credit'
    if (credit) totalCredit += suma; else totalDebit += suma

    page.drawText(fmtDataRo(t.data_tranzactie), { x: colDate, y, size: rowFontSize, font: fontRegular, color: rgb(0.3, 0.3, 0.3) })
    descLines.forEach((line, i) => page.drawText(line, { x: colDesc, y: y - i * 11, size: rowFontSize, font: fontRegular, color: rgb(0.1, 0.1, 0.1) }))
    const sumaTxt = `${lei(suma)}`
    if (credit) right(fontBold, sumaTxt, creditRight, y, rowFontSize, rgb(0.1, 0.5, 0.2))
    else right(fontBold, sumaTxt, debitRight, y, rowFontSize, rgb(0.6, 0.15, 0.15))

    y -= rowHeight
    page.drawLine({ start: { x: margin, y: y + 4 }, end: { x: pageWidth - margin, y: y + 4 }, thickness: 0.4, color: rgb(0.9, 0.9, 0.9) })
  }

  // Totaluri
  if (y - 24 < margin) { page = pdfDoc.addPage([pageWidth, pageHeight]); y = pageHeight - margin }
  y -= 6
  page.drawText(safe(`Total (${txs.length} tranzactii)`), { x: colDesc, y, size: 9, font: fontBold, color: rgb(0.1, 0.1, 0.1) })
  right(fontBold, lei(totalDebit), debitRight, y, 9, rgb(0.6, 0.15, 0.15))
  right(fontBold, lei(totalCredit), creditRight, y, 9, rgb(0.1, 0.5, 0.2))

  return pdfDoc.save()
}
