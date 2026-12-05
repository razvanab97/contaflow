import { NextRequest, NextResponse } from 'next/server'
import JSZip from 'jszip'
import { getServiceSupabase } from '@/lib/supabase/server'
import { citesteBorderouEmag, ETICHETA_BORDEROU_EMAG, platformaDinTaskKey, RE_AVIZ_CASH, RE_AVIZ_CARD, type BorderouEmag, type TipBorderouEmag } from '@/lib/emag-borderou'
import { lunaAvizeAsteptata, codPiataAviz } from '@/lib/emag-aviz-clasificare'
import { esteLunaCalendaristica } from '@/lib/firma-config'
import { citesteAvizComplet } from '@/lib/emag-aviz-complet'
import { cursuriBnrSigur } from '@/lib/curs-bnr'
import { getConcluzieEmag } from '@/lib/emag-concluzie'

export const maxDuration = 60

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const lei = (n: number) => n.toFixed(2).replace('.', ',')
const zi = (d: string) => d.split('-').reverse().join('.')
const NUME_SCURT: Record<TipBorderouEmag, string> = { dp_cash: 'Desfasurator plata eMAG cash', dp_card: 'Desfasurator plata eMAG card', dc: 'Decont comision eMAG', extras_cont: 'Extras cont eMAG' }
type Sb = ReturnType<typeof getServiceSupabase>

// Borderourile eMAG = DOAR desfasuratoarele de plata (DP cash / card, pe fiecare jumatate de luna): se
// incarca toate odata, data borderoului = data platii (pentru eCap). Fiecare e verificat cu avizul lui:
// DP cash = „Incasari ramburs”, DP card = „Incasari card online” + notificarea Heyblu din aceeasi jumatate.
// (DC si extrasul de cont sunt recunoscute, dar refuzate aici.)
export async function POST(req: NextRequest) {
  const fd = await req.formData()
  const files = fd.getAll('files') as File[]
  const firmaId = fd.get('firmaId') as string
  const lunaId = fd.get('lunaId') as string
  if (!files.length || !firmaId || !lunaId) return NextResponse.json({ error: 'Date lipsă' }, { status: 400 })
  const sb = getServiceSupabase()
  const [{ data: firma }, { data: luna }] = await Promise.all([
    sb.from('firme').select('nume,slug').eq('id', firmaId).single(),
    sb.from('luni_contabile').select('luna').eq('id', lunaId).single(),
  ])
  const numeFirma = String(firma?.nume || '').replace(/\s+S\.?R\.?L\.?$/i, '')
  const lunaPlati = luna?.luna ? lunaAvizeAsteptata(luna.luna, esteLunaCalendaristica(firma?.slug)) : null

  const rezultate: { fisier: string; ok: boolean; text: string }[] = []
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) { rezultate.push({ fisier: file.name, ok: false, text: 'nu e un fișier .xlsx' }); continue }
    let b: BorderouEmag
    try { b = await citesteBorderouEmag(bytes, file.name) } catch (e) { rezultate.push({ fisier: file.name, ok: false, text: e instanceof Error ? e.message : String(e) }); continue }
    // sectiunea tine DOAR desfasuratoarele de plata (DP cash / card)
    if (b.tip !== 'dp_cash' && b.tip !== 'dp_card') { rezultate.push({ fisier: file.name, ok: false, text: `${ETICHETA_BORDEROU_EMAG[b.tip]} — aici se adaugă doar desfășurătoarele de plată (…_dp_….xlsx)` }); continue }
    if ((b.tip === 'dp_cash' || b.tip === 'dp_card') && lunaPlati && b.data && b.data.slice(0, 7) !== lunaPlati) {
      rezultate.push({ fisier: file.name, ok: false, text: `plata din ${zi(b.data)} nu aparține acestei luni (plăți din ${lunaPlati.split('-').reverse().join('.')})` }); continue
    }
    const path = `${firmaId}/${lunaId}/emag-borderou/${b.tip}_${b.id}_${Date.now()}.xlsx`
    const { error: upErr } = await sb.storage.from('documente').upload(path, bytes, { contentType: XLSX_MIME })
    if (upErr) { rezultate.push({ fisier: file.name, ok: false, text: upErr.message }); continue }
    const val = b.valuta || 'RON'
    const fisierNume = `${numeFirma} - ${NUME_SCURT[b.tip]}${b.platforma ? ` ${b.platforma.replace('eMAG ', '')}` : ''} ${b.id}${b.data ? ` - ${zi(b.data)}` : ''} - ${lei(b.total)} ${val}.xlsx`
    const { data: doc, error } = await sb.from('documente').insert({
      firma_id: firmaId, luna_id: lunaId, modul: 'emag', tip_document: 'borderou',
      furnizor: b.tip, numar_document: b.id, data_document: b.data, suma: b.total, valuta: b.valuta || 'RON',
      fisier_path: path, fisier_nume: fisierNume, fisier_tip: XLSX_MIME, fisier_marime: bytes.length, in_zip: false,
    }).select('id').single()
    if (error || !doc) { await sb.storage.from('documente').remove([path]); rezultate.push({ fisier: file.name, ok: false, text: error?.message || 'Eroare salvare' }); continue }
    // acelasi borderou (tip + ID) incarcat din nou -> inlocuit
    const { data: vechi } = await sb.from('documente').select('id,fisier_path').eq('luna_id', lunaId).eq('modul', 'emag')
      .eq('tip_document', 'borderou').eq('furnizor', b.tip).eq('numar_document', b.id).neq('id', doc.id)
    if (vechi?.length) {
      await sb.from('documente').delete().in('id', vechi.map(v => v.id))
      await sb.storage.from('documente').remove(vechi.map(v => v.fisier_path).filter(Boolean))
    }
    rezultate.push({ fisier: file.name, ok: true, text: `${ETICHETA_BORDEROU_EMAG[b.tip]} · ${b.id}${b.data ? ` · ${zi(b.data)}` : ''} · ${b.platforma ? `${b.platforma} · ` : ''}total ${lei(b.total)} ${b.valuta || 'RON'}${b.incasari != null && b.incasari !== b.total ? ` (încasări ${lei(b.incasari)})` : ''}${vechi?.length ? ' (înlocuit)' : ''}` })
  }
  return NextResponse.json({ rezultate })
}

