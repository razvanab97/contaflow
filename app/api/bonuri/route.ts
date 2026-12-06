import { NextRequest, NextResponse } from 'next/server'
import { numeDescriptiv } from '@/lib/denumire-document'
import Anthropic from '@anthropic-ai/sdk'
import { getServiceSupabase } from '@/lib/supabase/server'
import { pdfPageCount, extractPageRange } from '@/lib/pdfBatch'
import { CUI_ALTERNATIVE } from '@/lib/inbox-facturi'

const ALLOWED_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png'])

function safeFilePart(value: string, fallback: string) {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 70) || fallback
}

function norm(value: string | null | undefined) {
  return String(value || '').replace(/^RO/i, '').replace(/\D/g, '')
}

type FirmaCandidat = { id: string; nume: string; cuiToate: string[] }

// O singura cifra citita gresit de AI din poza bonului (foarte frecvent - "488872594" in loc de
// "48872594") nu trebuie sa lase bonul blocat pe firma gresita doar pentru ca CUI-ul citit nu se
// potriveste caracter cu caracter. Suficient pentru CUI-uri (siruri scurte de cifre).
function editDistanceMax1(a: string, b: string) {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  if (a.length === b.length) {
    let diff = 0
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++
    return diff <= 1
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  for (let skip = 0; skip < long.length; skip++) {
    if (long.slice(0, skip) + long.slice(skip + 1) === short) return true
  }
  return false
}

// Firma pe care se incarca bonul e doar un punct de plecare - daca CUI-ul clientului citit pe bon
// se potriveste cu O ALTA firma din sistem, bonul e atribuit automat acolo (la fel ca la Inbox
// Facturi), ca sa nu ramana din greseala pe firma gresita doar pentru ca a fost incarcat de acolo.
// Match exact intai; daca nu exista, incearca un match aproximativ (o cifra diferita) - dar DOAR
// daca e unic, ca sa nu ghiceasca gresit intre doua firme cand CUI-ul citit e ambiguu.
function gasesteFirmaDupaCui(candidati: FirmaCandidat[], cuiClient: string | null, firmaIncarcare: string) {
  if (!cuiClient) return { firmaId: firmaIncarcare, schimbata: false }
  const target = norm(cuiClient)
  if (target.length < 6) return { firmaId: firmaIncarcare, schimbata: false }
  const exact = candidati.find(f => f.cuiToate.includes(target))
  if (exact) return { firmaId: exact.id, firmaNume: exact.nume, schimbata: exact.id !== firmaIncarcare }
  const apropiate = candidati.filter(f => f.cuiToate.some(cui => cui.length >= 6 && editDistanceMax1(cui, target)))
  if (apropiate.length === 1) {
    const match = apropiate[0]
    return { firmaId: match.id, firmaNume: match.nume, schimbata: match.id !== firmaIncarcare }
  }
  return { firmaId: firmaIncarcare, schimbata: false }
}

type ExtractieBon = {
  comerciant: string | null
  cuiClient: string | null
  suma: number | null
  dataBon: string | null
  tip: 'combustibil' | 'altul'
}

async function analyzeBon(bytes: Uint8Array, mediaType: string, clienti: { nume: string; cui: string }[] = []): Promise<ExtractieBon | null> {
  try {
    const clientiStr = clienti.length ? clienti.map(c => `${c.nume} (CUI ${c.cui})`).join('; ') : '(fără listă)'
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    // Fara data de azi, modelul completa anul dupa propriile date de antrenament (22.10.2026 citit 2025-10-22).
    const azi = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Bucharest' }) // ora Romaniei (bon de la 00:30)
    const source = mediaType === 'application/pdf'
      ? { type: 'document' as const, source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: Buffer.from(bytes).toString('base64') } }
      : { type: 'image' as const, source: { type: 'base64' as const, media_type: mediaType as 'image/jpeg' | 'image/png', data: Buffer.from(bytes).toString('base64') } }
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 500,
      messages: [{ role: 'user', content: [
        source,
        { type: 'text', text: `Data de azi: ${azi}. Extrage datele acestui bon fiscal (de regula de la o benzinarie sau un magazin). Raspunde DOAR cu JSON: {"comerciant":"numele punctului de lucru/benzinariei emitente (locatia specifica, ex. \\"Petrom Gara Nicolina\\"), nu doar denumirea legala generica a societatii","cuiClient":"DOAR cifrele CUI/CIF-ul clientului","suma":123.45,"tvaValoare":12.34,"dataBon":"AAAA-LL-ZZ","tip":"combustibil sau altul"}.

Reguli:
- "suma" = TOTALUL de plata al bonului: linia mare "TOTAL:" de langa modul de plata (NUMERAR / CARTE CREDIT), egala cu cantitate × pret unitar. NU pune "TOTAL TAXE" si NU coloana "VALOARE" din tabelul de TVA de la finalul bonului - acelea sunt DOAR TVA-ul, o suma mult mai mica. EXEMPLU: daca pe bon scrie "TOTAL: 325,91", "TOTAL TAXE: 56,56" si tabelul "A-21,00%  56,56  325,91", atunci suma = 325,91 (NICIODATA 56,56). Totalul real e cel mai mare dintre numerele de plata.
- "tvaValoare" = valoarea TVA de pe bon ("TOTAL TAXE" sau coloana VALOARE din tabelul de TVA) - o returnezi separat exact ca sa NU o confunzi cu "suma". null daca nu apare.
- "cuiClient" = codul fiscal al CLIENTULUI (firma pe numele careia s-a emis bonul), DOAR cifre (eventual precedat de RO), niciodata numele firmei. Clientul e, aproape sigur, una dintre firmele noastre - alege care apare pe bon: ${clientiStr}. Cauta in zona "Client C.U.I./C.I.F." / "NUME CLIENT" sau un C.I.F. din CORPUL bonului. NU folosi C.I.F.-ul din ANTET, care e al benzinariei emitente (ex. OMV Petrom RO11201891) - acela nu e client. Daca vezi NUMELE clientului (ex. "ABXHOMES S.R.L.") dar cifrele CUI nu se citesc clar, intoarce CUI-ul firmei corespunzatoare din lista de mai sus. Daca nicio firma din lista nu apare pe bon, raspunde null.
- "comerciant": daca bonul are atat denumirea legala completa (ex. "S.C. OMV PETROM MARKETING S.R.L.") cat si un nume de punct de lucru/locatie (ex. "PETROM GARA NICOLINA"), foloseste punctul de lucru/locatia - e mai util pentru identificare, chiar daca denumirea legala e mai proeminenta vizual.
- "dataBon": data tiparita pe bon (de obicei jos, langa "NUMAR BON"), cu anul citit exact de pe bon (ex. 02.11.2026 -> 2026-11-02); nu presupune anul si nu folosi numere de bon/tranzactie drept data. Bonul nu poate fi din viitor fata de data de azi.
- "tip" e "combustibil" daca bonul contine produse petroliere (motorina, benzina, GPL, EURO diesel, Premium, Efix, Jet A1 sau similare) sau statia e o benzinarie; altfel "altul".
- Lasa null campurile pe care nu le gasesti cu certitudine. Nu inventa date.` },
      ] }],
    })
    const raw = response.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('')
    const match = raw.match(/\{[\s\S]*\}/)
    if (!match) return null
    const parsed = JSON.parse(match[0])
    const cuiClient = typeof parsed.cuiClient === 'string' ? parsed.cuiClient.trim() : null
    // Plasa de siguranta pentru "suma": TVA-ul (21% max in RO) e mereu mult sub total (total ≈ 5.8× TVA
    // la 21%). Daca modelul a luat din greseala valoarea TVA ca suma (ex. 56,56 in loc de 325,91),
    // numarul citit e <= ~2× TVA - atunci il lasam GOL (mai bine completat manual decat gresit la
    // potrivirea cu extrasul), nu stocam o suma falsa.
    const tva = typeof parsed.tvaValoare === 'number' && parsed.tvaValoare > 0 ? parsed.tvaValoare : null
    let suma = typeof parsed.suma === 'number' ? parsed.suma : null
    if (suma != null && tva != null && suma <= tva * 2) suma = null
    return {
      comerciant: typeof parsed.comerciant === 'string' ? parsed.comerciant : null,
      // cuiClient trebuie sa fie doar cifre (eventual precedate de RO) - modelul confunda uneori
      // campul CUI cu cel de "Nume Client" aflat imediat langa el si pune numele firmei aici.
      cuiClient: cuiClient && /^(RO)?\d{2,10}$/i.test(cuiClient) ? cuiClient : null,
      suma,
      // o data din viitor e o citire gresita - mai bine goala (se completeaza in lista) decat gresita
      dataBon: typeof parsed.dataBon === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.dataBon) && parsed.dataBon <= azi ? parsed.dataBon : null,
      tip: parsed.tip === 'combustibil' ? 'combustibil' : 'altul',
    }
  } catch {
    return null
  }
}

