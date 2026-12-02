import { NextRequest, NextResponse } from 'next/server'
import { oblioToken, tokenRefuzat } from '@/lib/oblio'
import { TokenExpirat } from '@/lib/oblio-rh'
import { autorizat } from '@/lib/factura-cazare'

export const dynamic = 'force-dynamic'

// Factura PROFORMĂ pentru o rezervare din ApartPro (cerut direct: „să avem și factura proforma, înainte de factură, acolo
// unde vrem să facem, prin Oblio — să putem selecta firma”). Apelat DOAR server-to-server de ApartPro, cu secretul comun.
// Spre deosebire de factura de cazare (fixă: AB Textile, seria RH, SPV), aici firma EMITENTĂ se alege: oricare firmă din
// contul Oblio (AB Homes Invest / ABXHomes / AB Textile), cu seria ei de proforme și cota de TVA aleasă. Proforma nu e
// document fiscal: nu ajunge în SPV și nu blochează factura de după.
// GET  = firmele din contul Oblio, cu seriile de proformă și cotele de TVA ale fiecăreia (pentru alegerea din ApartPro)
// POST = emite proforma

const API = 'https://www.oblio.eu/api'
const CIF_AB_TEXTILE = '52575850'   // neplătitoare de TVA - ca la factura RH (SFDD, 0%)
const curat = (c: unknown) => String(c ?? '').toUpperCase().replace(/^RO/, '').replace(/\s/g, '')

type Rasp<T> = { status?: number; statusMessage?: string; data?: T }
// apel Oblio cu tokenul contului care are acces la CIF; dacă Oblio îl refuză ca expirat, încă o dată cu un token nou
async function oblio<T>(cif: string, cale: string, init?: RequestInit): Promise<{ res: Response; out: Rasp<T> }> {
  const unul = async (fortat: boolean) => {
    const token = await oblioToken(cif, fortat)
    const res = await fetch(`${API}${cale}`, { ...init, headers: { ...(init?.headers || {}), Authorization: `Bearer ${token}` }, cache: 'no-store' })
    const out = await res.json().catch(() => ({})) as Rasp<T>
    if (tokenRefuzat(res.status, out.statusMessage)) throw new TokenExpirat(out.statusMessage || 'token expirat')
    return { res, out }
  }
  try { return await unul(false) } catch (e) { if (!(e instanceof TokenExpirat)) throw e; return await unul(true) }
}

type FirmaProforma = { cif: string; nume: string; serii: string[]; seriiFactura: string[]; tva: { nume: string; procent: number; implicit: boolean }[] }

async function firme(): Promise<FirmaProforma[]> {
  const { res, out } = await oblio<{ cif?: string; company?: string }[]>(CIF_AB_TEXTILE, '/nomenclature/companies')
  if (!res.ok || !Array.isArray(out.data)) throw new Error(`Oblio (firmele contului): ${out.statusMessage || `eroare ${res.status}`}`)
  const lista = out.data.filter(c => curat(c.cif))
  return Promise.all(lista.map(async c => {
    const cif = curat(c.cif)
    const [s, t] = await Promise.all([
      oblio<{ type?: string; name?: string }[]>(cif, `/nomenclature/series?cif=${cif}`).catch(() => null),
      oblio<{ name?: string; percent?: number | string; default?: boolean | number | string }[]>(cif, `/nomenclature/vat_rates?cif=${cif}`).catch(() => null),
    ])
    const toateSeriile = Array.isArray(s?.out.data) ? s!.out.data : []
    const serii = toateSeriile.filter(x => /proform/i.test(String(x.type || ''))).map(x => String(x.name || '').trim()).filter(Boolean)
    // seriile de FACTURI ale firmei - pentru „Transformă în factură” (factura pe baza proformei)
    const seriiFactura = toateSeriile.filter(x => /^factur/i.test(String(x.type || ''))).map(x => String(x.name || '').trim()).filter(Boolean)
    let tva = (Array.isArray(t?.out.data) ? t!.out.data : []).map(x => ({ nume: String(x.name || '').trim(), procent: Number(x.percent) || 0, implicit: !!x.default && String(x.default) !== '0' })).filter(x => x.nume)
    // AB Textile e neplătitoare de TVA: SFDD 0% pe primul loc (exact ca factura de cazare RH)
    if (cif === CIF_AB_TEXTILE) tva = [{ nume: 'SFDD', procent: 0, implicit: true }, ...tva.filter(x => x.nume !== 'SFDD').map(x => ({ ...x, implicit: false }))]
    return { cif, nume: String(c.company || cif).trim(), serii, seriiFactura, tva }
  }))
}