interface LinieCache { tip: string; serie: string | null; valoare: number; descriere: string }
interface AvizLuna { id: string; taskKey: string; numar: string; data: string | null; total: number | null; linii: LinieCache[] }

async function avizeLuna(sb: Sb, lunaId: string): Promise<AvizLuna[]> {
  const { data: docs } = await sb.from('documente').select('id,furnizor,numar_document,suma')
    .eq('luna_id', lunaId).eq('modul', 'emag').eq('tip_document', 'aviz_plata')
  const ids = (docs || []).map(d => d.id)
  const { data: cache } = ids.length ? await sb.from('emag_aviz_rezumat').select('document_id,linii,total_plata,data_aviz').in('document_id', ids) : { data: [] }
  const c = new Map((cache || []).map(x => [x.document_id, x]))
  // avizele inca necitite (ex. Concluzia eMAG nu s-a deschis inca luna asta) se citesc acum si se salveaza
  const { data: cuCale } = await sb.from('documente').select('id,fisier_path').in('id', ids.filter(id => !c.has(id)))
  await Promise.all((cuCale || []).map(async d => {
    const { data: f } = await sb.storage.from('documente').download(d.fisier_path)
    const citit = f ? await citesteAvizComplet(new Uint8Array(await f.arrayBuffer())).catch(() => null) : null
    if (!citit) return
    const rand = { document_id: d.id, valuta: citit.valuta, linii: citit.linii, total_plata: citit.totalPlata, data_aviz: citit.dataAviz }
    await sb.from('emag_aviz_rezumat').upsert(rand)
    c.set(d.id, rand as never)
  }))
  return (docs || []).map(d => ({
    id: d.id, taskKey: d.furnizor || '', numar: d.numar_document || '',
    data: c.get(d.id)?.data_aviz || null, total: c.get(d.id)?.total_plata != null ? Number(c.get(d.id)!.total_plata) : (d.suma != null ? Number(d.suma) : null),
    linii: (c.get(d.id)?.linii || []) as LinieCache[],
  }))
}

