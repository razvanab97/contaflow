// Recunoaste un aviz de plata eMAG din textul PDF-ului si alege singur categoria (task-ul) in care intra:
// piata (RO / BG / HU). Fara AI: avizele eMAG au acelasi format in toate cele 3 limbi (antet bilingv cu
// „Payment notice”). eMAG plateste acum de 3-4 ori pe luna, deci NU mai impartim pe jumatati de luna: un
// singur task pe piata (`emag.aviz_ro` / `_bg` / `_hu`), iar avizele se stivuiesc ca „plata 1, 2, 3…” dupa data.
// Heyblu nu mai e o categorie separata — notificarile „Incasari Revolving” intra tot la eMAG RO (o plata ca oricare).

export type PiataAviz = 'ro' | 'bg' | 'hu'

export interface AvizClasificat {
  numar: string            // ex. 2027-4100179446
  data: string             // AAAA-LL-ZZ
  piata: PiataAviz
  taskKey: string          // ex. emag.aviz_ro
}

export const ETICHETA_PIATA: Record<PiataAviz, string> = { ro: 'eMAG RO', bg: 'eMAG BG', hu: 'eMAG HU' }

// Codul pietei dintr-o cheie de aviz, veche (`emag.aviz_ro_inceput`, `emag.aviz_heyblu_jumatate`) sau noua
// (`emag.aviz_ro`). Heyblu => ro, pentru ca nu mai e separat.
export function codPiataAviz(taskKey: string | null | undefined): PiataAviz | null {
  const k = String(taskKey || '').toLowerCase()
  if (/_bg(_|$)/.test(k)) return 'bg'
  if (/_hu(_|$)/.test(k)) return 'hu'
  if (/_ro(_|$)/.test(k) || /_heyblu(_|$)/.test(k)) return 'ro'
  return null
}

// Cheia noua (un rand pe piata): colapseaza vechile _inceput/_jumatate si heyblu in cheia pietei. Atinge DOAR
// cheile de aviz — `emag.facturi_*` si orice altceva raman neschimbate.
export function cheieAvizNoua(taskKey: string | null | undefined): string {
  const k = String(taskKey || '')
  if (!/^emag\.aviz_/i.test(k)) return k
  const cod = codPiataAviz(k)
  return cod ? `emag.aviz_${cod}` : k
}

export function esteAvizPlata(text: string) {
  return /payment notice/i.test(text) && /payment notification/i.test(text)
}

export function clasificaAviz(text: string): AvizClasificat | null {
  if (!esteAvizPlata(text)) return null
  const numar = text.match(/\b(\d{4}-41\d{8})\b/)?.[1]
  const d = text.match(/from\s+(\d{2})\.(\d{2})\.(\d{4})/i)
  if (!numar || !d) return null
  const data = `${d[3]}-${d[2]}-${d[1]}`

  // Moneda de pe randul Total decide piata (BG = EUR/BGN, HU = HUF, RO = RON). Avizele BG descarcate din
  // marketplace.emag.ro sunt in romana („Total * 185,98 EUR”), deci textul in bulgara nu mai e o conditie.
  const monedaTotal = text.match(/Total\s*\*?\s*-?[\d.,\s]*\d\s*(RON|EUR|BGN|HUF)\b/)?.[1]
  let piata: PiataAviz
  if (monedaTotal === 'HUF' || (!monedaTotal && (/\bHUF\b/.test(text) || /Utalási részletező/i.test(text)))) piata = 'hu'
  else if (monedaTotal === 'EUR' || monedaTotal === 'BGN' || (!monedaTotal && /[А-Яа-я]{3,}/.test(text) && /\bEUR\b/.test(text))) piata = 'bg'
  else piata = 'ro'
  // Heyblu („Incasari Revolving”, fara facturi eMAG) nu mai e separat — e tot o plata eMAG RO.
  return { numar, data, piata, taskKey: `emag.aviz_${piata}` }
}

// Luna (AAAA-LL) in care trebuie sa cada avizele pentru luna de lucru: luna precedenta, sau aceeasi luna
// la firmele cu luna calendaristica
export function lunaAvizeAsteptata(lunaLucru: string, calendaristica: boolean) {
  const [y, m] = lunaLucru.slice(0, 7).split('-').map(Number)
  if (calendaristica) return `${y}-${String(m).padStart(2, '0')}`
  const p = new Date(Date.UTC(y, m - 2, 1))
  return p.toISOString().slice(0, 7)
}