// Ultima factură a FIRMEI (toate seriile ei de facturi), direct din Oblio (cerut direct: „să nu poți factura pe o firmă
// înainte de ziua ultimei facturi”): se citesc toate facturile (pagini de 100, fără să ne bazăm pe ordinea întoarsă),
// inclusiv cele emise direct din Oblio și cele anulate (își păstrează numărul și data); ciornele nu contează.
async function ultimaFacturaFirma(cif: string): Promise<{ data: string; numar: string } | null> {
  let ultima: { data: string; numar: string; nr: number } | null = null
  for (let offset = 0, pagini = 0; pagini < 100; offset += 100, pagini++) {
    const q = new URLSearchParams({ cif, limitPerPage: '100', offset: String(offset), orderBy: 'issueDate', orderDir: 'DESC' })
    const { res, out } = await oblio<{ issueDate?: string; number?: string | number; seriesName?: string; draft?: unknown }[]>(cif, `/docs/invoice/list?${q}`)
    if (!res.ok || out.status !== 200 || !Array.isArray(out.data)) throw new Error(`Oblio (facturile firmei): ${out.statusMessage || `eroare ${res.status}`}`)
    for (const f of out.data) {
      if (f.draft && String(f.draft) !== '0' && String(f.draft).toLowerCase() !== 'false') continue
      const d = String(f.issueDate || '').slice(0, 10), nr = Number(String(f.number ?? '').replace(/\D/g, '')) || 0
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && (!ultima || d > ultima.data || (d === ultima.data && nr > ultima.nr))) ultima = { data: d, nr, numar: `${f.seriesName || ''} ${f.number ?? ''}`.trim() }
    }
    if (out.data.length < 100) break
  }
  return ultima && { data: ultima.data, numar: ultima.numar }
}

export async function GET(req: NextRequest) {
  if (!autorizat(req)) return NextResponse.json({ error: 'Neautorizat' }, { status: 401 })
  // ?ultima=<CIF> = ultima factură a firmei (pentru data minimă la „Transformă în factură”)
  const cifUltima = curat(req.nextUrl?.searchParams?.get('ultima'))
  if (cifUltima) {
    try { return NextResponse.json({ ultima: await ultimaFacturaFirma(cifUltima) }) } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : 'Nu am putut citi ultima factură' }, { status: 502 })
    }
  }
  try { return NextResponse.json({ firme: await firme() }) } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Nu am putut citi firmele din Oblio' }, { status: 502 })
  }
}

type Cerere = {
  actiune?: 'factura'
  proforma?: { serie?: string; numar?: string }; serieFactura?: string
  rezervareId?: string; index?: number
  cif?: string; serie?: string; tva?: string
  numeClient?: string; telefon?: string | null; email?: string | null
  apartament?: string; checkin?: string; checkout?: string; nopti?: number; persoane?: number
  canal?: string; codRezervare?: string | null
  suma?: number; dataEmitere?: string
  client?: { tara?: string; judet?: string; localitate?: string; adresa?: string; pj?: boolean; cui?: string; firma?: string; regCom?: string; platitorTva?: boolean }
}
const zi = (d?: string) => { const [y, m, z] = String(d || '').split('-'); return z ? `${z}.${m}.${y}` : '' }