const SELECT_COLS = 'id,fisier_nume,fisier_tip,tip,comerciant,cui_client,suma,data_bon,status,tranzactie_id,created_at'

export async function GET(req: NextRequest) {
  const firmaId = req.nextUrl.searchParams.get('firmaId')
  if (!firmaId) return NextResponse.json({ error: 'firmaId lipsește' }, { status: 400 })

  const sb = getServiceSupabase()
  const { data, error } = await sb
    .from('bonuri')
    .select(SELECT_COLS)
    .eq('firma_id', firmaId)
    // Cronologic dupa data de pe bon (nu dupa cand a fost incarcat) - bonurile fara data citita
    // (data_bon null) cad la final cu order-ul implicit Postgres (NULLS LAST pe ascending).
    .order('data_bon', { ascending: true })
    .order('created_at', { ascending: true })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ bonuri: data || [] })
}

async function saveBon(sb: ReturnType<typeof getServiceSupabase>, firmaIncarcare: string, candidati: FirmaCandidat[], bytes: Uint8Array, mediaType: string, originalExtension: string, pageSuffix: string) {
  // Lista firmelor noastre (nume + CUI) ca sa stie modelul pe cine sa recunoasca drept CLIENT pe bon.
  const clienti = candidati.map(c => ({ nume: c.nume, cui: c.cuiToate[0] || '' })).filter(c => c.cui)
  const extracted = await analyzeBon(bytes, mediaType, clienti)
  const { firmaId, firmaNume, schimbata } = gasesteFirmaDupaCui(candidati, extracted?.cuiClient || null, firmaIncarcare)

  const details = [extracted?.comerciant, extracted?.suma != null ? `${extracted.suma}RON` : null].filter(Boolean).join('_')
  const fileName = `${safeFilePart(details, 'bon')}${pageSuffix}_${Date.now()}.${originalExtension}`
  const path = `${firmaId}/bonuri/${fileName}`

  const { error: storageError } = await sb.storage.from('documente').upload(path, bytes, { contentType: mediaType })
  if (storageError) throw new Error(storageError.message)

  // Numele afisat/descarcat e descriptiv; path-ul din storage ramane unic (cu timestamp).
  const numeAfisat = numeDescriptiv({ firma: firmaNume, tip: 'bon', furnizor: extracted?.comerciant, data: extracted?.dataBon, suma: extracted?.suma, valuta: 'RON', extensie: originalExtension })
  const { data, error } = await sb.from('bonuri').insert({
    firma_id: firmaId,
    fisier_path: path,
    fisier_nume: numeAfisat,
    fisier_tip: mediaType,
    tip: extracted?.tip || 'combustibil',
    comerciant: extracted?.comerciant || null,
    cui_client: extracted?.cuiClient || null,
    suma: extracted?.suma ?? null,
    data_bon: extracted?.dataBon || null,
  }).select(SELECT_COLS).single()

  if (error) {
    await sb.storage.from('documente').remove([path])
    throw new Error(error.message)
  }
  return { ...data, firmaSchimbata: schimbata, firmaNume: schimbata ? firmaNume : null }
}