const zile = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000
// liniile de vanzare din aviz care se potrivesc (si nu se potrivesc cu „fara”, ex. card dar nu ramburs)
const suma = (l: LinieCache[], re: RegExp, fara?: RegExp) => Math.round(l.filter(x => x.tip === 'vanzare' && re.test(x.descriere) && !(fara && fara.test(x.descriere))).reduce((s, x) => s + x.valoare, 0) * 100) / 100
// Notificarea Heyblu nu mai are cheie proprie (intra la eMAG RO): o recunoastem dupa continut — doar „Incasari
// Revolving”, fara incasari card/ramburs. Avizul RO obisnuit are card sau ramburs, deci nu se confunda.
const esteHeyblu = (a: AvizLuna) => suma(a.linii, /revolving/i) > 0 && suma(a.linii, RE_AVIZ_CARD, RE_AVIZ_CASH) === 0 && suma(a.linii, RE_AVIZ_CASH) === 0

function verifica(b: { tip: TipBorderouEmag; id: string; data: string | null; total: number; incasari?: number; peAviz?: Record<string, number>; platforma?: string | null }, avize: AvizLuna[]) {
  const inc = b.incasari ?? b.total
  // doar avizele aceleiasi platforme (RO cu RO, BG cu BG, HU cu HU) - sumele sunt in moneda platformei
  const cod = b.platforma?.replace('eMAG ', '').toLowerCase()
  if (cod) avize = avize.filter(a => codPiataAviz(a.taskKey) === cod)
  const egal = (x: number, y: number) => Math.abs(x - y) < 0.05
  // notificarile Heyblu apropiate de data avizului (±7 zile), ca sa le adaugam la cardul RO
  const heybluAproape = (a: AvizLuna) => codPiataAviz(a.taskKey) === 'ro'
    ? avize.filter(x => esteHeyblu(x) && x.data && a.data && zile(x.data, a.data) <= 7) : []
  if (b.tip === 'dp_cash' || b.tip === 'dp_card') {
    const aproape = avize.filter(a => !esteHeyblu(a) && a.data && b.data && zile(a.data, b.data) <= 3 && a.linii.length)
    if (!aproape.length) return { stare: 'fara_aviz' as const, text: 'niciun aviz citit cu aceeași dată — încarcă avizul / deschide Concluzia eMAG' }
    for (const a of aproape) {
      if (b.tip === 'dp_cash') {
        const r = suma(a.linii, RE_AVIZ_CASH)
        if (egal(r, inc)) return { stare: 'ok' as const, aviz: a.numar, platforma: platformaDinTaskKey(a.taskKey), text: `= Încasări ramburs din avizul ${a.numar}` }
      } else {
        const card = suma(a.linii, RE_AVIZ_CARD, RE_AVIZ_CASH)
        const h = Math.round(heybluAproape(a).reduce((s, x) => s + (x.total || 0), 0) * 100) / 100
        if (egal(card + h, inc)) return { stare: 'ok' as const, aviz: a.numar, platforma: platformaDinTaskKey(a.taskKey), text: `= card ${lei(card)} din avizul ${a.numar}${h ? ` + Heyblu ${lei(h)}` : ''}` }
      }
    }
    const a = aproape.find(x => codPiataAviz(x.taskKey) === 'ro') || aproape[0]
    const asteptat = b.tip === 'dp_cash' ? suma(a.linii, RE_AVIZ_CASH) : suma(a.linii, RE_AVIZ_CARD, RE_AVIZ_CASH)
    // RO card fara nicio notificare Heyblu in preajma: diferenta e (de obicei) chiar plata Heyblu
    const faraHeyblu = b.tip === 'dp_card' && codPiataAviz(a.taskKey) === 'ro' && !heybluAproape(a).length && inc - asteptat > 0
    return {
      stare: 'diferenta' as const, aviz: a.numar, platforma: platformaDinTaskKey(a.taskKey),
      text: faraHeyblu
        ? `lipsește notificarea Heyblu — avizul ${a.numar} are card ${lei(asteptat)}, diferența de ${lei(inc - asteptat)} ar trebui să fie Heyblu`
        : `avizul ${a.numar} are ${lei(asteptat)} — diferență ${lei(inc - asteptat)}`,
    }
  }
  if (b.tip === 'dc') {
    for (const a of avize) {
      const l = a.linii.find(x => x.tip === 'comision' && egal(Math.abs(x.valoare), b.total))
      if (l) return { stare: 'ok' as const, platforma: platformaDinTaskKey(a.taskKey), text: `= factura de comision ${l.serie || ''} din avizul ${a.numar} (net + TVA 21%)` }
    }
    return { stare: avize.some(a => a.linii.length) ? 'diferenta' as const : 'fara_aviz' as const, text: 'nicio factură de comision cu această sumă în avizele lunii' }
  }
  const pe = Object.entries(b.peAviz || {})
  if (!pe.length) return { stare: 'fara_aviz' as const, text: 'nicio compensare pe aviz în extras' }
  const parti = pe.map(([nr, v]) => {
    const a = avize.find(x => x.numar.endsWith(nr))
    return { nr, ok: !!a && a.total != null && egal(a.total, v), lipsa: !a }
  })
  const toate = parti.every(p => p.ok)
  return {
    stare: toate ? 'ok' as const : 'diferenta' as const,
    text: parti.map(p => `aviz ${p.nr} ${p.ok ? '✓' : p.lipsa ? '— nu e în luna asta' : '≠ totalul avizului'}`).join(' · '),
  }
}