export async function POST(req: NextRequest) {
  if (!autorizat(req)) return NextResponse.json({ error: 'Neautorizat' }, { status: 401 })
  const r = await req.json().catch(() => ({})) as Cerere
  if (r.actiune === 'factura') return facturaDinProforma(r)
  const cif = curat(r.cif), serie = String(r.serie || '').trim(), suma = Math.round(Number(r.suma) * 100) / 100
  const azi = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Bucharest' })
  const dataEmitere = /^\d{4}-\d{2}-\d{2}$/.test(String(r.dataEmitere || '')) ? String(r.dataEmitere) : azi
  const pj = !!r.client?.pj, firmaClient = String(r.client?.firma || '').trim(), cuiClient = curat(r.client?.cui)
  const lipsa = [!r.rezervareId && 'ID rezervare', !cif && 'firma emitentă', !serie && 'seria de proformă', !(suma > 0) && 'suma',
    !String(r.numeClient || '').trim() && !(pj && firmaClient) && 'numele clientului'].filter(Boolean)
  if (lipsa.length) return NextResponse.json({ error: `Lipsește: ${lipsa.join(', ')}` }, { status: 400 })

  try {
    // firma, seria și cota TVA trebuie să existe în Oblio pentru firma aleasă (nu emitem pe ghicite)
    const f = (await firme()).find(x => x.cif === cif)
    if (!f) return NextResponse.json({ error: `Firma cu CIF ${cif} nu e în contul Oblio` }, { status: 400 })
    if (!f.serii.includes(serie)) return NextResponse.json({ error: `Seria „${serie}” nu e o serie de proforme a firmei ${f.nume}${f.serii.length ? ` (serii: ${f.serii.join(', ')})` : ' — creeaz-o întâi în Oblio (Setări → Serii documente → Proformă)'}` }, { status: 400 })
    // cota se alege după nume + procent: Oblio are mai multe cote cu același nume (ex. „Redusa” 11% / 9% / 5%)
    const tva = f.tva.find(x => `${x.nume}|${x.procent}` === r.tva) || f.tva.find(x => x.nume === r.tva) || f.tva.find(x => x.implicit) || f.tva[0]
    if (!tva) return NextResponse.json({ error: `Nu am găsit cotele de TVA ale firmei ${f.nume} în Oblio` }, { status: 502 })

    const tara = String(r.client?.tara || '').trim() || 'Romania', eRo = /^rom[aâ]nia$/i.test(tara)
    const perioada = r.checkin && r.checkout ? `${zi(r.checkin)} – ${zi(r.checkout)}` : ''
    const nopti = Number(r.nopti) || 0, pers = Number(r.persoane) || 0
    const descriere = [String(r.numeClient || '').trim(), r.apartament, perioada, nopti ? `${nopti} ${nopti === 1 ? 'noapte' : 'nopți'}` : '', pers ? `${pers} pers.` : '', r.codRezervare ? `rezervare ${r.codRezervare}` : ''].filter(Boolean).join(' · ')
    const body = {
      cif, seriesName: serie, issueDate: dataEmitere, language: 'RO', currency: 'RON',
      // același buton apăsat de două ori nu face două proforme; o proformă nouă (cerută intenționat) are alt index
      idempotencyKey: `apartpro-prof-${r.rezervareId}-${cif}-${Math.max(0, Math.floor(Number(r.index) || 0))}`,
      client: {
        ...(pj && firmaClient ? { name: firmaClient, ...(cuiClient ? { cif: `${r.client?.platitorTva ? 'RO' : ''}${cuiClient}` } : {}), ...(r.client?.regCom ? { rc: String(r.client.regCom).trim() } : {}), vatPayer: r.client?.platitorTva ? 1 : 0 } : { name: String(r.numeClient).trim() }),
        country: eRo ? 'Romania' : tara, state: String(r.client?.judet || '').trim() || '-', city: String(r.client?.localitate || '').trim() || '-', address: String(r.client?.adresa || '').trim() || '-',
        ...(r.telefon ? { phone: r.telefon } : {}), ...(r.email ? { email: r.email } : {}), save: 0,
      },
      products: [{ name: 'Servicii de cazare', description: descriere, price: suma, quantity: 1, measuringUnit: 'buc', productType: 'Serviciu', vatName: tva.nume, vatPercentage: tva.procent, vatIncluded: 1, save: 0 }],
    }
    const { res, out } = await oblio<{ seriesName?: string; number?: string; link?: string }>(cif, '/docs/proforma', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (!res.ok || out.status !== 200 || !out.data?.number) return NextResponse.json({ error: `Oblio: ${out.statusMessage || `eroare ${res.status}`}` }, { status: 502 })
    return NextResponse.json({ serie: out.data.seriesName || serie, numar: out.data.number, link: out.data.link || null, firma: f.nume, cif, tva: tva.nume })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Emiterea proformei a eșuat' }, { status: 500 })
  }
}

// „Transformă în factură” (cerut direct): factura fiscală emisă de Oblio PE BAZA proformei (referenceDocument type
// Proforma - Oblio preia clientul și produsele din proformă), în seria de facturi aleasă a aceleiași firme. Aceeași
// proformă nu poate deveni de două ori factură (idempotencyKey pe proformă), oricâte clicuri.
async function facturaDinProforma(r: Cerere) {
  const cif = curat(r.cif), serieF = String(r.serieFactura || '').trim()
  const pSerie = String(r.proforma?.serie || '').trim(), pNumar = String(r.proforma?.numar || '').trim()
  const azi = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Bucharest' })
  const dataEmitere = /^\d{4}-\d{2}-\d{2}$/.test(String(r.dataEmitere || '')) ? String(r.dataEmitere) : azi
  const lipsa = [!cif && 'firma', !serieF && 'seria facturii', !pSerie && 'seria proformei', !pNumar && 'numărul proformei'].filter(Boolean)
  if (lipsa.length) return NextResponse.json({ error: `Lipsește: ${lipsa.join(', ')}` }, { status: 400 })
  if (dataEmitere > azi) return NextResponse.json({ error: 'Factura nu se poate emite cu o dată din viitor' }, { status: 400 })
  try {
    const f = (await firme()).find(x => x.cif === cif)
    if (!f) return NextResponse.json({ error: `Firma cu CIF ${cif} nu e în contul Oblio` }, { status: 400 })
    if (!f.seriiFactura.includes(serieF)) return NextResponse.json({ error: `Seria „${serieF}” nu e o serie de facturi a firmei ${f.nume}${f.seriiFactura.length ? ` (serii: ${f.seriiFactura.join(', ')})` : ''}` }, { status: 400 })
    // nicio factură a firmei cu o dată mai veche decât ultima ei factură (cerut direct; numerotarea e cronologică)
    const ultima = await ultimaFacturaFirma(cif)
    if (ultima && dataEmitere < ultima.data) return NextResponse.json({ error: `Data facturii ${zi(dataEmitere)} e înaintea ultimei facturi a firmei ${f.nume} (${ultima.numar} din ${zi(ultima.data)}). Alege ${zi(ultima.data)} sau o dată ulterioară.`, ultima }, { status: 400 })
    const body = {
      cif, seriesName: serieF, issueDate: dataEmitere, language: 'RO',
      idempotencyKey: `apartpro-prof-fact-${cif}-${pSerie}-${pNumar}`,
      referenceDocument: { type: 'Proforma', seriesName: pSerie, number: pNumar },
    }
    const { res, out } = await oblio<{ seriesName?: string; number?: string; link?: string }>(cif, '/docs/invoice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (!res.ok || out.status !== 200 || !out.data?.number) return NextResponse.json({ error: `Oblio: ${out.statusMessage || `eroare ${res.status}`}` }, { status: 502 })
    return NextResponse.json({ serie: out.data.seriesName || serieF, numar: out.data.number, link: out.data.link || null, firma: f.nume, cif, data: dataEmitere })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Emiterea facturii a eșuat' }, { status: 500 })
  }
}