export async function POST(req: NextRequest) {
  try {
  const fd = await req.formData()
  const file = fd.get('file') as File | null
  const firmaId = String(fd.get('firmaId') || '')
  if (!file || !firmaId) return NextResponse.json({ error: 'Date lipsă' }, { status: 400 })
  if (!ALLOWED_TYPES.has(file.type)) return NextResponse.json({ error: 'Sunt acceptate doar fișiere PDF, JPG și PNG' }, { status: 400 })

  const bytes = new Uint8Array(await file.arrayBuffer())
  const extension = file.type === 'application/pdf' ? 'pdf' : file.type === 'image/png' ? 'png' : 'jpg'
  const sb = getServiceSupabase()

  const { data: firmeRows, error: firmeError } = await sb.from('firme').select('id,slug,nume,cui').eq('activa', true)
  if (firmeError) return NextResponse.json({ error: `Nu am putut citi lista firmelor: ${firmeError.message}` }, { status: 500 })
  const candidati: FirmaCandidat[] = (firmeRows || [])
    .filter(f => f.slug !== 'proiect-ab-textile')
    .map(f => ({
      id: f.id,
      nume: f.nume,
      cuiToate: [f.cui, ...(CUI_ALTERNATIVE[f.slug] || [])].filter((v): v is string => !!v).map(norm).filter(Boolean),
    }))

    if (file.type === 'application/pdf') {
      const pageCount = await pdfPageCount(Buffer.from(bytes))
      if (pageCount > 1) {
        const bonuri = []
        for (let i = 1; i <= pageCount; i++) {
          const pagina = await extractPageRange(Buffer.from(bytes), i, i)
          bonuri.push(await saveBon(sb, firmaId, candidati, new Uint8Array(pagina), file.type, extension, `_p${i}`))
        }
        return NextResponse.json({ bonuri })
      }
    }
    const bon = await saveBon(sb, firmaId, candidati, bytes, file.type, extension, '')
    return NextResponse.json({ bon })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Eroare upload' }, { status: 500 })
  }
}

