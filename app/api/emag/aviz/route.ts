import { NextRequest, NextResponse } from 'next/server'
import { finalizeazaDocument } from '@/lib/denumire-document'
import { getServiceSupabase } from '@/lib/supabase/server'
import Anthropic from '@anthropic-ai/sdk'
import { extractText, getDocumentProxy } from 'unpdf'
import { clasificaAviz, esteAvizPlata, lunaAvizeAsteptata, ETICHETA_PIATA, cheieAvizNoua } from '@/lib/emag-aviz-clasificare'
import { esteLunaCalendaristica } from '@/lib/firma-config'

interface ExtractedInvoice {
  categorie?: string
  idDocument?: string
  serieDocument?: string
  dataDocument?: string
  valoare?: number
}

interface OrphanInvoice {
  id: string
  task_key: string
  numar_document: string | null
  fisier_nume: string
}

function currencyForTaskKey(taskKey?: string | null) {
  const key = String(taskKey || '').toLowerCase()
  if (key.includes('_bg')) return 'EUR'
  if (key.includes('_hu')) return 'HUF'
  return 'RON'
}

function safePart(value: string, fallback: string) {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || fallback
}

function normalize(value: string) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function taskKeyFromPath(path?: string | null) {
  return String(path || '').split('/emag-facturi/')[1]?.split('/')[0] || ''
}

function invoiceMatches(numarCautare?: string | null, doc?: OrphanInvoice | null) {
  const target = normalize(numarCautare || '')
  if (!target || !doc) return false
  const docNo = normalize(doc.numar_document || '')
  const docName = normalize(doc.fisier_nume || '')
  const trailing = normalize(String(numarCautare || '').match(/(\d+)$/)?.[1] || '')
  return (!!docNo && (docNo === target || docNo.includes(target) || target.includes(docNo))) ||
    (!!docName && (docName.includes(target) || (!!trailing && trailing.length >= 4 && docName.includes(trailing))))
}

async function analyzeAviz(bytes: Buffer) {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  const response = await client.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 2000,
    messages: [{ role:'user', content:[
      { type:'document', source:{ type:'base64', media_type:'application/pdf', data:bytes.toString('base64') } },
      { type:'text', text:`Analizeaza avizul de plata eMAG Marketplace (tabelul cu documentele platite).
Returneaza DOAR JSON valid:
{"numarAviz":"2027-4100118186","dataAviz":"2026-07-03","facturi":[{"categorie":"Factura comision","idDocument":"2027-1000507403","serieDocument":"C-MKTP-5683369","dataDocument":"2026-07-02","valoare":-34.82}]}
Extrage DOAR liniile care au "Serie document" real (nu "n/a") - acestea sunt facturile pentru care trebuie cautat si descarcat documentul din portalul eMAG.
Ignora liniile cu Serie document = "n/a" (incasari ramburs, incasari card online, retineri curier etc - nu sunt facturi de descarcat).
serieDocument = intreaga valoare din coloana "Serie document", COMPLETA, caracter cu caracter, fara sa scoti sau sa scurtezi vreo parte (prefixe precum "C-MKTP-" sau cifre precum "100" de la inceput NU se elimina).
valoare = numar (poate fi negativ), fara simbol monetar.` },
    ] }],
  })
  const text = response.content.filter(block=>block.type==='text').map(block=>(block as {text:string}).text).join('')
  const match = text.match(/\{[\s\S]*\}/)
  return match ? JSON.parse(match[0]) as { numarAviz?:string; dataAviz?:string; facturi?:ExtractedInvoice[] } : {}
}

