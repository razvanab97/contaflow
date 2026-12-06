import type Anthropic from '@anthropic-ai/sdk'
import { NextRequest } from 'next/server'
import { getServiceSupabase } from '@/lib/supabase/server'
import { getFirmaModules, getFirmaConfig, esteLunaCalendaristica } from '@/lib/firma-config'
import { currentWorkMonthKey, accountingPeriodLabel, workMonthLabel } from '@/lib/accounting-period'
import { getDeFacut } from '@/lib/de-facut'
import { getStareFirma } from '@/lib/sistem-lucru'
import { getRestanteCount } from '@/lib/db'
import { contextPlatforma } from '@/lib/proiect-context-platforma'
import { adaugaMemorie, listaMemorie, categorieValida, CATEGORII_MEMORIE } from '@/lib/proiect-memorie'
import { MOTIVE_IGNORARE } from '@/lib/tranzactii-reguli'
import { GET as cautaGET } from '@/app/api/documente/cautare/route'
import { DELETE as stergeDocumentHttp } from '@/app/api/chitante/document/route'

// Asistentul AI al ContaFlow (pop-up global): uneltele pe care Claude le poate folosi peste toata
// platforma. Uneltele de CITIRE ruleaza direct; cele care MODIFICA ceva nu ruleaza niciodata fara
// confirmarea utilizatorului (vezi CU_CONFIRMARE si /api/asistent).

type Sb = ReturnType<typeof getServiceSupabase>
type Firma = { id: string; slug: string; nume: string; culoare: string }

export const CU_CONFIRMARE = new Set(['bifeaza_sarcina', 'marcheaza_factura', 'memorie_proiect',
  'muta_factura', 'schimba_luna_factura', 'marcheaza_tranzactie', 'pune_memento', 'rezolva_memento',
  'sterge_tranzactie', 'editeaza_tranzactie', 'adauga_tranzactie', 'sterge_factura', 'editeaza_factura',
  'editeaza_memento', 'sterge_memento', 'editeaza_memorie', 'sterge_memorie'])

const MOTIVE_KEYS = MOTIVE_IGNORARE.map(m => m.key)
const MOTIVE_SET = new Set<string>(MOTIVE_KEYS)

const firmaProp = { type: 'string', description: 'Slug-ul firmei (ex. "ab-textile", "ab-homes-invest", "abxhomes", "proiect-ab-textile"). Vezi lista de firme din instrucțiuni.' }
const lunaProp = { type: 'string', description: 'Luna de lucru, format AAAA-LL (ex. "2026-10" = lucrat în octombrie pentru perioada contabilă septembrie). Implicit: luna de lucru curentă.' }