type Verificare = ReturnType<typeof verifica> & { dataProcesare?: string | null }
interface DpPentruPotrivire { id: string; tip: TipBorderouEmag; nr: string; data: string | null; incasari: number; platforma: string | null }

// eMAG plateste desfasuratoarele cand vrea (din oct. 2026: saptamanal, uneori doua DP-uri intr-o singura
// plata, ex. DP 17.10 + DP 25.10 platite pe 28.10). Data pentru eCap = data PLATII (avizul), nu „Payout date”.
// Fiecare aviz (RO / BG / HU, in ordinea datelor) plateste primele DP-uri inca neplatite, cu data <= data
// avizului (+3 zile toleranta), a caror suma = suma din aviz:
//  - DP cash  = „Incasari ramburs”;
//  - DP card  = „Incasari card online” + „Incasari Revolving” din aviz + (RO) notificarile Heyblu separate
//    venite dupa avizul anterior, pana la data acestui aviz (Heyblu plateste si singur, intre avize).
function potrivesteDp(dps: DpPentruPotrivire[], avize: AvizLuna[]): Map<string, Verificare> {
  const rez = new Map<string, Verificare>()
  const egal = (x: number, y: number) => Math.abs(x - y) < 0.05
  const plus = (d: string, n: number) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10)
  for (const cod of ['ro', 'bg', 'hu']) {
    const platforma = `eMAG ${cod.toUpperCase()}`
    const principale = avize.filter(a => codPiataAviz(a.taskKey) === cod && !esteHeyblu(a) && a.data && a.linii.length).sort((x, y) => x.data!.localeCompare(y.data!))
    const heyblu = cod === 'ro' ? avize.filter(a => esteHeyblu(a) && a.data && a.total).sort((x, y) => x.data!.localeCompare(y.data!)) : []
    for (const tip of ['dp_cash', 'dp_card'] as const) {
      const coada = dps.filter(d => d.tip === tip && d.data && (d.platforma ? d.platforma === platforma : cod === 'ro')).sort((x, y) => x.data!.localeCompare(y.data!))
      let anterior = ''
      const tinte: { a: AvizLuna; tinta: number; folosit: boolean }[] = []
      for (const a of principale) {
        const hey = tip === 'dp_card' ? heyblu.filter(h => h.data! > anterior && h.data! <= a.data!) : []
        anterior = a.data!
        const card = suma(a.linii, RE_AVIZ_CARD, RE_AVIZ_CASH), revolving = suma(a.linii, /revolving/i)
        const heySuma = Math.round(hey.reduce((s, h) => s + (h.total || 0), 0) * 100) / 100
        const tinta = tip === 'dp_cash' ? suma(a.linii, RE_AVIZ_CASH) : Math.round((card + revolving + heySuma) * 100) / 100
        if (!tinta) continue
        const t = { a, tinta, folosit: false }
        tinte.push(t)
        const eligibile = coada.filter(d => !rez.has(d.id) && d.data! <= plus(a.data!, 3))
        let acc = 0, k = 0
        for (; k < eligibile.length; k++) { acc = Math.round((acc + eligibile[k].incasari) * 100) / 100; if (egal(acc, tinta) || acc > tinta + 0.05) break }
        if (k >= eligibile.length || !egal(acc, tinta)) continue
        const grup = eligibile.slice(0, k + 1)
        t.folosit = true
        const din = tip === 'dp_cash' ? `Încasări ramburs ${lei(tinta)}`
          : [`card ${lei(card)}`, revolving ? `Revolving ${lei(revolving)}` : '', ...hey.map(h => `Heyblu ${lei(h.total || 0)} din ${zi(h.data!)}`)].filter(Boolean).join(' + ')
        for (const d of grup) {
          const impreuna = grup.length > 1 ? ` · plătit împreună cu ${grup.filter(x => x.id !== d.id).map(x => `DP ${x.nr} (${zi(x.data!)})`).join(', ')}` : ''
          rez.set(d.id, { stare: 'ok' as const, aviz: a.numar, platforma, dataProcesare: a.data, text: `plătit pe ${zi(a.data!)} · avizul ${a.numar}: ${din}${impreuna}` })
        }
      }
      // DP-urile ramase: primul aviz neconsumat de la data lor (max. 14 zile) cu suma MAI MARE decat ele -
      // avizul a platit si altceva (ex. HU 20.10.2026: DP 17.10 + incasari vechi din 2024-2025). Data platii
      // se stie, dar diferenta ramane de verificat (sold vechi sau un desfasurator lipsa).
      const ramase = coada.filter(d => !rez.has(d.id))
      for (const t of tinte.filter(x => !x.folosit)) {
        const grup = ramase.filter(d => !rez.has(d.id) && d.data! <= plus(t.a.data!, 3) && t.a.data! <= plus(d.data!, 14))
        const s = Math.round(grup.reduce((x, d) => x + d.incasari, 0) * 100) / 100
        if (!grup.length || s >= t.tinta) continue
        const ce = tip === 'dp_cash' ? 'Încasări ramburs' : 'încasări card'
        for (const d of grup) rez.set(d.id, { stare: 'diferenta' as const, aviz: t.a.numar, platforma, dataProcesare: t.a.data, text: `plătit pe ${zi(t.a.data!)} · avizul ${t.a.numar} are ${ce} ${lei(t.tinta)}, desfășurător${grup.length > 1 ? 'ele' : 'ul'} ${lei(s)} — în plus ${lei(t.tinta - s)}: încasări din alte perioade (ex. sold vechi închis de eMAG) sau un desfășurător lipsă` })
      }
    }
  }
  return rez
}