export async function GET(req: NextRequest) {
  const lunaId = req.nextUrl.searchParams.get('lunaId')
  if (!lunaId) return NextResponse.json({})
  const sb = getServiceSupabase()

  const { data: avize, error } = await sb.from('documente')
    .select('id,furnizor,numar_document,fisier_nume,fisier_path,fisier_marime,suma,created_at,data_document')
    .eq('luna_id', lunaId)
    .eq('modul', 'emag')
    .eq('tip_document', 'aviz_plata')
    .order('data_document', { ascending: true, nullsFirst: true })
    .order('created_at', { ascending: true })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const documentIds = (avize || []).map(a => a.id)
  const { data: facturi } = documentIds.length
    ? await sb.from('emag_avize_facturi').select('*').in('document_id', documentIds)
    : { data: [] }

  const facturaDocIds = [...new Set((facturi || []).map(f => f.factura_document_id).filter(Boolean))]
  const { data: facturaDocs } = facturaDocIds.length
    ? await sb.from('documente').select('id,fisier_nume').in('id', facturaDocIds)
    : { data: [] }
  const facturaDocById = new Map((facturaDocs || []).map(d => [d.id, d.fisier_nume]))
  const linkedFacturaIds = new Set(facturaDocIds)

  const { data: emagFacturiDocs } = await sb.from('documente')
    .select('id,fisier_path,fisier_nume,furnizor,numar_document')
    .eq('luna_id', lunaId)
    .eq('modul', 'emag')
    .eq('tip_document', 'factura')
    .like('fisier_path', '%/emag-facturi/%')

  const orphanByTask: Record<string, OrphanInvoice[]> = {}
  for (const doc of emagFacturiDocs || []) {
    if (linkedFacturaIds.has(doc.id)) continue
    const taskKey = cheieAvizNoua(doc.furnizor || taskKeyFromPath(doc.fisier_path))
    if (!taskKey) continue
    if (!orphanByTask[taskKey]) orphanByTask[taskKey] = []
    orphanByTask[taskKey].push({
      id: doc.id,
      task_key: taskKey,
      numar_document: doc.numar_document || null,
      fisier_nume: doc.fisier_nume,
    })
  }

  const facturiEnriched = (facturi || []).map(f => ({
    ...f,
    valuta: currencyForTaskKey(f.task_key),
    factura_fisier_nume: f.factura_document_id ? facturaDocById.get(f.factura_document_id) || null : null,
  }))

  const result: Record<string, { documentId:string|null; avizNumber:string; fisierNume:string; sumaAviz?:number|null; invoices:typeof facturiEnriched; orphanInvoices?:OrphanInvoice[] }> = {}
  // eMAG plateste uneori de mai multe ori in aceeasi jumatate de luna (ex. Dante 02.10 si 09.10, Heyblu
  // saptamanal): primul aviz ramane pe cheia task-ului, urmatoarele pe „cheie#2”, „cheie#3”... (aceleasi
  // facturi, aceeasi categorie) - interfata le arata ca randuri separate sub task.
  for (const a of avize || []) {
    const baza = cheieAvizNoua(a.furnizor || '')
    let cheie = baza
    for (let n = 2; result[cheie]; n++) cheie = `${baza}#${n}`
    result[cheie] = {
      documentId: a.id,
      avizNumber: a.numar_document || '',
      fisierNume: a.fisier_nume,
      sumaAviz: a.suma == null ? null : Number(a.suma),
      invoices: facturiEnriched.filter(f => f.document_id === a.id),
      orphanInvoices: cheie === baza ? orphanByTask[baza] || [] : [],
    }
  }
  for (const [taskKey, orphanInvoices] of Object.entries(orphanByTask)) {
    if (result[taskKey]) continue
    result[taskKey] = {
      documentId: null,
      avizNumber: '',
      fisierNume: '',
      invoices: [],
      orphanInvoices,
    }
  }
  return NextResponse.json(result)
}