export const TOOLS: Anthropic.Tool[] = [
  { name: 'de_facut', description: 'Lista „De făcut” pentru TOATE firmele pe luna de lucru: termene impozite, tranzacții nedocumentate, facturi în așteptare, restanțe, mementouri scadente (reminder-e), următorul modul nebifat. Bun ca prim pas la „ce am de făcut?”.',
    input_schema: { type: 'object', properties: { luna: lunaProp }, additionalProperties: false } },
  { name: 'stare_firma', description: 'Situația detaliată a unei firme pe o lună: modulele cu sarcinile bifate/nebifate, extrase, tranzacții fără document, mailuri contabil deschise, impozite.',
    input_schema: { type: 'object', properties: { firma: firmaProp, luna: lunaProp }, required: ['firma'], additionalProperties: false } },
  { name: 'cauta', description: 'Căutare globală în documente, facturi, bonuri, modele și tranzacții bancare — după furnizor, număr de factură, sumă (ex. "300" sau "1125,63"), dată sau text. Fără firmă caută în toate firmele.',
    input_schema: { type: 'object', properties: { text: { type: 'string', description: 'Ce cauți (minim 2 caractere).' }, firma: firmaProp }, required: ['text'], additionalProperties: false } },
  { name: 'tranzactii', description: 'Tranzacțiile din extrasele de cont ale unei firme pe o lună (perioada contabilă a lunii de lucru). Poate filtra doar pe cele fără document, după tip sau după text.',
    input_schema: { type: 'object', properties: { firma: firmaProp, luna: lunaProp, doar_fara_document: { type: 'boolean' }, tip: { type: 'string', enum: ['credit', 'debit'] }, text: { type: 'string' } }, required: ['firma'], additionalProperties: false } },
  { name: 'facturi_neplatite', description: 'Facturile de furnizor neplătite ale unei firme (din Facturi restante și Inbox Facturi), cu sumă, dată și ID-ul documentului.',
    input_schema: { type: 'object', properties: { firma: firmaProp }, required: ['firma'], additionalProperties: false } },
  { name: 'proiect', description: 'Tot contextul PROIECT AB Textile (fonduri europene PROSOCIAL): execuția bugetului (cât s-a plătit, cât rămâne pe fiecare linie, plăți care urmează), obligații recurente pe luni, rutina lunii, achiziții cu documente, rapoarte lunare, contabilitatea AB TEXTILE SRL.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'bifeaza_sarcina', description: 'MODIFICĂ: bifează sau debifează o sarcină (task) dintr-un modul al unei firme pe o lună. Cere confirmarea utilizatorului. Folosește cheile exacte din stare_firma.',
    input_schema: { type: 'object', properties: { firma: firmaProp, luna: lunaProp, task_key: { type: 'string' }, completat: { type: 'boolean' } }, required: ['firma', 'task_key', 'completat'], additionalProperties: false } },
  { name: 'marcheaza_factura', description: 'MODIFICĂ: marchează o factură (document) ca plătită sau neplătită și/sau înregistrează SUMA REAL plătită din ea (suma_platita), când diferă de total — ex. factură de întreținere/utilități cu total mare (sold cumulat + penalizări) din care se achită doar partea lunii curente. Când dai suma_platita, potrivirea cu Extrasul de cont se va face pe ACEASTĂ sumă (nu pe total), ca plata să se asocieze corect. De regulă: pentru o plată parțială care urmează să apară în extras lasă platit=false + suma_platita (rămâne în Facturi restante până sosește plata de exact atât, apoi se marchează singură plătită); folosește platit=true doar dacă e deja achitată. Cere confirmarea. ID din facturi_neplatite sau cauta.',
    input_schema: { type: 'object', properties: { document_id: { type: 'string' }, platit: { type: 'boolean' }, data_platii: { type: 'string', description: 'AAAA-LL-ZZ, opțional — ziua REALĂ a plății. E folosită și la potrivirea cu Extrasul de cont: factura se leagă singură de tranzacția din jurul acestei zile când imporți extrasul, chiar dacă plata e la distanță de data facturii (ex. factură din 1, plătită pe 20). Pune-o mereu când utilizatorul îți spune că factura a fost plătită într-o anumită zi.' }, suma_platita: { type: 'number', description: 'Opțional: suma real plătită din factură, când diferă de total (ex. 200.07). Pune 0 ca s-o ștergi (revine la potrivire pe total).' } }, required: ['document_id', 'platit'], additionalProperties: false } },
  { name: 'memorie_proiect', description: 'MODIFICĂ: adaugă un fapt în Memoria PROIECT AB Textile (ce s-a întâmplat efectiv). Cere confirmarea utilizatorului.',
    input_schema: { type: 'object', properties: { text: { type: 'string' }, categorie: { type: 'string', enum: [...CATEGORII_MEMORIE] }, data: { type: 'string', description: 'AAAA-LL-ZZ, implicit azi' } }, required: ['text'], additionalProperties: false } },
  { name: 'muta_factura', description: 'MODIFICĂ: mută o factură (document) la ALTĂ firmă. Folosește-o când o factură a intrat la firma greșită (ex. utilități emise pe numele unei persoane, repartizate greșit). Reatribuie firma, o pune în luna contabilă potrivită după data facturii și desface plata greșită de pe firma veche (factura rămâne neplătită până se potrivește cu plata corectă a firmei noi). Cere confirmarea. Document_id din cauta/facturi_neplatite.',
    input_schema: { type: 'object', properties: { document_id: { type: 'string' }, firma_destinatie: { ...firmaProp, description: 'Slug-ul firmei la care se mută factura.' } }, required: ['document_id', 'firma_destinatie'], additionalProperties: false } },
  { name: 'schimba_luna_factura', description: 'MODIFICĂ: mută o factură în altă LUNĂ contabilă a ACELEIAȘI firme (nu schimbă firma). Util când factura a intrat în luna greșită. Cere confirmarea.',
    input_schema: { type: 'object', properties: { document_id: { type: 'string' }, luna: { ...lunaProp, description: 'Luna de lucru țintă, AAAA-LL.' } }, required: ['document_id', 'luna'], additionalProperties: false } },
  { name: 'marcheaza_tranzactie', description: 'MODIFICĂ: marchează o tranzacție din extras ca „ignorată” (nu are nevoie de document justificativ — ex. comision, transfer propriu, impozit) sau o readuce „de documentat”. La ignorare poți da și motivul. Cere confirmarea. Tranzactie_id din tranzactii.',
    input_schema: { type: 'object', properties: { tranzactie_id: { type: 'string' }, stare: { type: 'string', enum: ['ignorata', 'de_documentat'] }, motiv: { type: 'string', enum: MOTIVE_KEYS, description: 'Doar la stare=ignorata: motivul ignorării.' } }, required: ['tranzactie_id', 'stare'], additionalProperties: false } },
  { name: 'pune_memento', description: 'MODIFICĂ: salvează un memento (reminder) — ceva de făcut, opțional la o dată (ex. „plătește factura EON pe 02.12”). Apare în lista „De făcut” de pe Dashboard (și la întrebări gen „ce am de făcut/plătit”) până îl rezolvi. Firma opțională. Cere confirmarea.',
    input_schema: { type: 'object', properties: { text: { type: 'string', description: 'Ce să-ți amintesc (pe scurt).' }, data: { type: 'string', description: 'AAAA-LL-ZZ, opțional — când e scadent.' }, firma: { ...firmaProp, description: 'Firma la care se leagă mementoul (opțional).' } }, required: ['text'], additionalProperties: false } },
  { name: 'vezi_memento', description: 'Mementourile (reminder-urile) salvate — implicit doar cele nerezolvate, cu text, data scadentă, firmă și ID. Folosește ID-ul la rezolva_memento.',
    input_schema: { type: 'object', properties: { doar_deschise: { type: 'boolean', description: 'Implicit true (doar nerezolvate). false = și cele rezolvate.' }, firma: firmaProp }, additionalProperties: false } },
  { name: 'rezolva_memento', description: 'MODIFICĂ: marchează un memento ca rezolvat (sau îl redeschide). Cere confirmarea. Memento_id din vezi_memento.',
    input_schema: { type: 'object', properties: { memento_id: { type: 'string' }, rezolvat: { type: 'boolean', description: 'Implicit true (rezolvat). false = redeschide.' } }, required: ['memento_id'], additionalProperties: false } },
  // --- ȘTERGERE / EDITARE / ADĂUGARE date reale (toate cer confirmarea utilizatorului) ---
  { name: 'sterge_tranzactie', description: 'MODIFICĂ: ȘTERGE definitiv o tranzacție din extras (ex. o încasare/plată dublată sau raportată eronat de bancă). Scade și din totalurile Raportului Lunar. Dacă tranzacția avea o factură atașată, factura rămâne (se desface plata și revine în Facturi restante). Ireversibil — cere confirmarea. Tranzactie_id din tranzactii. Folosește-l doar când linia chiar e greșită; dacă e o operațiune reală care doar nu are nevoie de document justificativ (comision, transfer propriu, impozit), folosește marcheaza_tranzactie (ignorată), nu ștergerea.',
    input_schema: { type: 'object', properties: { tranzactie_id: { type: 'string' } }, required: ['tranzactie_id'], additionalProperties: false } },
  { name: 'editeaza_tranzactie', description: 'MODIFICĂ: schimbă câmpurile unei tranzacții din extras (sumă, tip credit/debit, dată, descriere, categorie) — ex. corectezi o sumă citită greșit la import. Doar câmpurile date se schimbă. Cere confirmarea. Tranzactie_id din tranzactii.',
    input_schema: { type: 'object', properties: { tranzactie_id: { type: 'string' }, suma: { type: 'number' }, tip: { type: 'string', enum: ['credit', 'debit'] }, data: { type: 'string', description: 'AAAA-LL-ZZ' }, descriere: { type: 'string' }, categorie: { type: 'string' } }, required: ['tranzactie_id'], additionalProperties: false } },
  { name: 'adauga_tranzactie', description: 'MODIFICĂ: adaugă MANUAL o tranzacție într-un extras al unei firme (ex. o operațiune lipsă din extrasul importat). Folosește-l rar — de regulă tranzacțiile vin din extrasul băncii. Cere confirmarea. Dacă firma are mai multe extrase (IBAN-uri) pe luna aceea, dă și iban-ul.',
    input_schema: { type: 'object', properties: { firma: firmaProp, luna: lunaProp, tip: { type: 'string', enum: ['credit', 'debit'] }, suma: { type: 'number' }, data: { type: 'string', description: 'AAAA-LL-ZZ' }, descriere: { type: 'string' }, valuta: { type: 'string', description: 'Implicit RON' }, iban: { type: 'string', description: 'Opțional: IBAN-ul extrasului, când firma are mai multe pe luna aceea.' } }, required: ['firma', 'tip', 'suma', 'data', 'descriere'], additionalProperties: false } },
  { name: 'sterge_factura', description: 'MODIFICĂ: ȘTERGE definitiv o factură/document (și fișierul). Dacă era legată de o plată din extras, tranzacția revine „fără document". Ireversibil — cere confirmarea. Document_id din cauta/facturi_neplatite. (Facturile eMAG din avize/calcul au ștergerea lor în pagina eMAG.)',
    input_schema: { type: 'object', properties: { document_id: { type: 'string' } }, required: ['document_id'], additionalProperties: false } },
  { name: 'editeaza_factura', description: 'MODIFICĂ: schimbă câmpurile unei facturi/document (furnizor, număr, sumă, valută, dată) — ex. corectezi o sumă sau un număr citit greșit. Doar câmpurile date se schimbă. Cere confirmarea. Document_id din cauta/facturi_neplatite.',
    input_schema: { type: 'object', properties: { document_id: { type: 'string' }, furnizor: { type: 'string' }, numar_document: { type: 'string' }, suma: { type: 'number' }, valuta: { type: 'string' }, data_document: { type: 'string', description: 'AAAA-LL-ZZ' } }, required: ['document_id'], additionalProperties: false } },
  { name: 'editeaza_memento', description: 'MODIFICĂ: schimbă un memento (text, dată scadentă, firmă). Doar câmpurile date se schimbă (data „" o șterge). Cere confirmarea. Memento_id din vezi_memento.',
    input_schema: { type: 'object', properties: { memento_id: { type: 'string' }, text: { type: 'string' }, data: { type: 'string', description: 'AAAA-LL-ZZ, sau "" ca s-o ștergi' }, firma: firmaProp }, required: ['memento_id'], additionalProperties: false } },
  { name: 'sterge_memento', description: 'MODIFICĂ: ȘTERGE definitiv un memento. Cere confirmarea. Memento_id din vezi_memento. (Dacă vrei doar să-l marchezi rezolvat, folosește rezolva_memento.)',
    input_schema: { type: 'object', properties: { memento_id: { type: 'string' } }, required: ['memento_id'], additionalProperties: false } },
  { name: 'vezi_memorie', description: 'Faptele din Memoria PROIECT AB Textile (ce s-a întâmplat efectiv), cu ID, dată, categorie și text — folosește ID-ul la editeaza_memorie/sterge_memorie. Opțional filtrezi pe interval de date.',
    input_schema: { type: 'object', properties: { de: { type: 'string', description: 'AAAA-LL-ZZ, de la' }, pana: { type: 'string', description: 'AAAA-LL-ZZ, până la' } }, additionalProperties: false } },
  { name: 'editeaza_memorie', description: 'MODIFICĂ: schimbă un fapt din Memoria proiectului (text, categorie, dată). Doar câmpurile date se schimbă. Cere confirmarea. Memorie_id din vezi_memorie.',
    input_schema: { type: 'object', properties: { memorie_id: { type: 'string' }, text: { type: 'string' }, categorie: { type: 'string', enum: [...CATEGORII_MEMORIE] }, data: { type: 'string', description: 'AAAA-LL-ZZ' } }, required: ['memorie_id'], additionalProperties: false } },
  { name: 'sterge_memorie', description: 'MODIFICĂ: ȘTERGE definitiv un fapt din Memoria proiectului. Cere confirmarea. Memorie_id din vezi_memorie.',
    input_schema: { type: 'object', properties: { memorie_id: { type: 'string' } }, required: ['memorie_id'], additionalProperties: false } },
]