// GET ?lunaId=… -> lista + verificarea cu avizele · ?download=<id> -> un .xlsx · ?zip=<lunaId> -> toate
export async function GET(req: NextRequest) {
  const sb = getServiceSupabase()
  const lunaLista = req.nextUrl.searchParams.get('lunaId')
  if (lunaLista) {
    const { data } = await sb.from('documente').select('id,furnizor,numar_document,data_document,suma,fisier_nume,fisier_path')
      .eq('luna_id', lunaLista).eq('modul', 'emag').eq('tip_document', 'borderou').in('furnizor', ['dp_cash', 'dp_card']).order('data_document')
    const avize = await avizeLuna(sb, lunaLista)
    // fisierele se citesc din nou: totalul borderoului (toate liniile), incasarile comparate cu avizul, detaliile
    const citite = await Promise.all((data || []).map(async d => {
      const { data: f } = await sb.storage.from('documente').download(d.fisier_path)
      const citit = f ? await citesteBorderouEmag(new Uint8Array(await f.arrayBuffer()), d.fisier_nume).catch(() => null) : null
      return { d, tip: d.furnizor as TipBorderouEmag, citit, total: citit?.total ?? (Number(d.suma) || 0) }
    }))
    const platite = potrivesteDp(citite.map(({ d, tip, citit, total }) => ({ id: d.id, tip, nr: d.numar_document || '', data: d.data_document, incasari: citit?.incasari ?? total, platforma: citit?.platforma || null })), avize)
    const borderouri = citite.map(({ d, tip, citit, total }) => {
      let v: Verificare = platite.get(d.id) || verifica({ tip, id: d.numar_document || '', data: d.data_document, total, incasari: citit?.incasari, peAviz: citit?.peAviz, platforma: citit?.platforma }, avize)
      // DP neplatit in avizele lunii, dar cu un aviz ulterior lipsa: probabil platit in luna urmatoare
      if (!platite.has(d.id) && v.stare !== 'ok' && d.data_document && !avize.some(a => !esteHeyblu(a) && a.data && a.data >= d.data_document!))
        v = { stare: 'fara_aviz' as const, text: `nicio plată eMAG după ${zi(d.data_document)} în avizele lunii — desfășurătorul se plătește cu următorul aviz (adaugă-l când apare)` }
      const platforma = citit?.platforma || ('platforma' in v ? v.platforma : null) || null
      return { id: d.id, tip, eticheta: ETICHETA_BORDEROU_EMAG[tip] || tip, platforma, nr: tip === 'extras_cont' ? null : d.numar_document, data: d.data_document, dataProcesare: v.dataProcesare || null, suma: total, valuta: citit?.valuta || 'RON', incasari: citit?.incasari ?? null, detalii: citit?.detalii || {}, fisier: d.fisier_nume, verificare: v }
    })
    // BG (EUR) / HU (HUF): eMAG plateste in LEI - conversia se face la cursul EFECTIV al incasarii avizului
    // din extras (lei primiti / suma avizului, din Concluzia eMAG); daca incasarea nu e inca in extras, curs BNR
    const straine = borderouri.filter(b => b.valuta !== 'RON')
    const cursAviz = new Map<string, number>()
    if (straine.length) {
      const conc = await getConcluzieEmag(lunaLista).catch(() => null)
      for (const a of conc?.avize || []) if (a.valuta !== 'RON' && a.sursaCurs === 'extras' && a.total) cursAviz.set(a.numar, a.totalLei / a.total)
    }
    const bnr = await cursuriBnrSigur(straine.map(b => b.data))
    const cuLei = borderouri.map(b => {
      if (b.valuta === 'RON') return { ...b, curs: null, sursaCurs: null, sumaLei: b.suma, incasariLei: b.incasari }
      const avizNr = 'aviz' in b.verificare ? (b.verificare as { aviz?: string }).aviz : undefined
      const efectiv = avizNr ? cursAviz.get(avizNr) : undefined
      const k = efectiv ?? (b.data && bnr ? bnr(b.data, b.valuta) : null)
      const lei = (v: number | null) => v != null && k ? Math.round(v * k * 100) / 100 : null
      return { ...b, curs: k ? Math.round(k * 1e6) / 1e6 : null, sursaCurs: efectiv ? 'extras' as const : k ? 'bnr' as const : null, sumaLei: lei(b.suma), incasariLei: lei(b.incasari) }
    })
    // grupat pe platforma (RO, apoi BG, apoi HU), apoi data, cash inaintea cardului
    const ordine: Record<string, number> = { dp_cash: 0, dp_card: 1, dc: 2, extras_cont: 3 }
    const ordinePl: Record<string, number> = { 'eMAG RO': 0, 'eMAG BG': 1, 'eMAG HU': 2 }
    cuLei.sort((a, b) => (ordinePl[a.platforma || ''] ?? 9) - (ordinePl[b.platforma || ''] ?? 9) || String(a.data).localeCompare(String(b.data)) || (ordine[a.tip] ?? 9) - (ordine[b.tip] ?? 9))
    const borderouriSortate = cuLei
    return NextResponse.json({ borderouri: borderouriSortate })
  }
  const lunaZip = req.nextUrl.searchParams.get('zip')
  if (lunaZip) {
    const { data: docs } = await sb.from('documente').select('fisier_path,fisier_nume')
      .eq('luna_id', lunaZip).eq('modul', 'emag').eq('tip_document', 'borderou').in('furnizor', ['dp_cash', 'dp_card']).order('data_document')
    if (!docs?.length) return NextResponse.json({ error: 'Niciun borderou încărcat' }, { status: 404 })
    const zip = new JSZip()
    for (const d of docs) {
      const { data: f } = await sb.storage.from('documente').download(d.fisier_path)
      if (f) zip.file(d.fisier_nume, new Uint8Array(await f.arrayBuffer()))
    }
    const buf = await zip.generateAsync({ type: 'uint8array' })
    return new NextResponse(buf as unknown as BodyInit, { headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('Borderouri eMAG.zip')}`,
    } })
  }
  const id = req.nextUrl.searchParams.get('download')
  if (!id) return NextResponse.json({ error: 'Borderoul lipsește' }, { status: 400 })
  const { data: d } = await sb.from('documente').select('fisier_path,fisier_nume').eq('id', id).eq('modul', 'emag').eq('tip_document', 'borderou').single()
  if (!d) return NextResponse.json({ error: 'Borderoul nu a fost găsit' }, { status: 404 })
  const { data: file } = await sb.storage.from('documente').download(d.fisier_path)
  if (!file) return NextResponse.json({ error: 'Fișierul lipsește din stocare' }, { status: 404 })
  return new NextResponse(file, { headers: {
    'Content-Type': XLSX_MIME,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(d.fisier_nume)}`,
  } })
}