export async function POST(req: NextRequest) {
  try {
    const fd = await req.formData()
    const file = fd.get('file') as File | null
    const firmaId = fd.get('firmaId') as string
    const lunaId = fd.get('lunaId') as string
    let taskKey = fd.get('taskKey') as string
    if (!file || !firmaId || !lunaId || !taskKey)
      return NextResponse.json({ error: 'Adaugă PDF-ul avizului, firma, luna și task-ul' }, { status: 400 })

    const bytes = Buffer.from(await file.arrayBuffer())
    if (file.type !== 'application/pdf' && !bytes.subarray(0, 5).equals(Buffer.from('%PDF-')))
      return NextResponse.json({ error: 'Este acceptat doar un fișier PDF' }, { status: 422 })

    // „Încarcă tot”: categoria se alege din textul avizului (piata, Heyblu, jumatatea de luna)
    if (taskKey === 'auto') {
      let text = ''
      try { text = String((await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: true })).text || '') } catch {}
      if (!esteAvizPlata(text)) return NextResponse.json({ nuEAviz: true })
      const c = clasificaAviz(text)
      if (!c) return NextResponse.json({ error: 'Aviz de plată nerecunoscut (lipsește numărul sau data)' }, { status: 422 })
      const sbAuto = getServiceSupabase()
      const [{ data: luna }, { data: firma }] = await Promise.all([
        sbAuto.from('luni_contabile').select('luna').eq('id', lunaId).single(),
        sbAuto.from('firme').select('slug').eq('id', firmaId).single(),
      ])
      const asteptata = luna?.luna ? lunaAvizeAsteptata(luna.luna, esteLunaCalendaristica(firma?.slug)) : null
      if (asteptata && c.data.slice(0, 7) !== asteptata)
        return NextResponse.json({ error: `Avizul ${c.numar} e din ${c.data.split('-').reverse().join('.')} — nu aparține acestei luni (avize din ${asteptata.split('-').reverse().join('.')})`, taskKey: c.taskKey }, { status: 422 })
      // acelasi aviz deja incarcat in categoria lui -> nu se incarca din nou
      const { data: deja } = await sbAuto.from('documente').select('id').eq('luna_id', lunaId).eq('modul', 'emag')
        .eq('tip_document', 'aviz_plata').eq('furnizor', c.taskKey).eq('numar_document', c.numar).limit(1)
      if (deja?.length) return NextResponse.json({ ok: true, existent: true, taskKey: c.taskKey, avizNumber: c.numar, eticheta: ETICHETA_PIATA[c.piata] })
      taskKey = c.taskKey
    } else {
      // upload pe o piata anume (campul „+ Adauga avize” / rândul de aviz): verificam totusi ca e CHIAR un aviz,
      // ca sa nu ajunga o factura stocata ca „aviz” (ex. o factura de comision C-MKTP-… intr-un lot de PDF-uri).
      let text = ''
      try { text = String((await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: true })).text || '') } catch {}
      if (text && !esteAvizPlata(text)) return NextResponse.json({ error: 'PDF-ul nu pare un aviz de plată eMAG. Dacă e o factură, folosește „+ Factură” de la avizul potrivit sau „Încarcă tot” (sortează singur avizele de facturi).' }, { status: 422 })
    }

    let extracted: { numarAviz?:string; dataAviz?:string; facturi?:ExtractedInvoice[] } = {}
    try { extracted = await analyzeAviz(bytes) } catch {}

    const avizNumber = String(extracted.numarAviz || '')
    const fileName = `${safePart(avizNumber || 'aviz', 'aviz')}_${Date.now()}.pdf`
    const path = `${firmaId}/${lunaId}/emag-avize/${taskKey}/${fileName}`

    const sb = getServiceSupabase()
    const { error: storageError } = await sb.storage.from('documente').upload(path, bytes, { contentType: 'application/pdf' })
    if (storageError) return NextResponse.json({ error: storageError.message }, { status: 500 })

    const { data: doc, error } = await sb.from('documente').insert({
      firma_id: firmaId,
      luna_id: lunaId,
      modul: 'emag',
      tip_document: 'aviz_plata',
      furnizor: taskKey,
      numar_document: avizNumber,
      // data avizului (platii) — pentru ordonarea „plata 1, 2, 3…” dupa data si pentru afisare
      data_document: extracted.dataAviz || null,
      // moneda avizului e data de piata (BG=EUR, HU=HUF, rest RON) - altfel citirea generala putea lua
      // „RON” din nota de subsol („the payment was made in RON”) si numele iesea „... 228,08 RON”
      valuta: currencyForTaskKey(taskKey),
      fisier_path: path,
      fisier_nume: fileName,
      fisier_tip: 'application/pdf',
      fisier_marime: bytes.length,
      in_zip: true,
    }).select('id').single()
    if (error || !doc) {
      await sb.storage.from('documente').remove([path])
      return NextResponse.json({ error: error?.message || 'Eroare salvare' }, { status: 500 })
    }
    await finalizeazaDocument(sb, doc.id)

    const invoices = extracted.facturi || []
    const valuta = currencyForTaskKey(taskKey)
    let inserted: unknown[] = []
    if (invoices.length) {
      const rows = invoices.map(inv => ({
        document_id: doc.id,
        luna_id: lunaId,
        task_key: taskKey,
        categorie: inv.categorie || '',
        id_document: inv.idDocument || '',
        serie_document: inv.serieDocument || '',
        numar_cautare: inv.serieDocument || '',
        data_document: inv.dataDocument || '',
        valoare: Number(inv.valoare) || 0,
      }))
      const { data: insertedRows, error: insError } = await sb.from('emag_avize_facturi').insert(rows).select('*')
      if (insError) {
        await sb.from('documente').delete().eq('id', doc.id)
        await sb.storage.from('documente').remove([path])
        return NextResponse.json({ error: insError.message }, { status: 500 })
      }
      const { data: existingDocs } = await sb.from('documente')
        .select('id,fisier_nume,numar_document')
        .eq('luna_id', lunaId)
        .eq('modul', 'emag')
        .eq('tip_document', 'factura')
        .eq('furnizor', taskKey)
        .like('fisier_path', `%/emag-facturi/${taskKey}/%`)

      const usedDocs = new Set<string>()
      for (const row of insertedRows || []) {
        const match = (existingDocs || []).find(existingDoc => !usedDocs.has(existingDoc.id) && invoiceMatches(row.numar_cautare, { ...existingDoc, task_key: taskKey }))
        if (!match) continue
        usedDocs.add(match.id)
        await sb.from('emag_avize_facturi').update({ factura_document_id: match.id }).eq('id', row.id)
        row.factura_document_id = match.id
      }
      inserted = (insertedRows || []).map(row => ({ ...row, valuta }))
    }

    // Se inlocuieste doar ACELASI aviz incarcat din nou (acelasi numar). Un aviz cu alt numar in aceeasi
    // categorie e o plata in plus (eMAG plateste si de 2-4 ori pe luna) - se pastreaza amandoua; inainte
    // al doilea aviz il stergea pe primul.
    const { data: olderAvize } = avizNumber ? await sb.from('documente')
      .select('id,fisier_path')
      .eq('firma_id', firmaId)
      .eq('luna_id', lunaId)
      .eq('modul', 'emag')
      .eq('tip_document', 'aviz_plata')
      .eq('furnizor', taskKey)
      .eq('numar_document', avizNumber)
      .neq('id', doc.id) : { data: [] }
    const olderIds = (olderAvize || []).map(a => a.id)
    if (olderIds.length) {
      await sb.from('emag_avize_facturi').delete().in('document_id', olderIds)
      await sb.from('documente').delete().in('id', olderIds)
      const oldPaths = (olderAvize || []).map(a => a.fisier_path).filter(Boolean)
      if (oldPaths.length) await sb.storage.from('documente').remove(oldPaths)
    }

    return NextResponse.json({ ok: true, taskKey, documentId: doc.id, avizNumber, fisierNume: fileName, invoices: inserted })
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'Avizul lipsește' }, { status: 400 })
  const sb = getServiceSupabase()
  const { data: document } = await sb.from('documente').select('id,fisier_path').eq('id', id).eq('modul', 'emag').eq('tip_document', 'aviz_plata').single()
  if (!document) return NextResponse.json({ error: 'Avizul nu a fost găsit' }, { status: 404 })
  const { error } = await sb.from('documente').delete().eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  await sb.storage.from('documente').remove([document.fisier_path])
  return NextResponse.json({ ok: true })
}
