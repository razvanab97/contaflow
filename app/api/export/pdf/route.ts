import { NextRequest, NextResponse } from 'next/server'
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import { createHash } from 'crypto'
import { getServiceSupabase } from '@/lib/supabase/server'
import { getExtrasTxDocs } from '@/lib/extras-tx-docs'
import { FIRMA_CONFIGS, MODULE_DEFS, type ModuleSlug } from '@/lib/firma-config'
import { generateNotePdfBytes } from '@/lib/notePdf'
import { generateDiscrepantePdfBytes } from '@/lib/discrepante-lista'
import { generateBonuriPdfBytes } from '@/lib/bonuriPdf'
import { primaPaginaLaExport } from '@/lib/eonInvoice'
import { ordoneazaEmag, textPdf } from '@/lib/emag-ordine'
import { generateExtrasTablePdfBytes } from '@/lib/extrasTablePdf'

// Textul unui aviz eMAG din arhiva (pentru ordinea aviz -> facturile lui)
async function textAvizDin(d: { fisier_path: string }) {
  const { data } = await getServiceSupabase().storage.from('documente').download(d.fisier_path)
  return data ? textPdf(await data.arrayBuffer()) : ''
}

export const maxDuration = 120

function safeName(value: string) {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'documente'
}

const DIACRITICS: Record<string, string> = {
  'ă':'a','â':'a','î':'i','ș':'s','ş':'s','ț':'t','ţ':'t',
  'Ă':'A','Â':'A','Î':'I','Ș':'S','Ş':'S','Ț':'T','Ţ':'T',
}
function safeText(value: string) {
  const withDiacritics = value.replace(/[ăâîșşțţĂÂÎȘŞȚŢ]/g, ch => DIACRITICS[ch] || ch)
  return withDiacritics.replace(/[^\x20-\x7E]/g, '')
}