// DELETE ?id=<id> -> un borderou · ?toate=<lunaId> -> toate desfasuratoarele lunii (din baza + fisierele din stocare)
export async function DELETE(req: NextRequest) {
  const sb = getServiceSupabase()
  const lunaToate = req.nextUrl.searchParams.get('toate')
  if (lunaToate) {
    const { data: docs } = await sb.from('documente').select('id,fisier_path').eq('luna_id', lunaToate).eq('modul', 'emag').eq('tip_document', 'borderou')
    if (!docs?.length) return NextResponse.json({ ok: true, sterse: 0 })
    const { error } = await sb.from('documente').delete().in('id', docs.map(d => d.id))
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    await sb.storage.from('documente').remove(docs.map(d => d.fisier_path).filter(Boolean))
    return NextResponse.json({ ok: true, sterse: docs.length })
  }
  const id = req.nextUrl.searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'Borderoul lipsește' }, { status: 400 })
  const { data: d } = await sb.from('documente').select('id,fisier_path').eq('id', id).eq('modul', 'emag').eq('tip_document', 'borderou').single()
  if (!d) return NextResponse.json({ error: 'Borderoul nu a fost găsit' }, { status: 404 })
  const { error } = await sb.from('documente').delete().eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  await sb.storage.from('documente').remove([d.fisier_path])
  return NextResponse.json({ ok: true })
}
