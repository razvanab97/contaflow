import { NextRequest, NextResponse } from 'next/server'
import { getServiceSupabase } from '@/lib/supabase/server'
import { importInboxDocumentSplitting } from '@/lib/inbox-facturi'
import { currentWorkMonthKey } from '@/lib/accounting-period'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const ALLOWED = new Set(['application/pdf', 'image/jpeg', 'image/png'])

// Facturile atasate in fereastra asistentului intra in Inbox Facturi prin fluxul existent (aceeasi
// extragere AI, aceleasi verificari). Firma e OPTIONALA: daca utilizatorul o mentioneaza/alege, o
// IMPUNEM (fortaFirma) - documentul merge la ea; daca nu, se detecteaza automat dupa CUI/AI. Luna de
// contabilitate vine din data facturii, iar plata se cauta in tranzactii (extrasul lunii urmatoare).
export async function POST(req: NextRequest) {
  const fd = await req.formData()
  const slug = String(fd.get('firma') || '').trim()
  const lunaIn = String(fd.get('luna') || '').trim()
  const luna = /^\d{4}-\d{2}$/.test(lunaIn) ? lunaIn : currentWorkMonthKey()
  const files = fd.getAll('file').filter((f): f is File => f instanceof File && f.size > 0)
  if (!files.length) return NextResponse.json({ error: 'Niciun fișier atașat.' }, { status: 400 })
  if (files.some(f => !ALLOWED.has(f.type))) return NextResponse.json({ error: 'Sunt acceptate doar PDF, JPG și PNG.' }, { status: 400 })

  const sb = getServiceSupabase()
  const { data: firmeRows } = await sb.from('firme').select('id,slug,nume').eq('activa', true)
  const firme = (firmeRows || []) as { id: string; slug: string; nume: string }[]
  let firmaAleasa: { id: string; slug: string; nume: string } | null = null
  if (slug) {
    firmaAleasa = firme.find(f => f.slug === slug) || null
    if (!firmaAleasa) return NextResponse.json({ error: `Firmă necunoscută: "${slug}".` }, { status: 404 })
  }
  // Firma de rezerva pentru auto-detectare (nu se foloseste daca firma nu e detectata sigur - vezi requireDetectedFirm).
  const fallbackId = firmaAleasa?.id || firme.find(f => f.slug !== 'proiect-ab-textile')?.id || firme[0]?.id || ''
  if (!fallbackId) return NextResponse.json({ error: 'Nicio firmă activă în platformă.' }, { status: 500 })

  const imported = []
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer())
    try {
      imported.push(...await importInboxDocumentSplitting({
        sb, bytes, mediaType: file.type, originalName: file.name,
        firmaId: fallbackId, lunaId: '', luna,
        sourceLabel: 'Asistent AI',
        fortaFirma: !!firmaAleasa,       // firma mentionata -> impusa
        requireDetectedFirm: !firmaAleasa, // fara firma -> doar daca o detectam sigur (CUI/AI)
      }))
    } catch (err) {
      imported.push({ duplicate: false, skipped: true, skipReason: err instanceof Error ? err.message : 'Import eșuat', targetFirma: null, source: 'Asistent AI', extracted: null, doc: undefined })
    }
  }

  // Eticheta lunii de lucru (AAAA-LL) pentru fiecare document importat.
  const lunaIds = [...new Set(imported.map(r => r.doc?.luna_id).filter(Boolean) as string[])]
  const { data: luniRows } = lunaIds.length ? await sb.from('luni_contabile').select('id,luna').in('id', lunaIds) : { data: [] as { id: string; luna: string }[] }
  const lunaLabel = (id?: string) => { const r = (luniRows || []).find(x => x.id === id); return r ? String(r.luna).slice(0, 7) : null }

  const rezultate = imported.map(r => ({
    skipped: !!r.skipped, skipReason: r.skipReason || null, duplicate: !!r.duplicate,
    firma: r.targetFirma || firmaAleasa?.nume || null,
    luna: lunaLabel(r.doc?.luna_id),
    furnizor: r.extracted?.furnizor || (r.doc?.furnizor ? String(r.doc.furnizor).split('|')[0].trim() : null),
    numar: r.doc?.numar_document || r.extracted?.numarDocument || null,
    suma: r.doc?.suma ?? r.extracted?.suma ?? null,
    valuta: r.extracted?.moneda || 'RON',
    data: r.doc?.data_document || r.extracted?.dataDocument || null,
    platit: r.doc?.platit ?? null,
    dataPlatii: r.doc?.data_platii || null,
    id: r.doc?.id || null,
  }))
  return NextResponse.json({ imported: rezultate, firmaAleasa: firmaAleasa?.nume || null, auto: !firmaAleasa })
}