function hashBytes(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function sectionLabel(section: string): string {
  const def = MODULE_DEFS[section as ModuleSlug]
  if (def) return def.label
  if (section === 'altele') return 'Alte documente'
  return section
}

// Pagină de separare cu numele categoriei, adăugată înainte de documentele fiecărei secțiuni
function addSectionCover(merged: PDFDocument, font: PDFFont, label: string) {
  const page = merged.addPage([595, 842])
  const text = safeText(label)
  const size = 22
  const textWidth = font.widthOfTextAtSize(text, size)
  page.drawText(text, { x: (595 - textWidth) / 2, y: 842 / 2, size, font, color: rgb(0.15, 0.15, 0.15) })
}

function pathToSection(path: string): string {
  const p = String(path)
  if (p.includes('/dispozitii-plata/')) return 'dispozitie-plata'
  if (p.includes('/facturi-chitanta/')) return 'facturi-chitanta'
  if (p.includes('/facturi-restante/')) return 'facturi-restante'
  if (p.includes('/inbox-facturi/')) return 'inbox-facturi'
  if (p.includes('/booking-facturi/')) return 'booking-facturi'
  if (p.includes('/booking-borderou/') || p.includes('/booking-borderou-contabil/')) return 'booking-borderou'
  if (p.includes('/airbnb-facturi/')) return 'airbnb-facturi'
  if (p.includes('/airbnb-borderou/')) return 'airbnb-borderou'
  if (p.includes('/5stardesk/')) return '5stardesk'
  if (p.includes('/trendyol/')) return 'trendyol'
  if (p.includes('/emag-calcul/') || p.includes('/emag-avize/') || p.includes('/emag-facturi/')) return 'emag'
  if (p.includes('/acte-contabile/')) return 'acte-contabile'
  if (p.includes('/angajati/')) return 'angajati'
  if (p.includes('/tx/') || p.includes('/extras/')) return 'extras'
  return 'altele'
}

// Verificare directă path → secțiune (gestionează slug-uri diferite față de path, ex. 'emag' vs 'emag-calcul')
function matchesSection(filePath: string, section: string): boolean {
  const p = String(filePath)
  if (section === 'booking-borderou') return p.includes('/booking-borderou/') || p.includes('/booking-borderou-contabil/')
  if (section === 'dispozitie-plata') return p.includes('/dispozitii-plata/')
  if (section === 'emag' || section === 'emag-calcul') return p.includes('/emag-calcul/') || p.includes('/emag-avize/') || p.includes('/emag-facturi/')
  return p.includes(`/${section}/`)
}



async function embedDoc(merged: PDFDocument, bytes: Buffer, type: string, name: string) {
  try {
    if (type === 'application/pdf' || name?.toLowerCase().endsWith('.pdf')) {
      let source: PDFDocument
      try {
        source = await PDFDocument.load(bytes)
      } catch {
        // fallback pentru PDF-uri cu owner-protection
        source = await PDFDocument.load(bytes, { ignoreEncryption: true })
      }
      if (source.getPageCount() === 0) return
      const pages = await merged.copyPages(source, source.getPageIndices())
      pages.forEach(page => merged.addPage(page))
    } else if (type?.startsWith('image/')) {
      const image = type === 'image/png' ? await merged.embedPng(bytes) : await merged.embedJpg(bytes)
      const page = merged.addPage()
      const scale = Math.min(page.getWidth() / image.width, page.getHeight() / image.height, 1)
      page.drawImage(image, {
        x: (page.getWidth() - image.width * scale) / 2,
        y: (page.getHeight() - image.height * scale) / 2,
        width: image.width * scale,
        height: image.height * scale,
      })
    }
  } catch {}
}

export async function POST(req: NextRequest) {
  const { firmaId, lunaId, title, scope, firmaSlug, firmaNume, lunaLabel, itemIds = [] } = await req.json()
  if (!lunaId) return NextResponse.json({ error: 'Luna contabilă lipsește' }, { status: 400 })
  const sb = getServiceSupabase()
  let exportFirmaId = firmaId ? String(firmaId) : ''
  if (!exportFirmaId) {
    const { data: lunaRow } = await sb.from('luni_contabile').select('firma_id').eq('id', lunaId).single()
    exportFirmaId = lunaRow?.firma_id || ''
  }

  // Categoria extras e stocată în tabelul extrase, nu în documente
  const isExtras = scope?.extras || scope?.section === 'extras'

  // Documente din categorii (fără filtru in_zip — include doc-uri istorice + noi).
  // Exclus explicit tranzactie_id not null: acelea sunt deja incluse separat, prin getExtrasTxDocs()
  // (ex. un document Inbox Facturi asociat cu o tranzactie isi schimba modul in 'extras', dar
  // fisier_path ramane neschimbat sub /inbox-facturi/ - fara acest filtru ar aparea de doua ori
  // in exportul complet, o data la 'extras' si o data la 'inbox-facturi').
  // PDF-ul unei singure sectiuni (nu exportul complet) contine ABSOLUT toate documentele ei, inclusiv
  // cele deja asociate unei plati (la exportul complet acelea apar o singura data, la Extras de cont).
  const oSectiune = !!scope?.section && !isExtras
  let docsQuery = sb.from('documente')
    .select('fisier_path,fisier_nume,fisier_tip,created_at,furnizor,data_document,numar_document')
    .eq('luna_id', lunaId)
  if (!oSectiune) docsQuery = docsQuery.is('tranzactie_id', null)
  if (!(oSectiune && scope.section === 'inbox-facturi')) docsQuery = docsQuery.not('fisier_path', 'like', '%/inbox-facturi/%')
  const { data: allDocs, error } = isExtras
    ? { data: [], error: null }
    : await docsQuery
        .not('fisier_path', 'like', '%/tx/%')
        .not('fisier_path', 'like', '%/checklist/%')
        .not('fisier_path', 'like', '%/config/%')
        .not('fisier_path', 'like', '%/booking-borderou-lucru/%')
        // borderourile eMAG (desfasuratoare de plata) si Trendyol (.xlsx) sunt doar pentru lucru / eCap - nu intra in pachetul contabilului
        .not('fisier_path', 'like', '%/emag-borderou/%')
        .not('fisier_path', 'like', '%/trendyol-borderou/%')
        .not('fisier_path', 'like', '%/dispozitii-plata/resetari/%')
        .order('created_at', { ascending: true })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Filtrare pe secțiune în cod — matchesSection gestionează toate alias-urile de slug
  const docs = (scope?.section && !isExtras)
    ? (allDocs || []).filter(d => matchesSection(String(d.fisier_path), scope.section))
    : allDocs

  // Extras bancare: la export complet, la scope.extras, sau când secțiunea e 'extras'
  const includeExtras = !scope || scope.extras || scope?.section === 'extras'
  const { data: statements } = includeExtras
    ? await sb.from('extrase').select('id,pdf_path,pdf_nume,valuta,iban').eq('luna_id', lunaId)
    : { data: [] }
  const extrasTxDocs = includeExtras ? await getExtrasTxDocs(sb, lunaId) : []

  if (!docs?.length && !statements?.length && !extrasTxDocs.length)
    return NextResponse.json({ error: 'Nu există documente în această categorie' }, { status: 404 })

  const merged = await PDFDocument.create()
  const coverFont = await merged.embedFont(StandardFonts.HelveticaBold)

  // PDF complet (fără scope) — grupare pe secțiuni în ordinea modulelor, pagină cu numele categoriei înainte de fiecare
  if (!scope && firmaSlug) {
    const moduleOrder = FIRMA_CONFIGS[firmaSlug]?.module || []

    type Entry = { path: string; name: string; type: string; bucket: 'documente' | 'extrase-pdf' | 'memory'; bytes?: Uint8Array; furnizor?: string|null; created_at?: string; data_document?: string|null; numar_document?: string|null }
    const sectionMap = new Map<string, Entry[]>()
    // Ordinea reala a evenimentului (data de pe document), nu data la care a fost incarcat in
    // sistem - un import in lot (multe facturi vechi adaugate intr-o singura sedinta) ar avea
    // altfel created_at aproape identic pentru toate, deci ordinea ar fi practic intamplatoare
    // in loc de cronologica. Foloseste created_at doar cand documentul chiar nu are data proprie.
    function dataReferintaEntry(e: Entry): string {
      return e.data_document || e.created_at || ''
    }

    // Extras bancare
    const seenStatementHashes = new Set<string>()
    const txDocsByExtras = new Map<string, typeof extrasTxDocs>()
    const txDocsWithoutStatement: typeof extrasTxDocs = []
    for (const doc of extrasTxDocs) {
      if (!doc.extras_id) { txDocsWithoutStatement.push(doc); continue }
      if (!txDocsByExtras.has(doc.extras_id)) txDocsByExtras.set(doc.extras_id, [])
      txDocsByExtras.get(doc.extras_id)!.push(doc)
    }
    for (const s of statements || []) {
      if (!sectionMap.has('extras')) sectionMap.set('extras', [])
      if (s.pdf_path) {
        const { data } = await sb.storage.from('extrase-pdf').download(s.pdf_path)
        if (data) {
          const bytes = Buffer.from(await data.arrayBuffer())
          const hash = hashBytes(bytes)
          if (!seenStatementHashes.has(hash)) {
            seenStatementHashes.add(hash)
            sectionMap.get('extras')!.push({ path: '', name: s.pdf_nume || 'extras.pdf', type: 'application/pdf', bucket: 'memory', bytes })
          }
        }
      } else {
        // Extras importat din CSV, fara PDF al bancii atasat: generam un PDF cu tranzactiile lui,
        // ca acest cont (ex. EUR) sa nu lipseasca din pachet.
        const gen = await generateExtrasTablePdfBytes(s.id, { firmaNume, lunaLabel, valuta: s.valuta, iban: s.iban })
        if (gen) sectionMap.get('extras')!.push({ path: '', name: `extras_${safeName(String(s.valuta || 'cont'))}_din_csv.pdf`, type: 'application/pdf', bucket: 'memory', bytes: gen })
      }
      // Documentele tranzactiilor acestui extras - incluse MEREU, chiar daca extrasul n-are PDF propriu
      // (altfel documentele unui cont importat din CSV s-ar pierde complet din pachet).
      for (const doc of txDocsByExtras.get(s.id) || []) {
        sectionMap.get('extras')!.push({ path: doc.fisier_path, name: doc.fisier_nume, type: doc.fisier_tip, bucket: 'documente' })
      }
    }
    // Documente atașate pe tranzacții fără extras brut disponibil (fallback rar)
    const attachedToKnownStatements = new Set((statements || []).map(s => s.id))
    for (const [extrasId, groupedDocs] of txDocsByExtras) {
      if (attachedToKnownStatements.has(extrasId)) continue
      if (!sectionMap.has('extras')) sectionMap.set('extras', [])
      for (const doc of groupedDocs)
        sectionMap.get('extras')!.push({ path: doc.fisier_path, name: doc.fisier_nume, type: doc.fisier_tip, bucket: 'documente' })
    }
    if (txDocsWithoutStatement.length) {
      if (!sectionMap.has('extras')) sectionMap.set('extras', [])
      for (const doc of txDocsWithoutStatement)
        sectionMap.get('extras')!.push({ path: doc.fisier_path, name: doc.fisier_nume, type: doc.fisier_tip, bucket: 'documente' })
    }
    // Documente din categorii
    for (const doc of docs || []) {
      const section = pathToSection(doc.fisier_path)
      if (!sectionMap.has(section)) sectionMap.set(section, [])
      sectionMap.get(section)!.push({ path: doc.fisier_path, name: doc.fisier_nume, type: doc.fisier_tip, bucket: 'documente', furnizor: doc.furnizor, created_at: doc.created_at, data_document: doc.data_document, numar_document: doc.numar_document })
    }
    if (exportFirmaId && firmaNume && moduleOrder.includes('bonuri')) {
      const bonuriBytes = await generateBonuriPdfBytes(exportFirmaId, firmaNume)
      if (bonuriBytes) sectionMap.set('bonuri', [{ path: '', name: 'lista_bonuri.pdf', type: 'application/pdf', bucket: 'memory', bytes: bonuriBytes }])
    }
    // Emag: avizele impreuna cu facturile lor proprii, in ordinea din task-uri
    if (sectionMap.has('emag')) {
      sectionMap.set('emag', await ordoneazaEmag(sectionMap.get('emag')!.map(e => ({ ...e, fisier_path: e.path })), textAvizDin))
    }
    // Restul sectiunilor (mai putin extras, care isi are deja ordinea cronologica proprie mai sus,
    // si emag, sortat separat chiar deasupra) - ordonate dupa data reala a documentului.
    for (const [section, entries] of sectionMap) {
      if (section === 'extras' || section === 'emag') continue
      entries.sort((a, b) => dataReferintaEntry(a).localeCompare(dataReferintaEntry(b)))
    }

    // Ordinea secțiunilor după modulele firmei
    const ordered: string[] = []
    for (const mod of moduleOrder) {
      if (sectionMap.has(mod)) ordered.push(mod)
    }
    // Booking · Borderou nu mai e o pagină/modul propriu-zis (a fost unit cu Booking · Facturi),
    // deci nu mai apare în lista de module a firmei — îl punem totuși lângă facturile lui, nu la coadă.
    if (sectionMap.has('booking-borderou') && !ordered.includes('booking-borderou')) {
      const i = ordered.indexOf('booking-facturi')
      ordered.splice(i >= 0 ? i + 1 : ordered.length, 0, 'booking-borderou')
    }
    for (const sec of sectionMap.keys()) {
      if (!ordered.includes(sec)) ordered.push(sec)
    }

    const nonEmpty = ordered.filter(s => (sectionMap.get(s) || []).length > 0)
    // Lista de discrepante 5StarDesk (randurile bifate, cu note) - dupa sectiunea 5StarDesk.
    const adaugaDiscrepante = async () => {
      const b = await generateDiscrepantePdfBytes(lunaId, firmaNume || '', lunaLabel || '')
      if (b) { addSectionCover(merged, coverFont, 'Listă discrepanțe 5StarDesk'); await embedDoc(merged, Buffer.from(b), 'application/pdf', 'lista_discrepante_5stardesk.pdf') }
    }
    for (const section of nonEmpty) {
      addSectionCover(merged, coverFont, sectionLabel(section))
      for (const entry of sectionMap.get(section) || []) {
        if (entry.bucket === 'memory' && entry.bytes) {
          await embedDoc(merged, Buffer.from(entry.bytes), entry.type, entry.name)
          continue
        }
        const { data } = await sb.storage.from(entry.bucket).download(entry.path)
        if (!data) continue
        const buf = Buffer.from(await data.arrayBuffer())
        await embedDoc(merged, entry.bucket === 'documente' ? await primaPaginaLaExport(buf, { nume: entry.name, tip: entry.type, furnizor: entry.furnizor }) : buf, entry.type, entry.name)
      }
      // Notele de pe tranzacții (tab-ul Note din Extras) - o pagină separată, imediat după extras,
      // ca să ajungă și ea la contabilitate o dată cu restul documentelor, nu doar vizibilă în aplicație.
      if (section === 'extras' && firmaNume && lunaLabel) {
        const noteBytes = await generateNotePdfBytes(lunaId, firmaNume, lunaLabel)
        if (noteBytes) {
          addSectionCover(merged, coverFont, 'Note tranzacții')
          await embedDoc(merged, Buffer.from(noteBytes), 'application/pdf', 'note_tranzactii.pdf')
        }
      }
      if (section === '5stardesk') await adaugaDiscrepante()
    }
    if (!nonEmpty.includes('5stardesk')) await adaugaDiscrepante()
  } else {
    // PDF per-secțiune (sau fără firmaSlug): pagină cu numele categoriei, apoi extras + documente secțiunii
    const label = scope?.section ? sectionLabel(scope.section) : isExtras ? sectionLabel('extras') : 'Documente'
    addSectionCover(merged, coverFont, label)
    const seenStatementHashes = new Set<string>()
    const txDocsByExtras = new Map<string, typeof extrasTxDocs>()
    const txDocsWithoutStatement: typeof extrasTxDocs = []
    for (const doc of extrasTxDocs) {
      if (!doc.extras_id) { txDocsWithoutStatement.push(doc); continue }
      if (!txDocsByExtras.has(doc.extras_id)) txDocsByExtras.set(doc.extras_id, [])
      txDocsByExtras.get(doc.extras_id)!.push(doc)
    }
    for (const s of statements || []) {
      if (s.pdf_path) {
        const { data } = await sb.storage.from('extrase-pdf').download(s.pdf_path)
        if (data) {
          const bytes = Buffer.from(await data.arrayBuffer())
          const hash = hashBytes(bytes)
          if (!seenStatementHashes.has(hash)) {
            seenStatementHashes.add(hash)
            await embedDoc(merged, bytes, 'application/pdf', s.pdf_nume || 'extras.pdf')
          }
        }
      } else {
        // Extras din CSV fara PDF al bancii: generam un PDF cu tranzactiile lui.
        const gen = await generateExtrasTablePdfBytes(s.id, { firmaNume, lunaLabel, valuta: s.valuta, iban: s.iban })
        if (gen) await embedDoc(merged, Buffer.from(gen), 'application/pdf', `extras_${safeName(String(s.valuta || 'cont'))}_din_csv.pdf`)
      }
      // Documentele tranzactiilor - incluse mereu, chiar si cand extrasul n-are PDF propriu.
      for (const doc of txDocsByExtras.get(s.id) || []) {
        const { data: docBytes } = await sb.storage.from('documente').download(doc.fisier_path)
        if (!docBytes) continue
        await embedDoc(merged, await primaPaginaLaExport(Buffer.from(await docBytes.arrayBuffer()), { nume: doc.fisier_nume, tip: doc.fisier_tip }), doc.fisier_tip, doc.fisier_nume)
      }
    }
    const attachedToKnownStatements = new Set((statements || []).map(s => s.id))
    const remainingExtrasDocs = [
      ...[...txDocsByExtras.entries()].filter(([extrasId]) => !attachedToKnownStatements.has(extrasId)).flatMap(([, value]) => value),
      ...txDocsWithoutStatement,
    ]
    for (const doc of remainingExtrasDocs) {
      const { data } = await sb.storage.from('documente').download(doc.fisier_path)
      if (!data) continue
      await embedDoc(merged, await primaPaginaLaExport(Buffer.from(await data.arrayBuffer()), { nume: doc.fisier_nume, tip: doc.fisier_tip, furnizor: (doc as { furnizor?: string | null }).furnizor }), doc.fisier_tip, doc.fisier_nume)
    }
    const orderedDocs = (scope?.section === 'emag' || scope?.section === 'emag-calcul')
      ? await ordoneazaEmag(docs || [], textAvizDin)
      : (docs || []).slice().sort((a, b) => String(a.data_document || a.created_at || '').localeCompare(String(b.data_document || b.created_at || '')))
    for (const doc of orderedDocs) {
      const { data } = await sb.storage.from('documente').download(doc.fisier_path)
      if (!data) continue
      await embedDoc(merged, await primaPaginaLaExport(Buffer.from(await data.arrayBuffer()), { nume: doc.fisier_nume, tip: doc.fisier_tip, furnizor: (doc as { furnizor?: string | null }).furnizor }), doc.fisier_tip, doc.fisier_nume)
    }
    if (scope?.section === '5stardesk') {
      const b = await generateDiscrepantePdfBytes(lunaId, firmaNume || '', lunaLabel || '')
      if (b) { addSectionCover(merged, coverFont, 'Listă discrepanțe 5StarDesk'); await embedDoc(merged, Buffer.from(b), 'application/pdf', 'lista_discrepante_5stardesk.pdf') }
    }
    if (isExtras && firmaNume && lunaLabel) {
      const noteBytes = await generateNotePdfBytes(lunaId, firmaNume, lunaLabel)
      if (noteBytes) {
        addSectionCover(merged, coverFont, 'Note tranzacții')
        await embedDoc(merged, Buffer.from(noteBytes), 'application/pdf', 'note_tranzactii.pdf')
      }
    }
  }

  if (!merged.getPageCount())
    return NextResponse.json({ error: 'Documentele nu au putut fi convertite în PDF (format nesuportat)' }, { status: 422 })
  const bytes = await merged.save()
  const fileName = `${safeName(title || 'documente_generale')}.pdf`
  return new NextResponse(Buffer.from(bytes), {
    headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${fileName}"` },
  })
}