export async function PATCH(req: NextRequest) {
  const { id, fisier_nume, comerciant, cui_client, suma, data_bon, tip } = await req.json()
  if (!id) return NextResponse.json({ error: 'id lipsește' }, { status: 400 })

  const patch: Record<string, unknown> = {}
  if (typeof fisier_nume === 'string' && fisier_nume.trim()) patch.fisier_nume = fisier_nume.trim()
  if (typeof comerciant === 'string') patch.comerciant = comerciant.trim() || null
  if (typeof cui_client === 'string') patch.cui_client = cui_client.trim() || null
  if (suma === null || typeof suma === 'number') patch.suma = suma
  if (data_bon === null || (typeof data_bon === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data_bon))) patch.data_bon = data_bon
  if (tip === 'combustibil' || tip === 'altul') patch.tip = tip
  if (!Object.keys(patch).length) return NextResponse.json({ error: 'Niciun câmp de actualizat' }, { status: 400 })

  const sb = getServiceSupabase()
  const { error } = await sb.from('bonuri').update(patch).eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

export async function DELETE(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id lipsește' }, { status: 400 })

  const sb = getServiceSupabase()
  const { data: doc } = await sb.from('bonuri').select('fisier_path').eq('id', id).single()
  if (doc?.fisier_path) await sb.storage.from('documente').remove([doc.fisier_path])

  const { error } = await sb.from('bonuri').delete().eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