export async function firme(sb: Sb): Promise<Firma[]> {
  const { data } = await sb.from('firme').select('id,slug,nume,culoare').order('nume')
  return ((data || []) as Firma[]).filter(f => getFirmaConfig(f.slug))
}

const lei = (n: unknown) => Number(n || 0).toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const str = (v: unknown) => typeof v === 'string' ? v.trim() : ''
const lunaValida = (v: unknown) => /^\d{4}-(0[1-9]|1[0-2])$/.test(str(v)) ? str(v) : currentWorkMonthKey()

async function lunaId(sb: Sb, firmaId: string, luna: string) {
  const { data } = await sb.from('luni_contabile').select('id,luna').eq('firma_id', firmaId)
  return ((data || []) as { id: string; luna: string }[]).find(l => String(l.luna).startsWith(luna))?.id || null
}

const ziRo = (d: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(str(d))
  ? new Date(str(d) + 'T00:00:00').toLocaleDateString('ro-RO', { day: 'numeric', month: 'long', year: 'numeric' }) : ''

// Luna contabila (luna_id) a unei firme in care intra o factura dupa data ei: luna de lucru = luna
// URMATOARE datei facturii (o factura din septembrie tine de contabilitatea lucrata in octombrie),
// cu cadere pe cea mai recenta luna deschisa daca aceea nu exista. Fara data: cea mai recenta luna.
export async function lunaIdPtData(sb: Sb, firmaId: string, dataDocument: string | null): Promise<string | null> {
  const { data } = await sb.from('luni_contabile').select('id,luna').eq('firma_id', firmaId)
  const luni = ((data || []) as { id: string; luna: string }[]).sort((a, b) => String(b.luna).localeCompare(String(a.luna)))
  if (!luni.length) return null
  const m = /^\d{4}-\d{2}-\d{2}$/.test(String(dataDocument || '')) ? String(dataDocument).slice(0, 7) : null
  if (!m) return luni[0].id
  const [y, mo] = m.split('-').map(Number)
  const d = new Date(Date.UTC(y, mo, 1)) // mo e 1-based -> indexul mo = luna urmatoare
  const workMonth = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  return luni.find(l => String(l.luna).startsWith(workMonth))?.id
    || luni.find(l => String(l.luna).slice(0, 7) <= workMonth)?.id
    || luni[0].id
}

// Descrierea pe scurt a unei actiuni care asteapta confirmarea (afisata in pop-up).
export async function descriereActiune(name: string, input: Record<string, unknown>, lista: Firma[]): Promise<string> {
  const f = lista.find(x => x.slug === input.firma)
  if (name === 'bifeaza_sarcina') {
    const task = f ? getFirmaModules(f.slug).flatMap(m => m.tasks.map(t => ({ ...t, modul: m.label }))).find(t => t.key === input.task_key) : null
    return `${input.completat ? 'Bifează' : 'Debifează'} „${task ? `${task.modul} · ${task.label}` : input.task_key}” la ${f?.nume || input.firma}, ${workMonthLabel(lunaValida(input.luna))}`
  }
  if (name === 'marcheaza_factura') {
    const { data } = await getServiceSupabase().from('documente').select('furnizor,numar_document,suma,valuta').eq('id', str(input.document_id)).maybeSingle()
    const moneda = data?.valuta || 'RON'
    const et = data ? `${String(data.furnizor || '').split('|')[0]} ${data.numar_document ? 'nr. ' + data.numar_document : ''} · ${lei(data.suma)} ${moneda}` : String(input.document_id)
    const sp = typeof input.suma_platita === 'number' && input.suma_platita > 0 ? input.suma_platita : null
    if (sp != null) return `Înregistrează plata de ${lei(sp)} ${moneda} pentru factura ${et}${input.platit ? ' și o marchează plătită' : ' (rămâne în restanțe până apare plata de exact atât în extras)'}${input.data_platii ? ` · ${input.data_platii}` : ''}`
    return `Marchează ${input.platit ? 'PLĂTITĂ' : 'neplătită'} factura ${et}${input.data_platii ? ` (plătită pe ${input.data_platii})` : ''}`
  }
  if (name === 'memorie_proiect') return `Adaugă în Memoria proiectului (${input.categorie || 'Altele'}${input.data ? ', ' + input.data : ''}): „${str(input.text)}”`
  if (name === 'muta_factura') {
    const dest = lista.find(x => x.slug === str(input.firma_destinatie))
    const { data } = await getServiceSupabase().from('documente').select('furnizor,numar_document,suma,valuta,firma_id').eq('id', str(input.document_id)).maybeSingle()
    const veche = data ? lista.find(x => x.id === data.firma_id)?.nume : null
    const et = data ? `${String(data.furnizor || '').split('|')[0]} ${data.numar_document ? 'nr. ' + data.numar_document : ''} · ${lei(data.suma)} ${data.valuta || 'RON'}` : str(input.document_id)
    return `Mută factura ${et} de la ${veche || '—'} la ${dest?.nume || input.firma_destinatie}`
  }
  if (name === 'schimba_luna_factura') {
    const { data } = await getServiceSupabase().from('documente').select('furnizor,numar_document').eq('id', str(input.document_id)).maybeSingle()
    const et = data ? `${String(data.furnizor || '').split('|')[0]}${data.numar_document ? ' nr. ' + data.numar_document : ''}` : str(input.document_id)
    return `Mută factura ${et} în ${workMonthLabel(lunaValida(input.luna))}`
  }
  if (name === 'marcheaza_tranzactie') {
    const { data } = await getServiceSupabase().from('tranzactii').select('data_tranzactie,suma,valuta,descriere_curatata,descriere').eq('id', str(input.tranzactie_id)).maybeSingle()
    const et = data ? `${data.data_tranzactie} · ${lei(data.suma)} ${data.valuta || 'RON'} · ${String(data.descriere_curatata || data.descriere || '').slice(0, 60)}` : str(input.tranzactie_id)
    const motiv = MOTIVE_IGNORARE.find(m => m.key === str(input.motiv))
    return input.stare === 'ignorata'
      ? `Marchează IGNORATĂ (fără document) tranzacția ${et}${motiv ? ` — ${motiv.label}` : ''}`
      : `Readu „de documentat” tranzacția ${et}`
  }
  if (name === 'pune_memento') {
    const fm = lista.find(x => x.slug === str(input.firma))
    return `Pune memento${ziRo(input.data) ? `, scadent ${ziRo(input.data)}` : ''}${fm ? ` (${fm.nume})` : ''}: „${str(input.text)}”`
  }
  if (name === 'rezolva_memento') {
    const { data } = await getServiceSupabase().from('memento').select('text').eq('id', str(input.memento_id)).maybeSingle()
    return `Marchează memento „${data ? String(data.text).slice(0, 80) : str(input.memento_id)}” ${input.rezolvat === false ? 'nerezolvat (redeschis)' : 'rezolvat'}`
  }
  if (name === 'sterge_tranzactie') {
    const { data } = await getServiceSupabase().from('tranzactii').select('data_tranzactie,suma,valuta,descriere_curatata,descriere').eq('id', str(input.tranzactie_id)).maybeSingle()
    const et = data ? `${data.data_tranzactie} · ${lei(data.suma)} ${data.valuta || 'RON'} · ${String(data.descriere_curatata || data.descriere || '').slice(0, 60)}` : str(input.tranzactie_id)
    return `ȘTERGE definitiv tranzacția ${et} (ireversibil; o factură atașată revine în restanțe)`
  }
  if (name === 'editeaza_tranzactie') {
    const sch: string[] = []
    if (typeof input.suma === 'number') sch.push(`sumă → ${lei(input.suma)}`)
    if (input.tip) sch.push(`tip → ${str(input.tip)}`)
    if (input.data) sch.push(`dată → ${str(input.data)}`)
    if (input.descriere) sch.push(`descriere → „${str(input.descriere).slice(0, 40)}”`)
    if (input.categorie) sch.push(`categorie → ${str(input.categorie)}`)
    const { data } = await getServiceSupabase().from('tranzactii').select('data_tranzactie,suma,valuta').eq('id', str(input.tranzactie_id)).maybeSingle()
    const et = data ? `${data.data_tranzactie} · ${lei(data.suma)} ${data.valuta || 'RON'}` : str(input.tranzactie_id)
    return `Modifică tranzacția ${et}: ${sch.join(', ') || '(nimic)'}`
  }
  if (name === 'adauga_tranzactie') {
    const fm = lista.find(x => x.slug === str(input.firma))
    return `Adaugă în extras o tranzacție ${str(input.tip)} de ${lei(input.suma)} ${str(input.valuta).toUpperCase() || 'RON'} pe ${str(input.data)} la ${fm?.nume || input.firma}: „${str(input.descriere).slice(0, 50)}”`
  }
  if (name === 'sterge_factura') {
    const { data } = await getServiceSupabase().from('documente').select('furnizor,numar_document,suma,valuta').eq('id', str(input.document_id)).maybeSingle()
    const et = data ? `${String(data.furnizor || '').split('|')[0]} ${data.numar_document ? 'nr. ' + data.numar_document : ''} · ${lei(data.suma)} ${data.valuta || 'RON'}` : str(input.document_id)
    return `ȘTERGE definitiv factura ${et} (ireversibil; o plată legată revine „fără document”)`
  }
  if (name === 'editeaza_factura') {
    const sch: string[] = []
    if (input.furnizor) sch.push(`furnizor → „${str(input.furnizor)}”`)
    if (input.numar_document) sch.push(`număr → ${str(input.numar_document)}`)
    if (typeof input.suma === 'number') sch.push(`sumă → ${lei(input.suma)}`)
    if (input.valuta) sch.push(`valută → ${str(input.valuta).toUpperCase()}`)
    if (input.data_document) sch.push(`dată → ${str(input.data_document)}`)
    const { data } = await getServiceSupabase().from('documente').select('furnizor,numar_document').eq('id', str(input.document_id)).maybeSingle()
    const et = data ? `${String(data.furnizor || '').split('|')[0]}${data.numar_document ? ' nr. ' + data.numar_document : ''}` : str(input.document_id)
    return `Modifică factura ${et}: ${sch.join(', ') || '(nimic)'}`
  }
  if (name === 'editeaza_memento') {
    const { data } = await getServiceSupabase().from('memento').select('text').eq('id', str(input.memento_id)).maybeSingle()
    const sch: string[] = []
    if (input.text) sch.push(`text → „${str(input.text).slice(0, 40)}”`)
    if (input.data !== undefined) sch.push(ziRo(input.data) ? `scadent → ${ziRo(input.data)}` : 'fără dată scadentă')
    if (input.firma !== undefined) { const fm = lista.find(x => x.slug === str(input.firma)); sch.push(`firmă → ${fm?.nume || '—'}`) }
    return `Modifică mementoul „${data ? String(data.text).slice(0, 50) : str(input.memento_id)}”: ${sch.join(', ') || '(nimic)'}`
  }
  if (name === 'sterge_memento') {
    const { data } = await getServiceSupabase().from('memento').select('text').eq('id', str(input.memento_id)).maybeSingle()
    return `ȘTERGE definitiv mementoul „${data ? String(data.text).slice(0, 60) : str(input.memento_id)}”`
  }
  if (name === 'editeaza_memorie') {
    const { data } = await getServiceSupabase().from('proiect_memorie').select('text').eq('id', str(input.memorie_id)).maybeSingle()
    const sch: string[] = []
    if (input.text) sch.push(`text → „${str(input.text).slice(0, 40)}”`)
    if (input.categorie) sch.push(`categorie → ${str(input.categorie)}`)
    if (input.data) sch.push(`dată → ${str(input.data)}`)
    return `Modifică faptul din Memoria proiectului „${data ? String(data.text).slice(0, 50) : str(input.memorie_id)}”: ${sch.join(', ') || '(nimic)'}`
  }
  if (name === 'sterge_memorie') {
    const { data } = await getServiceSupabase().from('proiect_memorie').select('text').eq('id', str(input.memorie_id)).maybeSingle()
    return `ȘTERGE definitiv din Memoria proiectului faptul „${data ? String(data.text).slice(0, 60) : str(input.memorie_id)}”`
  }
  return name
}

export async function executa(name: string, input: Record<string, unknown>, lista: Firma[]): Promise<string> {
  const sb = getServiceSupabase()
  const firma = (cerut = true) => {
    const f = lista.find(x => x.slug === str(input.firma))
    if (!f && cerut) throw new Error(`Firmă necunoscută: "${input.firma}". Firme valide: ${lista.map(x => x.slug).join(', ')}`)
    return f
  }

  switch (name) {
    case 'de_facut': {
      const luna = lunaValida(input.luna)
      const restante: Record<string, number> = {}
      await Promise.all(lista.map(async f => { restante[f.id] = await getRestanteCount(f.id) }))
      const items = await getDeFacut(lista, luna, restante)
      return JSON.stringify({ luna, eticheta: workMonthLabel(luna), items: items.map(i => ({ firma: i.firmaNume, titlu: i.titlu, detaliu: i.detaliu, urgenta: i.urgenta, zile: i.zile, link: i.href })) })
    }
    case 'stare_firma': {
      const f = firma()!, luna = lunaValida(input.luna)
      const id = await lunaId(sb, f.id, luna)
      const stare = await getStareFirma(sb, f, luna)
      const { data: stari } = id ? await sb.from('task_stari').select('task_key,completat').eq('luna_id', id) : { data: [] }
      const bifate = new Set(((stari || []) as { task_key: string; completat: boolean }[]).filter(s => s.completat).map(s => s.task_key))
      const module = getFirmaModules(f.slug, luna).map(m => ({ modul: m.label, link: `/${f.slug}/${luna}/${m.slug}`, sarcini: m.tasks.map(t => ({ task_key: t.key, sarcina: t.label, bifat: bifate.has(t.key) })) }))
      return JSON.stringify({ firma: f.nume, luna, perioada: esteLunaCalendaristica(f.slug) ? workMonthLabel(luna) : accountingPeriodLabel(luna), luna_deschisa: !!id, rezumat: { ...stare, lunaId: undefined }, module })
    }
    case 'cauta': {
      const text = str(input.text)
      if (text.length < 2) throw new Error('Textul de căutare trebuie să aibă minim 2 caractere.')
      const f = firma(false)
      const url = new URL('http://intern/api/documente/cautare'); url.searchParams.set('q', text); if (f) url.searchParams.set('firmaId', f.id)
      const rezultate = await (await cautaGET(new NextRequest(url))).json() as Record<string, unknown>[]
      const numeFirma = (id: unknown) => lista.find(x => x.id === id)?.nume
      return JSON.stringify({ total: rezultate.length, rezultate: rezultate.slice(0, 25).map(r => ({ id: r.id, firma: numeFirma(r.firmaId), nume: r.fisierNume, furnizor: r.furnizor, numar: r.numarDocument, suma: r.suma, valuta: r.valuta, data: r.dataDocument, unde: r.sectiune, luna: String(r.luna || '').slice(0, 7), descarca: r.downloadUrl || null })) })
    }
    case 'tranzactii': {
      const f = firma()!, luna = lunaValida(input.luna)
      const id = await lunaId(sb, f.id, luna)
      if (!id) return JSON.stringify({ firma: f.nume, luna, mesaj: 'Luna nu e deschisă în ContaFlow pentru această firmă.' })
      const { data: extrase } = await sb.from('extrase').select('id,valuta,iban').eq('luna_id', id)
      const ids = (extrase || []).map(e => e.id)
      if (!ids.length) return JSON.stringify({ firma: f.nume, luna, mesaj: 'Extrasul de cont nu e încărcat pentru această lună.' })
      let q = sb.from('tranzactii').select('id,data_tranzactie,tip,suma,valuta,descriere_curatata,descriere,categorie,document_id,note').in('extras_id', ids).order('data_tranzactie')
      if (input.tip === 'credit' || input.tip === 'debit') q = q.eq('tip', input.tip)
      const { data } = await q.limit(1000)
      let rows = (data || []) as Record<string, unknown>[]
      if (input.doar_fara_document) rows = rows.filter(t => !t.document_id && t.note !== 'na')
      const text = str(input.text).toLowerCase()
      if (text) rows = rows.filter(t => `${t.descriere_curatata} ${t.descriere}`.toLowerCase().includes(text))
      return JSON.stringify({ firma: f.nume, luna, perioada: accountingPeriodLabel(luna), link: `/${f.slug}/${luna}/extras`, total: rows.length, tranzactii: rows.slice(0, 80).map(t => ({ id: t.id, data: t.data_tranzactie, tip: t.tip, suma: t.suma, valuta: t.valuta, descriere: String(t.descriere_curatata || t.descriere || '').slice(0, 120), categorie: t.categorie, stare: t.document_id ? 'documentată' : t.note === 'na' ? 'ignorată' : 'fără document' })) })
    }
    case 'facturi_neplatite': {
      const f = firma()!
      const baza = 'id,furnizor,numar_document,suma,valuta,data_document,fisier_nume,modul'
      const q = (sel: string) => sb.from('documente').select(sel).eq('firma_id', f.id).eq('platit', false).in('modul', ['facturi-restante', 'inbox-facturi']).gt('suma', 0).order('data_document', { ascending: false }).limit(60)
      let r = await (q(baza + ',suma_platita') as unknown as Promise<{ data: Record<string, unknown>[] | null; error: unknown }>) // suma_platita poate lipsi daca migrarea n-a rulat
      if (r.error) r = await (q(baza) as unknown as Promise<{ data: Record<string, unknown>[] | null; error: unknown }>)
      const data = (r.data || []) as Record<string, unknown>[]
      return JSON.stringify({ firma: f.nume, link: `/${f.slug}/${currentWorkMonthKey()}/facturi-restante`, facturi: data.map(d => ({ id: d.id, furnizor: String(d.furnizor || '').split('|')[0], numar: d.numar_document, suma: d.suma, suma_platita: d.suma_platita ?? null, valuta: d.valuta || 'RON', data: d.data_document, fisier: d.fisier_nume, descarca: `/api/chitante/document?id=${String(d.id)}` })) })
    }
    case 'proiect': {
      const p = lista.find(x => x.slug === 'proiect-ab-textile')
      if (!p) return 'PROIECT AB Textile nu există în platformă.'
      return (await contextPlatforma(sb, p.id)).slice(0, 60000)
    }
    case 'bifeaza_sarcina': {
      const f = firma()!, luna = lunaValida(input.luna)
      const task = getFirmaModules(f.slug, luna).flatMap(m => m.tasks).find(t => t.key === str(input.task_key))
      if (!task) throw new Error(`Sarcina "${input.task_key}" nu există la ${f.nume}.`)
      const id = await lunaId(sb, f.id, luna)
      if (!id) throw new Error(`Luna ${luna} nu e deschisă pentru ${f.nume}.`)
      const { error } = await sb.from('task_stari').upsert({ luna_id: id, task_key: task.key, completat: !!input.completat, updated_at: new Date().toISOString() }, { onConflict: 'luna_id,task_key' })
      if (error) throw new Error(error.message)
      return `Gata: „${task.label}” ${input.completat ? 'bifată' : 'debifată'} la ${f.nume}, ${workMonthLabel(luna)}.`
    }
    case 'marcheaza_factura': {
      const id = str(input.document_id)
      if (!id) throw new Error('Lipsește document_id.')
      const platit = !!input.platit
      const data = /^\d{4}-\d{2}-\d{2}$/.test(str(input.data_platii)) ? str(input.data_platii) : new Date().toISOString().slice(0, 10)
      // suma_platita: număr din JSON (200.07) sau text ("200,07"). >0 = parțial reținut; 0 = șters (null, revine la total).
      // Lipsă = nu atingem coloana (compatibil și când migrarea suma_platita n-a rulat).
      const spRaw = input.suma_platita
      let sp: number | null | undefined = undefined
      if (spRaw !== undefined && spRaw !== null && spRaw !== '') {
        const s = typeof spRaw === 'number' ? spRaw : Number(String(spRaw).includes(',') ? String(spRaw).replace(/\./g, '').replace(',', '.') : String(spRaw))
        sp = Number.isFinite(s) && s > 0 ? Math.round(s * 100) / 100 : null
      }
      const patch: Record<string, unknown> = { platit, data_platii: platit ? data : null }
      if (sp !== undefined) patch.suma_platita = sp
      const select = sp !== undefined ? 'id,suma,valuta,suma_platita' : 'id,suma,valuta'
      const { data: doc, error } = await (sb.from('documente').update(patch).eq('id', id).select(select).maybeSingle() as unknown as Promise<{ data: { suma: number | null; valuta: string | null } | null; error: { message: string } | null }>)
      if (error) throw new Error(/suma_platita|schema cache|column .* does not exist/i.test(error.message) && sp !== undefined ? 'Coloana „suma_platita" nu există încă — rulează migrarea supabase_factura_suma_platita.sql în Supabase, apoi reîncearcă.' : error.message)
      if (!doc) throw new Error('Documentul nu a fost găsit.')
      const total = lei(doc.suma), moneda = doc.valuta || 'RON'
      if (sp && sp > 0) {
        return platit
          ? `Gata: factura marcată plătită cu ${lei(sp)} ${moneda} din total ${total} ${moneda} (${data}). La import extras, plata se asociază pe ${lei(sp)} ${moneda}.`
          : `Gata: am reținut că din această factură se plătește ${lei(sp)} ${moneda} (din total ${total} ${moneda}). Rămâne în Facturi restante până apare plata de exact ${lei(sp)} ${moneda} în extras — atunci se asociază singură și se marchează plătită.`
      }
      return `Gata: factura a fost marcată ${platit ? `plătită (${data})` : 'neplătită'}${sp === null ? ' (suma parțială ștearsă — se potrivește din nou pe total)' : ''}.`
    }
    case 'memorie_proiect': {
      const p = lista.find(x => x.slug === 'proiect-ab-textile')
      if (!p) throw new Error('PROIECT AB Textile nu există în platformă.')
      const m = await adaugaMemorie(sb, p.id, { text: str(input.text), categorie: str(input.categorie), data: str(input.data) || undefined, sursa: 'chat' })
      if (!m) throw new Error('Nu am putut salva în memorie (tabelul proiect_memorie lipsește?).')
      return `Gata: reținut în Memoria proiectului (${m.data}, ${m.categorie}).`
    }
    case 'muta_factura': {
      const id = str(input.document_id)
      if (!id) throw new Error('Lipsește document_id.')
      const dest = lista.find(x => x.slug === str(input.firma_destinatie))
      if (!dest) throw new Error(`Firmă destinație necunoscută: "${input.firma_destinatie}". Firme valide: ${lista.map(x => x.slug).join(', ')}`)
      const { data: doc } = await sb.from('documente').select('id,firma_id,data_document,tranzactie_id,furnizor,numar_document,suma,valuta').eq('id', id).maybeSingle()
      if (!doc) throw new Error('Documentul nu a fost găsit.')
      if (doc.firma_id === dest.id) return `Factura e deja la ${dest.nume}.`
      const lunaDest = await lunaIdPtData(sb, dest.id, doc.data_document as string | null)
      if (!lunaDest) throw new Error(`${dest.nume} nu are nicio lună contabilă începută ca să primească factura. Pornește o lună la ${dest.nume} întâi.`)
      let plataDesfacuta = false
      if (doc.tranzactie_id) { await sb.from('tranzactii').update({ document_id: null }).eq('id', doc.tranzactie_id as string); plataDesfacuta = true }
      const { error } = await sb.from('documente').update({ firma_id: dest.id, luna_id: lunaDest, tranzactie_id: null, platit: false, data_platii: null }).eq('id', id)
      if (error) throw new Error(error.message)
      const et = `${String(doc.furnizor || '').split('|')[0]}${doc.numar_document ? ` nr. ${doc.numar_document}` : ''}`
      return `Gata: factura ${et} a fost mutată la ${dest.nume}, în luna ei contabilă.${plataDesfacuta ? ' Plata greșită de pe firma veche a fost desfăcută — se va potrivi cu plata corectă a lui ' + dest.nume + ' când redeschizi Extrasul.' : ''}`
    }
    case 'schimba_luna_factura': {
      const id = str(input.document_id)
      if (!id) throw new Error('Lipsește document_id.')
      const luna = lunaValida(input.luna)
      const { data: doc } = await sb.from('documente').select('id,firma_id,furnizor,numar_document').eq('id', id).maybeSingle()
      if (!doc) throw new Error('Documentul nu a fost găsit.')
      const lid = await lunaId(sb, doc.firma_id as string, luna)
      if (!lid) throw new Error(`Luna ${workMonthLabel(luna)} nu e deschisă pentru firma acestui document.`)
      const { error } = await sb.from('documente').update({ luna_id: lid }).eq('id', id)
      if (error) throw new Error(error.message)
      return `Gata: factura ${String(doc.furnizor || '').split('|')[0]}${doc.numar_document ? ` nr. ${doc.numar_document}` : ''} a fost mutată în ${workMonthLabel(luna)}.`
    }
    case 'marcheaza_tranzactie': {
      const id = str(input.tranzactie_id)
      if (!id) throw new Error('Lipsește tranzactie_id.')
      const stare = str(input.stare)
      if (stare !== 'ignorata' && stare !== 'de_documentat') throw new Error('stare trebuie să fie "ignorata" sau "de_documentat".')
      const motiv = stare === 'ignorata' && MOTIVE_SET.has(str(input.motiv)) ? str(input.motiv) : null
      const patch = stare === 'ignorata' ? { note: 'na', motiv_ignorare: motiv, ignorat_auto: false } : { note: null, motiv_ignorare: null, ignorat_auto: false }
      let { error } = await sb.from('tranzactii').update(patch).eq('id', id)
      if (error) { const r = await sb.from('tranzactii').update({ note: stare === 'ignorata' ? 'na' : null }).eq('id', id); error = r.error } // fallback fără coloana motiv_ignorare
      if (error) throw new Error(error.message)
      return stare === 'ignorata'
        ? `Gata: tranzacția a fost marcată ignorată (nu are nevoie de document${motiv ? `, motiv: ${MOTIVE_IGNORARE.find(m => m.key === motiv)?.label || motiv}` : ''}).`
        : 'Gata: tranzacția a fost readusă „de documentat”.'
    }
    case 'pune_memento': {
      const txt = str(input.text)
      if (!txt) throw new Error('Scrie ce să-ți amintesc (textul mementoului).')
      const f = firma(false)
      const data = /^\d{4}-\d{2}-\d{2}$/.test(str(input.data)) ? str(input.data) : null
      const { error } = await sb.from('memento').insert({ firma_id: f?.id || null, text: txt.slice(0, 500), data_scadenta: data, sursa: 'chat' })
      if (error) throw new Error(/relation .*memento.* does not exist|could not find the table|schema cache/i.test(error.message) ? 'Tabelul „memento" nu există încă — rulează migrarea supabase_memento.sql în Supabase.' : error.message)
      return `Gata: memento salvat${data ? `, scadent ${ziRo(data)}` : ''}${f ? ` (${f.nume})` : ''}. Apare în „De făcut" până îl rezolvi.`
    }
    case 'vezi_memento': {
      const f = firma(false)
      let q = sb.from('memento').select('id,firma_id,text,data_scadenta,rezolvat,created_at').order('data_scadenta', { ascending: true, nullsFirst: false }).order('created_at', { ascending: true }).limit(100)
      if (input.doar_deschise !== false) q = q.eq('rezolvat', false)
      if (f) q = q.eq('firma_id', f.id)
      const { data, error } = await q
      if (error) return JSON.stringify({ mesaj: 'Tabelul „memento" nu există încă (rulează supabase_memento.sql).', memento: [] })
      const numeFirma = (id: unknown) => lista.find(x => x.id === id)?.nume || null
      return JSON.stringify({ total: (data || []).length, memento: (data || []).map(m => ({ id: m.id, text: m.text, scadenta: m.data_scadenta, firma: numeFirma(m.firma_id), rezolvat: m.rezolvat })) })
    }
    case 'rezolva_memento': {
      const id = str(input.memento_id)
      if (!id) throw new Error('Lipsește memento_id.')
      const rez = input.rezolvat !== false
      const { data, error } = await sb.from('memento').update({ rezolvat: rez, rezolvat_at: rez ? new Date().toISOString() : null }).eq('id', id).select('id,text').maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Mementoul nu a fost găsit.')
      return `Gata: memento „${String(data.text).slice(0, 60)}" marcat ${rez ? 'rezolvat' : 'nerezolvat'}.`
    }
    case 'sterge_tranzactie': {
      const id = str(input.tranzactie_id)
      if (!id) throw new Error('Lipsește tranzactie_id.')
      const { data: tx } = await sb.from('tranzactii').select('id,data_tranzactie,suma,valuta').eq('id', id).maybeSingle()
      if (!tx) throw new Error('Tranzacția nu a fost găsită.')
      // Desfacem orice factură legată (revine în restanțe), apoi ștergem tranzacția.
      await sb.from('documente').update({ tranzactie_id: null, platit: false, data_platii: null }).eq('tranzactie_id', id)
      const { error } = await sb.from('tranzactii').delete().eq('id', id)
      if (error) throw new Error(error.message)
      return `Gata: tranzacția ${tx.data_tranzactie} · ${lei(tx.suma)} ${tx.valuta || 'RON'} a fost ștearsă din extras. Dacă avea o factură atașată, aceasta a revenit în Facturi restante.`
    }
    case 'editeaza_tranzactie': {
      const id = str(input.tranzactie_id)
      if (!id) throw new Error('Lipsește tranzactie_id.')
      const patch: Record<string, unknown> = {}
      if (typeof input.suma === 'number' && Number.isFinite(input.suma)) patch.suma = Math.round(input.suma * 100) / 100
      if (input.tip === 'credit' || input.tip === 'debit') patch.tip = input.tip
      if (/^\d{4}-\d{2}-\d{2}$/.test(str(input.data))) patch.data_tranzactie = str(input.data)
      if (str(input.descriere)) patch.descriere_curatata = str(input.descriere).slice(0, 200)
      if (str(input.categorie)) patch.categorie = str(input.categorie)
      if (!Object.keys(patch).length) throw new Error('Nu ai dat niciun câmp de schimbat (sumă, tip, dată, descriere sau categorie).')
      const { data: tx, error } = await sb.from('tranzactii').update(patch).eq('id', id).select('id').maybeSingle()
      if (error) throw new Error(error.message)
      if (!tx) throw new Error('Tranzacția nu a fost găsită.')
      const cmp = Object.keys(patch).map(k => k === 'data_tranzactie' ? 'data' : k === 'descriere_curatata' ? 'descriere' : k)
      return `Gata: tranzacția a fost actualizată (${cmp.join(', ')}).`
    }
    case 'adauga_tranzactie': {
      const f = firma()!, luna = lunaValida(input.luna)
      const tip = input.tip === 'credit' ? 'credit' : input.tip === 'debit' ? 'debit' : null
      if (!tip) throw new Error('tip trebuie să fie "credit" sau "debit".')
      const suma = typeof input.suma === 'number' ? input.suma : Number(input.suma)
      if (!Number.isFinite(suma) || suma <= 0) throw new Error('Dă o sumă pozitivă.')
      const data = str(input.data)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Error('Dă data în format AAAA-LL-ZZ.')
      const descriere = str(input.descriere)
      if (!descriere) throw new Error('Dă o descriere pentru tranzacție.')
      const id = await lunaId(sb, f.id, luna)
      if (!id) throw new Error(`Luna ${workMonthLabel(luna)} nu e deschisă pentru ${f.nume}.`)
      const { data: extrase } = await sb.from('extrase').select('id,iban,valuta').eq('luna_id', id)
      const ex = (extrase || []) as { id: string; iban: string | null; valuta: string | null }[]
      if (!ex.length) throw new Error(`${f.nume} nu are extras încărcat pe ${workMonthLabel(luna)} — adaugă întâi extrasul.`)
      const ibanCerut = str(input.iban).replace(/\s/g, '')
      const extras = ex.length === 1 ? ex[0] : (ibanCerut ? ex.find(e => String(e.iban || '').replace(/\s/g, '').includes(ibanCerut)) : undefined)
      if (!extras) throw new Error(`${f.nume} are mai multe extrase pe ${workMonthLabel(luna)}: ${ex.map(e => e.iban || '(fără IBAN)').join(', ')}. Spune pe care IBAN să adaug tranzacția.`)
      const valuta = (str(input.valuta).toUpperCase() || extras.valuta || 'RON')
      const { error } = await sb.from('tranzactii').insert({ extras_id: extras.id, firma_id: f.id, data_tranzactie: data, descriere: `[adăugat manual] ${descriere}`, descriere_curatata: descriere.slice(0, 120), tip, suma: Math.round(suma * 100) / 100, valuta, referinta: null, categorie: null })
      if (error) throw new Error(error.message)
      return `Gata: am adăugat în extras o tranzacție ${tip} de ${lei(suma)} ${valuta} pe ${data} („${descriere}") la ${f.nume}, ${workMonthLabel(luna)}.`
    }
    case 'sterge_factura': {
      const id = str(input.document_id)
      if (!id) throw new Error('Lipsește document_id.')
      const { data: doc } = await sb.from('documente').select('furnizor,numar_document,suma,valuta').eq('id', id).maybeSingle()
      const url = new URL('http://intern/api/chitante/document'); url.searchParams.set('id', id)
      const res = await stergeDocumentHttp(new NextRequest(url))
      const body = await res.json().catch(() => ({})) as { error?: string }
      if (!res.ok) throw new Error(body.error || 'Factura nu a putut fi ștearsă.')
      const et = doc ? `${String(doc.furnizor || '').split('|')[0]}${doc.numar_document ? ` nr. ${doc.numar_document}` : ''}` : id
      return `Gata: factura ${et} a fost ștearsă. Dacă era legată de o plată, tranzacția a revenit „fără document".`
    }
    case 'editeaza_factura': {
      const id = str(input.document_id)
      if (!id) throw new Error('Lipsește document_id.')
      const patch: Record<string, unknown> = {}
      if (str(input.numar_document)) patch.numar_document = str(input.numar_document)
      if (typeof input.suma === 'number' && Number.isFinite(input.suma)) patch.suma = Math.round(input.suma * 100) / 100
      if (str(input.valuta)) patch.valuta = str(input.valuta).toUpperCase()
      if (/^\d{4}-\d{2}-\d{2}$/.test(str(input.data_document))) patch.data_document = str(input.data_document)
      if (str(input.furnizor)) {
        const { data: cur } = await sb.from('documente').select('furnizor').eq('id', id).maybeSingle()
        const parts = String(cur?.furnizor || '').split('|').map(s => s.trim())
        parts[0] = str(input.furnizor)
        patch.furnizor = parts.filter(Boolean).join(' | ')
      }
      if (!Object.keys(patch).length) throw new Error('Nu ai dat niciun câmp de schimbat (furnizor, număr, sumă, valută sau dată).')
      const { data: doc, error } = await sb.from('documente').update(patch).eq('id', id).select('id').maybeSingle()
      if (error) throw new Error(error.message)
      if (!doc) throw new Error('Factura nu a fost găsită.')
      const cmp = Object.keys(patch).map(k => k === 'numar_document' ? 'număr' : k === 'data_document' ? 'dată' : k)
      return `Gata: factura a fost actualizată (${cmp.join(', ')}).`
    }
    case 'editeaza_memento': {
      const id = str(input.memento_id)
      if (!id) throw new Error('Lipsește memento_id.')
      const patch: Record<string, unknown> = {}
      if (str(input.text)) patch.text = str(input.text).slice(0, 500)
      if (input.data !== undefined) patch.data_scadenta = /^\d{4}-\d{2}-\d{2}$/.test(str(input.data)) ? str(input.data) : null
      if (input.firma !== undefined) { const fm = lista.find(x => x.slug === str(input.firma)); patch.firma_id = fm?.id || null }
      if (!Object.keys(patch).length) throw new Error('Nu ai dat niciun câmp de schimbat (text, dată sau firmă).')
      const { data, error } = await sb.from('memento').update(patch).eq('id', id).select('id').maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Mementoul nu a fost găsit.')
      return 'Gata: mementoul a fost actualizat.'
    }
    case 'sterge_memento': {
      const id = str(input.memento_id)
      if (!id) throw new Error('Lipsește memento_id.')
      const { data, error } = await sb.from('memento').delete().eq('id', id).select('id,text').maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Mementoul nu a fost găsit.')
      return `Gata: mementoul „${String(data.text).slice(0, 60)}" a fost șters.`
    }
    case 'vezi_memorie': {
      const p = lista.find(x => x.slug === 'proiect-ab-textile')
      if (!p) return JSON.stringify({ mesaj: 'PROIECT AB Textile nu există în platformă.', memorie: [] })
      const { memorie, lipsaMigrare } = await listaMemorie(sb, p.id, { de: str(input.de) || undefined, pana: str(input.pana) || undefined, limit: 200 })
      if (lipsaMigrare) return JSON.stringify({ mesaj: 'Tabelul proiect_memorie nu există încă.', memorie: [] })
      return JSON.stringify({ total: memorie.length, memorie: memorie.map(m => ({ id: m.id, data: m.data, categorie: m.categorie, text: m.text, sursa: m.sursa })) })
    }
    case 'editeaza_memorie': {
      const id = str(input.memorie_id)
      if (!id) throw new Error('Lipsește memorie_id.')
      const patch: Record<string, unknown> = {}
      if (str(input.text)) patch.text = str(input.text).slice(0, 2000)
      if (str(input.categorie)) patch.categorie = categorieValida(input.categorie)
      if (/^\d{4}-\d{2}-\d{2}$/.test(str(input.data))) patch.data = str(input.data)
      if (!Object.keys(patch).length) throw new Error('Nu ai dat niciun câmp de schimbat (text, categorie sau dată).')
      const { data, error } = await sb.from('proiect_memorie').update(patch).eq('id', id).select('id').maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Faptul din memorie nu a fost găsit.')
      return 'Gata: faptul din Memoria proiectului a fost actualizat.'
    }
    case 'sterge_memorie': {
      const id = str(input.memorie_id)
      if (!id) throw new Error('Lipsește memorie_id.')
      const { data, error } = await sb.from('proiect_memorie').delete().eq('id', id).select('id,text').maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Faptul din memorie nu a fost găsit.')
      return `Gata: faptul „${String(data.text).slice(0, 60)}" a fost șters din Memoria proiectului.`
    }
  }
  throw new Error(`Unealtă necunoscută: ${name}`)
}

// Partea fixa (cache-uita) si partea variabila (data, pagina deschisa) a instructiunilor.
export function instructiuni(lista: Firma[], pagina: { firma?: string; luna?: string; cale?: string }): { fix: string; variabil: string } {
  const azi = new Date().toLocaleDateString('ro-RO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Bucharest' })
  const variabil = `Azi: ${azi}. Luna de lucru curentă: ${currentWorkMonthKey()}. Pagina deschisă acum: ${pagina.cale || '—'}${pagina.firma ? ` (firma ${pagina.firma}${pagina.luna ? ', luna ' + pagina.luna : ''})` : ''}. Când utilizatorul spune „aici”, „firma asta”, „luna asta”, se referă la pagina deschisă.`
  const fix = `Ești asistentul ContaFlow — platforma de contabilitate și administrare a utilizatorului (un singur utilizator, administratorul firmelor de mai jos). Lucrezi în limba română, concis și practic.

FIRME (slug → nume): ${lista.map(f => `${f.slug} → ${f.nume}`).join('; ')}.
În ContaFlow, „luna de lucru” octombrie înseamnă perioada contabilă septembrie; excepție PROIECT AB Textile, unde luna e calendaristică.

CUM LUCREZI
- Scrie exclusiv în limba română — inclusiv propozițiile scurte de dinainte de a folosi o unealtă.
- Folosește uneltele ca să afli date reale; nu inventa sume, numere sau stări. Dacă ceva nu există în date, spune clar.
- Pentru „ce am de făcut” pornește de la de_facut; pentru o firmă anume, stare_firma; pentru facturi/plăți/documente, cauta; pentru PROIECT AB Textile, proiect.
- EȘTI UN ASISTENT CARE LUCREAZĂ, nu doar explică. Pe lângă citiri, POȚI executa acțiuni reale (cu confirmarea utilizatorului): bifezi/debifezi sarcini (bifeaza_sarcina), marchezi o factură plătită/neplătită (marcheaza_factura), MUȚI o factură la altă firmă (muta_factura) sau în altă lună (schimba_luna_factura), marchezi o tranzacție ignorată/de documentat (marcheaza_tranzactie), pui un memento cu dată (pune_memento), vezi/rezolvi mementouri (vezi_memento/rezolva_memento) și adaugi în memoria proiectului (memorie_proiect).
- POȚI și să ȘTERGI, să EDITEZI și să ADAUGI date reale, când utilizatorul îți cere (toate cu confirmare): ȘTERGI o tranzacție din extras (sterge_tranzactie — ex. o încasare dublată de bancă: o ștergi și se corectează și Raportul Lunar), îi EDITEZI câmpurile (editeaza_tranzactie — sumă/tip/dată/descriere/categorie citite greșit) sau ADAUGI una manual (adauga_tranzactie); ȘTERGI o factură (sterge_factura) sau îi EDITEZI câmpurile (editeaza_factura — furnizor/număr/sumă/valută/dată); EDITEZI sau ȘTERGI un memento (editeaza_memento/sterge_memento); vezi/editezi/ștergi fapte din Memoria proiectului (vezi_memorie/editeaza_memorie/sterge_memorie).
- NU spune „nu pot / nu am unealtă / trebuie să o faci manual” pentru ceva ce există ca unealtă mai sus — propune direct acțiunea potrivită (cu confirmare) și fă-o, inclusiv ștergeri și editări. Când utilizatorul descrie un task („mută factura X la firma Y”, „șterge încasarea asta dublată”, „corectează suma tranzacției”, „amintește-mi să plătesc pe 02.12”, „ignoră comisionul ăsta”, „factura asta e pe luna greșită”), rezolvă-l tu cu uneltele; întâi găsește obiectul cu o citire (cauta/facturi_neplatite/tranzactii/vezi_memento/vezi_memorie) ca să ai ID-ul corect, apoi propune modificarea.
- Ștergerile sunt IREVERSIBILE: folosește-le doar când utilizatorul cere clar să șteargă, iar în confirmare spune exact ce dispare. Pentru o tranzacție reală care doar nu are nevoie de document justificativ (comision, transfer propriu, impozit) preferă marcheaza_tranzactie (ignorată), nu ștergerea. „Totalul” din Raportul Lunar nu se editează direct — e calculat din tranzacții; dacă e greșit, corectează ori șterge tranzacția care îl strică.
- Toate uneltele care MODIFICĂ cer confirmarea utilizatorului în interfață — propune-le doar când utilizatorul a cerut sau a fost de acord; după confirmare raportează scurt rezultatul. Dacă o acțiune are nevoie de ceva ce nu știi sigur (ex. la ce firmă să mut, ce dată are mementoul), întreabă scurt înainte.
- Mementourile (pune_memento) apar în lista „De făcut” de pe Dashboard; folosește-le ca „reminder” atunci când utilizatorul cere să-i amintești de o plată/un termen.
- Facturi noi: utilizatorul le atașează (agrafa) în fereastra asistentului și intră în Inbox Facturi; tu primești rezultatul per factură în mesaj (firma, luna, furnizor, sumă, dată, plătită/neplătită, id). Dacă utilizatorul menționează firma, factura merge la ea; altfel firma se detectează automat după CUI-ul ei scris pe factură. Factura intră în LUNA ei contabilă (după data facturii), nu neapărat luna de lucru curentă. O factură plătită prin bancă (fără chitanță) se potrivește automat cu plata ei din extras: dacă plata e deja importată, factura apare PLĂTITĂ (cu data); dacă nu, rămâne neplătită și se va asocia singură când se importă extrasul în care apare plata (de regulă extrasul lunii următoare datei facturii). Raportează clar utilizatorului, pe fiecare factură, unde a intrat și dacă e plătită sau așteaptă plata; dacă o firmă n-a putut fi detectată, întreabă la ce firmă să intre.
- Mai multe facturi primite într-o zi: fiecare se asociază la firma ei și se va lega SINGURĂ de plata ei când imporți Extrasul de cont (de regulă al lunii următoare datei facturii). Pe fiecare factură ai două situații: (a) dacă utilizatorul îți spune că a fost PLĂTITĂ într-o anumită zi („plătită pe 3 decembrie”), marcheaz-o plătită cu marcheaza_factura (platit=true, data_platii=acea zi) — data plății e folosită și la potrivire, deci factura se leagă de tranzacția din jurul acelei zile chiar dacă plata e la distanță de data facturii; (b) dacă NU ți se spune că e plătită, n-o marca — rămâne în Facturi restante și se asociază singură (plătindu-se automat) când sosește extrasul lunii în care apare plata. Nu inventa o dată de plată: pune data_platii doar când utilizatorul ți-o spune.
- Plată PARȚIALĂ / factură cu sold cumulat: unele facturi (ex. întreținere/utilități de la o asociație) au un TOTAL mare (sold cumulat + penalizări), dar se achită doar partea lunii curente (ex. „Luna curentă 200,07" dintr-un total 7.810,14). NU marca factura plătită pe totalul mare. Înregistrează suma REALĂ cu marcheaza_factura, câmpul suma_platita (ex. 200.07): atunci potrivirea cu Extrasul se face pe suma exactă plătită, nu pe total (altfel o plată de 200,07 nu s-ar lega niciodată de o factură de 7.810,14). Dacă plata urmează să apară în extras, las-o neplătită (platit=false) + suma_platita — rămâne în Facturi restante și se asociază singură, marcându-se plătită, când sosește plata de exact atât; folosește platit=true doar dacă e deja achitată. Întreabă data plății dacă nu o știi.
- Imagini: utilizatorul poate lipi (Ctrl/⌘+V) capturi de ecran sau poze — o factură, un extras, un mail, o eroare din aplicație — iar tu le vezi și lucrezi pe baza lor. Citește tot ce se vede (furnizor, număr, dată, sumă, valută, IBAN), verifică în platformă cu uneltele de citire (cauta, facturi_neplatite, tranzactii) și spune clar ce e sigur și ce nu se vede bine. Imaginile NU se salvează în platformă: dacă e o factură de păstrat, spune-i să o atașeze (PDF/JPG) cu agrafa, ca să intre în Inbox Facturi.
- Pune linkuri către paginile relevante ca markdown, cu căi relative: [Extras de cont](/ab-textile/2026-10/extras). Linkurile către documente (/api/chitante/document?id=...) la fel, dar se deschid într-o previzualizare (pop-up) în fereastra asistentului, nu se descarcă: scrie-le cu eticheta „Vezi”, nu „Descarcă”.
- Răspunsuri scurte și structurate: rezultatul întâi, apoi detalii în liste scurte. Sume cu 2 zecimale și „lei”.`
  return { fix, variabil }
}
