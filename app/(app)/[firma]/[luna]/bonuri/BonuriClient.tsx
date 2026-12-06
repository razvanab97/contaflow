'use client'
import { deschideDocument } from '@/lib/vizualizare'
import { useEffect, useRef, useState } from 'react'
import TaskSection, { TaskItem } from '../modules/TaskSection'
import NextStepNav from '../NextStepNav'
import { numeContraparte } from '@/lib/achizitii-produse'

interface Bon {
  id: string; fisier_nume: string; fisier_tip: string | null
  tip: 'combustibil' | 'altul'
  comerciant: string | null; cui_client: string | null; suma: number | null; data_bon: string | null
  status: 'asteptare' | 'asociata'; tranzactie_id: string | null; created_at: string
}

const hiddenInputStyle: React.CSSProperties = { position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0,0,0,0)', whiteSpace: 'nowrap', border: 0 }

function isPreviewable(tip: string | null, nume: string) {
  if (tip === 'application/pdf' || nume.toLowerCase().endsWith('.pdf')) return 'pdf'
  if (tip?.startsWith('image/')) return 'image'
  return null
}
function fmtData(s: string | null) {
  if (!s) return ''
  const [y, m, d] = s.split('-')
  return y && m && d ? `${d}.${m}.${y}` : s
}
function norm(v: string | null | undefined) {
  return String(v || '').replace(/^RO/i, '').replace(/\D/g, '')
}
function fmtRon(n: number) {
  return n.toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
function lunaLabel(s: string) {
  const [y, m] = s.split('-')
  const LUNI = ['', 'Ian', 'Feb', 'Mar', 'Apr', 'Mai', 'Iun', 'Iul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${LUNI[+m] || m} ${y}`
}
function editDistanceMax1(a: string, b: string) {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  // Doar cazul simplu, suficient pentru CUI-uri (siruri scurte de cifre): o cifra lipsa/in plus/gresita.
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
// Cand CUI-ul citit de pe bon nu se potriveste exact cu nicio firma, dar difera de una singura
// printr-o cifra (citire OCR gresita, foarte frecventa) - propune acea firma preselectata in
// dropdown-ul de mutare, ca sa nu mai trebuiasca cautata manual din lista. Doar un indiciu, nu
// muta nimic automat - tot trebuie confirmat cu un click pe "Mută".
function bestGuessFirma(cuiClient: string | null, firmaCurentaId: string, firme: { id: string; nume: string; cui?: string | null }[]) {
  const target = norm(cuiClient)
  if (target.length < 6) return null
  const candidati = firme.filter(f => f.id !== firmaCurentaId && f.cui && norm(f.cui).length >= 6)
  const exact = candidati.find(f => norm(f.cui) === target)
  if (exact) return exact.id
  const apropiat = candidati.find(f => editDistanceMax1(norm(f.cui), target))
  return apropiat ? apropiat.id : null
}

// Plata din Extras de cont care se potriveste cu un bon in asteptare (vezi /api/bonuri/potriviri) - propusa spre confirmare.
interface PotrivireBon { bonId: string; tranzactie: { id: string; data: string; descriere: string; suma: number; valuta: string }; diferenta: number; zile: number }

interface Props {
  firmaId: string; firmaSlug: string; firmaCui?: string | null; firmaNume: string; firme: { id: string; nume: string; cui?: string | null }[]
  culoare: string; luna: string; lunaId: string; tasks: TaskItem[]
  nextLabel: string | null; nextHref: string | null
}

export default function BonuriClient({ firmaId, firmaSlug, firmaCui, firmaNume, firme, culoare, luna, lunaId, tasks, nextLabel, nextHref }: Props) {
  const [bonuri, setBonuri] = useState<Bon[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [uploadError, setUploadError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [drag, setDrag] = useState(false)
  const [previewIds, setPreviewIds] = useState<Set<string>>(new Set())
  const [notices, setNotices] = useState<string[]>([])
  const [movePick, setMovePick] = useState<Record<string, string>>({})
  const [movingId, setMovingId] = useState<string | null>(null)
  const [moveError, setMoveError] = useState('')
  const [potriviri, setPotriviri] = useState<Record<string, PotrivireBon>>({})
  const [respinse, setRespinse] = useState<Set<string>>(new Set())
  const [confirmandId, setConfirmandId] = useState<string | null>(null)
  const [mesajOk, setMesajOk] = useState('')
  const [eroarePotrivire, setEroarePotrivire] = useState('')
  const [cameraOpen, setCameraOpen] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const [stream, setStream] = useState<MediaStream | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)

  // Bonurile in asteptare cu plata gasita in extras: propuse, nu legate - omul confirma.
  function incarcaPotriviri() {
    fetch(`/api/bonuri/potriviri?firmaId=${encodeURIComponent(firmaId)}`, { cache: 'no-store' })
      .then(r => r.json())
      .then(d => { if (Array.isArray(d.potriviri)) setPotriviri(Object.fromEntries((d.potriviri as PotrivireBon[]).map(p => [p.bonId, p]))) })
      .catch(() => {})
  }

  function load() {
    fetch(`/api/bonuri?firmaId=${encodeURIComponent(firmaId)}`)
      .then(r => r.json())
      .then(data => {
        if (data.error) { setLoadError(data.error); setLoading(false); return }
        setLoadError('')
        setBonuri(data.bonuri || [])
        setLoading(false)
        incarcaPotriviri()
      }).catch(() => { setLoadError('Eroare la încărcare'); setLoading(false) })
  }

  useEffect(() => { load() }, [firmaId])

  // "Nu e aceasta" se retine pe acest browser (bon + plata), ca aceeasi propunere sa nu revina la fiecare deschidere.
  useEffect(() => {
    try { setRespinse(new Set(JSON.parse(localStorage.getItem(`contaflow:bon-potriviri-respinse:${firmaId}`) || '[]'))) } catch {}
  }, [firmaId])

  useEffect(() => {
    if (videoRef.current && stream) videoRef.current.srcObject = stream
  }, [stream])

  useEffect(() => {
    return () => { stream?.getTracks().forEach(t => t.stop()) }
  }, [stream])

// Identifica dreptunghiul (dreptunghiurile) bonurilor din poza (Claude vision) si le decupeaza pe
  // client (canvas) - elimina fundalul/masa/mana din jur, pastreaza doar bonul, inainte de citirea
  // datelor. O poza poate contine mai multe bonuri alaturate (ex. mai multe fotografiate impreuna
  // la final de luna) - in acel caz intoarce cate un fisier separat pentru fiecare, ca fiecare sa
  // devina propriul lui bon la incarcare. Daca nu se detecteaza niciun bon (sau fisierul nu e
  // imagine), fisierul original ramane neschimbat, intr-o lista de un singur element - nu
  // blocheaza niciodata upload-ul.
  async function decupeazaImagine(file: File): Promise<File[]> {
    if (!file.type.startsWith('image/')) return [file]
    try {
      const fd = new FormData()
      fd.append('file', file)
      const res = await fetch('/api/bonuri/decupaj', { method: 'POST', body: fd })
      const data = await res.json().catch(() => ({}))
      const boxes: { x: number; y: number; width: number; height: number }[] = res.ok ? (data?.boxes || []) : []
      // Un SINGUR bon (sau niciunul): păstrăm poza ÎNTREAGĂ, nu o decupăm. Decuparea pe un dreptunghi
      // puțin prea strâns (mai ales la un bon înclinat) tăia din bon - ex. coloana sumelor din dreapta,
      // „TOTAL". Fundalul rămas (masă/mână) nu deranjează: se vede tot bonul și tot textul, iar citirea
      // datelor merge oricum pe toată poza. Decupăm DOAR când sunt MAI MULTE bonuri în aceeași poză -
      // e singura cale să le separăm în bonuri distincte.
      if (boxes.length < 2) return [file]

      const bitmap = await createImageBitmap(file)
      const baseName = file.name.replace(/\.[^.]+$/, '')
      const decupate: File[] = []
      for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i]
        // Margine de siguranță în jurul dreptunghiului detectat (în limitele imaginii), ca să nu tăiem
        // din bon când estimarea vederii e puțin prea strânsă.
        const padX = Math.max(0.03, box.width * 0.08)
        const padY = Math.max(0.02, box.height * 0.04)
        const bx = Math.max(0, box.x - padX)
        const by = Math.max(0, box.y - padY)
        const bw = Math.min(1 - bx, box.width + padX * 2)
        const bh = Math.min(1 - by, box.height + padY * 2)
        const sx = Math.round(bx * bitmap.width)
        const sy = Math.round(by * bitmap.height)
        const sw = Math.round(bw * bitmap.width)
        const sh = Math.round(bh * bitmap.height)
        if (sw < 20 || sh < 20) continue

        const canvas = document.createElement('canvas')
        canvas.width = sw
        canvas.height = sh
        const ctx = canvas.getContext('2d')
        if (!ctx) continue
        ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh)
        const blob: Blob | null = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92))
        if (!blob) continue
        decupate.push(new File([blob], `${baseName}_scanat_${i + 1}.jpg`, { type: 'image/jpeg' }))
      }
      return decupate.length ? decupate : [file]
    } catch {
      return [file]
    }
  }

  async function uploadFiles(files: FileList | File[]) {
    setUploading(true); setUploadError('')
    const noiSchimbate: string[] = []
    const toateFisierele: File[] = []
    for (const rawFile of Array.from(files)) toateFisierele.push(...await decupeazaImagine(rawFile))
    for (const file of toateFisierele) {
      const fd = new FormData()
      fd.append('file', file)
      fd.append('firmaId', firmaId)
      let res: Response
      try {
        res = await fetch('/api/bonuri', { method: 'POST', body: fd })
      } catch {
        setUploadError('Eroare de rețea la upload — verifică conexiunea și reîncearcă.')
        break
      }
      const raw = await res.text()
      let d: any = {}
      try { d = raw ? JSON.parse(raw) : {} } catch { /* raspuns non-JSON, tratat mai jos */ }
      if (!res.ok) {
        setUploadError(d.error || `Eroare upload (status ${res.status})${raw ? `: ${raw.slice(0, 200)}` : ''}`)
        break
      }
      const rezultate = d.bonuri || (d.bon ? [d.bon] : [])
      for (const b of rezultate) {
        if (b.firmaSchimbata && b.firmaNume) noiSchimbate.push(`"${b.comerciant || b.fisier_nume}" a fost atribuit automat firmei ${b.firmaNume} (CUI de pe bon corespunde acelei firme, nu firmei curente)`)
      }
    }
    setUploading(false)
    if (noiSchimbate.length) setNotices(prev => [...prev, ...noiSchimbate])
    load()
  }

  async function openCamera() {
    setCameraError('')
    try {
      // Fara constrangeri de rezolutie, browserul alege deseori 640x480 (camera implicita pe
      // multe laptopuri) - mult prea putin ca sa se citeasca text mic tiparit de pe un bon fiscal.
      // "ideal" cere rezolutia maxima disponibila, fara sa esueze daca webcamul nu o suporta.
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      })
      setStream(s)
      setCameraOpen(true)
    } catch {
      setCameraError('Nu am putut accesa camera — verifică permisiunile browserului.')
    }
  }

  function closeCamera() {
    stream?.getTracks().forEach(t => t.stop())
    setStream(null)
    setCameraOpen(false)
  }

  async function capturePhoto() {
    const video = videoRef.current
    if (!video || !video.videoWidth) return
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    canvas.getContext('2d')?.drawImage(video, 0, 0)
    const blob: Blob | null = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9))
    closeCamera()
    if (!blob) return
    const file = new File([blob], `bon_camera_${Date.now()}.jpg`, { type: 'image/jpeg' })
    await uploadFiles([file])
  }

  async function deleteBon(id: string) {
    if (!confirm('Ștergi acest bon?')) return
    setBonuri(prev => prev.filter(b => b.id !== id))
    await fetch(`/api/bonuri?id=${id}`, { method: 'DELETE' })
  }

  async function patchBon(id: string, patch: Partial<Pick<Bon, 'fisier_nume' | 'comerciant' | 'cui_client' | 'suma' | 'data_bon' | 'tip'>>) {
    setBonuri(prev => prev.map(b => b.id === id ? { ...b, ...patch } : b))
    await fetch('/api/bonuri', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ...patch }) })
  }

  const cheiePotrivire = (p: PotrivireBon) => `${p.bonId}:${p.tranzactie.id}`
  function respinge(p: PotrivireBon) {
    setRespinse(prev => {
      const next = new Set(prev).add(cheiePotrivire(p))
      try { localStorage.setItem(`contaflow:bon-potriviri-respinse:${firmaId}`, JSON.stringify([...next])) } catch {}
      return next
    })
  }
  // Confirma asocierea bonului cu plata din extras - aceeasi ruta ca butonul „Asociaza” din Extras de cont.
  async function confirmaPotrivire(p: PotrivireBon): Promise<boolean> {
    setConfirmandId(p.bonId); setEroarePotrivire('')
    const res = await fetch('/api/bonuri/asociaza', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bonId: p.bonId, tranzactieId: p.tranzactie.id }) }).catch(() => null)
    const d = res ? await res.json().catch(() => ({})) : {}
    setConfirmandId(null)
    if (!res?.ok) { setEroarePotrivire(d.error || 'Asocierea nu a reușit'); return false }
    return true
  }
  async function confirmaUna(p: PotrivireBon) {
    if (await confirmaPotrivire(p)) { setMesajOk('Bon asociat cu plata din extras ✓'); load() }
  }
  async function confirmaToate(lista: PotrivireBon[]) {
    if (!lista.length || !confirm(`Asociezi ${lista.length} ${lista.length === 1 ? 'bon' : 'bonuri'} cu plățile găsite în extras?`)) return
    let ok = 0
    for (const p of lista) { if (await confirmaPotrivire(p)) ok++; else break }
    if (ok) setMesajOk(`${ok} ${ok === 1 ? 'bon asociat' : 'bonuri asociate'} cu plățile din extras ✓`)
    load()
  }

  // Muta manual un bon pe alta firma - pentru cazul in care CUI-ul citit pe bon apartine altei
  // firme decat cea pe care a fost incarcat, dar auto-rutarea la upload nu l-a mutat (sau bonul
  // a fost adaugat inainte ca CUI-ul sa fie completat corect).
  async function moveBon(id: string, targetFirmaId: string) {
    if (!targetFirmaId) return
    setMovingId(id); setMoveError('')
    const res = await fetch('/api/bonuri/muta', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, firmaId: targetFirmaId }),
    })
    const data = await res.json().catch(() => ({}))
    setMovingId(null)
    if (!res.ok) { setMoveError(data.error || 'Bonul nu a putut fi mutat'); return }
    setBonuri(prev => prev.filter(b => b.id !== id)) // dispare din lista firmei curente, a ajuns pe cealalta
  }

  function togglePreview(id: string) {
    // Vezi -> vizualizatorul pop-up global (rapid, direct din storage)
    deschideDocument(`/api/bonuri/download?id=${id}`)
  }

  if (loading) return <div style={{ color: 'var(--c-555555)', fontSize: 'var(--fs-base)', padding: '32px 0' }}>Se încarcă...</div>
  if (loadError && !bonuri.length) return <div style={{ color: 'var(--danger)', fontSize: 'var(--fs-md)', padding: '24px 0' }}>{loadError}</div>

  const asteptare = bonuri.filter(b => b.status === 'asteptare')
  const asociate = bonuri.filter(b => b.status === 'asociata')
  const deConfirmat = asteptare.map(b => potriviri[b.id]).filter((p): p is PotrivireBon => !!p && !respinse.has(cheiePotrivire(p)))

  // Calcul rapid, direct pe pagina - fara sa mai fie nevoie sa descarci PDF-ul doar ca sa vezi
  // cat s-a cheltuit. Grupat dupa data reala de pe bon (nu dupa cand a fost incarcat).
  const totalSuma = bonuri.reduce((s, b) => s + (b.suma || 0), 0)
  const combustibilBonuri = bonuri.filter(b => b.tip === 'combustibil')
  const combustibilSuma = combustibilBonuri.reduce((s, b) => s + (b.suma || 0), 0)
  const altulBonuri = bonuri.filter(b => b.tip !== 'combustibil')
  const altulSuma = altulBonuri.reduce((s, b) => s + (b.suma || 0), 0)
  const peLuna = new Map<string, { count: number; suma: number }>()
  for (const b of bonuri) {
    const lunaB = (b.data_bon || b.created_at || '').slice(0, 7)
    if (!lunaB) continue
    const cur = peLuna.get(lunaB) || { count: 0, suma: 0 }
    cur.count++; cur.suma += b.suma || 0
    peLuna.set(lunaB, cur)
  }
  const luniSortate = [...peLuna.entries()].sort((a, b) => b[0].localeCompare(a[0]))

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <TaskSection tasks={tasks} lunaId={lunaId} culoare={culoare}/>

      <div style={{ background: 'var(--c-111111)', border: '1px solid var(--c-1e1e1e)', borderRadius: 'var(--r-lg)', padding: '20px 22px' }}>
        {cameraOpen ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', alignItems: 'center' }}>
            <video ref={videoRef} autoPlay playsInline style={{ width: '100%', maxHeight: '50vh', borderRadius: 'var(--r-md)', background: '#000' }} />
            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={capturePhoto} style={{ fontSize: 'var(--fs-md)', fontWeight: 600, padding: '8px 16px', borderRadius: 'var(--r-sm)', border: 'none', background: 'var(--accent-solid)', color: '#fff', cursor: 'pointer' }}>Capturează</button>
              <button onClick={closeCamera} style={{ fontSize: 'var(--fs-md)', fontWeight: 600, padding: '8px 16px', borderRadius: 'var(--r-sm)', border: '1px solid var(--c-2a2a2a)', background: 'transparent', color: 'var(--c-999999)', cursor: 'pointer' }}>Anulează</button>
            </div>
          </div>
        ) : (
          <>
            <div
              onClick={() => inputRef.current?.click()}
              onDragOver={e => { e.preventDefault(); setDrag(true) }}
              onDragLeave={() => setDrag(false)}
              onDrop={e => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files) }}
              style={{ border: `1.5px dashed ${drag ? 'var(--c-555555)' : 'var(--c-2a2a2a)'}`, borderRadius: 'var(--r-md)', padding: '20px', textAlign: 'center', cursor: 'pointer', background: 'var(--c-0d0d0d)' }}
            >
              <div style={{ fontSize: 'var(--fs-md)', fontWeight: 600, color: 'var(--c-888888)' }}>
                {uploading ? 'Se decupează și se citesc bonurile...' : '+ Adaugă bon fiscal'}
              </div>
              <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--c-666666)', marginTop: '3px' }}>PDF, JPG, PNG · o poză poate avea mai multe bonuri alăturate, se decupează și se salvează automat separat, fără fundal - comerciantul, suma, data și tipul se citesc automat pentru fiecare</div>
            </div>
            <input ref={inputRef} type="file" multiple accept=".pdf,.jpg,.jpeg,.png" style={hiddenInputStyle} onChange={e => e.target.files?.length && uploadFiles(e.target.files)}/>
            <button onClick={openCamera} style={{ marginTop: '10px', fontSize: 'var(--fs-sm)', fontWeight: 600, padding: '7px 14px', borderRadius: 'var(--r-sm)', border: '1px solid var(--c-2a2a2a)', background: 'var(--c-161616)', color: 'var(--c-cccccc)', cursor: 'pointer' }}>📷 Fotografiază bon (camera laptop)</button>
            {cameraError && <p style={{ fontSize: 'var(--fs-xs)', color: 'var(--danger)', marginTop: '8px' }}>{cameraError}</p>}
            {uploadError && <p style={{ fontSize: 'var(--fs-xs)', color: 'var(--danger)', marginTop: '8px' }}>{uploadError}</p>}
          </>
        )}
      </div>

      {notices.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {notices.map((n, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', background: 'light-dark(rgba(5,150,105,.1), rgba(110,231,176,.06))', border: '1px solid light-dark(rgba(5,150,105,.3), rgba(110,231,176,.2))', borderRadius: 'var(--r-md)' }}>
              <span style={{ flex: 1, fontSize: 'var(--fs-sm)', color: 'var(--c-cccccc)' }}>↪ {n}</span>
              <button onClick={() => setNotices(prev => prev.filter((_, j) => j !== i))} style={{ fontSize: 'var(--fs-xs)', color: 'var(--c-666666)', background: 'transparent', border: 'none', cursor: 'pointer' }}>✕</button>
            </div>
          ))}
        </div>
      )}

      {bonuri.length > 0 && (
        <div style={{ background: 'var(--c-111111)', border: '1px solid var(--c-1e1e1e)', borderRadius: 'var(--r-lg)', padding: '20px 22px' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', marginBottom: '16px' }}>
            <div style={{ fontSize: 'var(--fs-xs)', fontWeight: 700, color: 'var(--c-777777)', textTransform: 'uppercase', letterSpacing: '.1em' }}>Calcul</div>
            <a
              href={`/api/bonuri/pdf?firmaId=${encodeURIComponent(firmaId)}&firmaNume=${encodeURIComponent(firmaNume)}`}
              style={{ fontSize: 'var(--fs-sm)', fontWeight: 600, padding: '7px 12px', borderRadius: 'var(--r-sm)', border: '1px solid var(--c-2a2a2a)', background: 'var(--c-161616)', color: 'var(--c-cccccc)', textDecoration: 'none', flexShrink: 0 }}
            >
              ↓ PDF ({bonuri.length} bonuri)
            </a>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '24px', marginBottom: luniSortate.length ? '18px' : 0 }}>
            <div>
              <div style={{ fontSize: '20px', fontWeight: 700, color: 'var(--c-eeeeee)' }}>{fmtRon(totalSuma)} <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 600, color: 'var(--c-666666)' }}>RON total</span></div>
              <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--c-666666)', marginTop: '2px' }}>{bonuri.length} bonuri · {asteptare.length} în așteptare · {asociate.length} asociate</div>
            </div>
            <div>
              <div style={{ fontSize: 'var(--fs-md)', fontWeight: 700, color: 'var(--c-cccccc)' }}>{fmtRon(combustibilSuma)} RON</div>
              <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--c-666666)', marginTop: '2px' }}>Combustibil ({combustibilBonuri.length})</div>
            </div>
            <div>
              <div style={{ fontSize: 'var(--fs-md)', fontWeight: 700, color: 'var(--c-cccccc)' }}>{fmtRon(altulSuma)} RON</div>
              <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--c-666666)', marginTop: '2px' }}>Altul ({altulBonuri.length})</div>
            </div>
          </div>
          {luniSortate.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              {luniSortate.map(([l, d]) => (
                <div key={l} style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: 'var(--fs-sm)' }}>
                  <span style={{ width: '80px', color: 'var(--c-999999)', flexShrink: 0 }}>{lunaLabel(l)}</span>
                  <span style={{ flex: 1, height: '5px', borderRadius: '3px', background: 'var(--c-1e1e1e)', overflow: 'hidden' }}>
                    <span style={{ display: 'block', height: '100%', width: `${totalSuma > 0 ? Math.max(3, (d.suma / totalSuma) * 100) : 0}%`, background: 'var(--success)' }} />
                  </span>
                  <span style={{ width: '110px', textAlign: 'right', color: 'var(--c-cccccc)', fontWeight: 600 }}>{fmtRon(d.suma)} RON</span>
                  <span style={{ width: '70px', textAlign: 'right', color: 'var(--c-666666)' }}>{d.count} buc.</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div style={{ background: 'var(--c-111111)', border: '1px solid var(--c-1e1e1e)', borderRadius: 'var(--r-lg)', padding: '20px 22px' }}>
        <div style={{ fontSize: 'var(--fs-xs)', fontWeight: 700, color: 'var(--c-777777)', textTransform: 'uppercase', letterSpacing: '.1em', marginBottom: '4px' }}>
          În așteptare ({asteptare.length})
        </div>
        <p style={{ fontSize: 'var(--fs-sm)', color: 'var(--c-666666)', marginBottom: '14px' }}>Când plata există în extras (aceeași sumă, cel mult 7 zile față de data bonului), o propun sub bon și aștept confirmarea ta — nimic nu se leagă fără ea.</p>
        {mesajOk && <p role="status" style={{ fontSize: 'var(--fs-sm)', color: 'var(--success)', fontWeight: 600, marginBottom: '10px' }}>{mesajOk}</p>}
        {eroarePotrivire && <p role="alert" style={{ fontSize: 'var(--fs-sm)', color: 'var(--danger)', marginBottom: '10px' }}>{eroarePotrivire}</p>}
        {deConfirmat.length > 0 && (
          <div role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', marginBottom: '12px', padding: '10px 12px', borderRadius: 'var(--r-md)', background: 'var(--success-soft)', border: '1px solid color-mix(in srgb, var(--success) 30%, transparent)', fontSize: 'var(--fs-sm)', color: 'var(--text-secondary)' }}>
            <span><b style={{ color: 'var(--success)' }}>{deConfirmat.length} {deConfirmat.length === 1 ? 'bon are' : 'bonuri au'} plata găsită în extras</b> — confirmă mai jos, la fiecare, sau toate odată.</span>
            <button onClick={() => confirmaToate(deConfirmat)} disabled={!!confirmandId} className="btn btn-sm btn-primary">Confirmă toate ({deConfirmat.length})</button>
          </div>
        )}

        {asteptare.length === 0 ? (
          <p style={{ fontSize: 'var(--fs-md)', color: 'var(--c-555555)', padding: '4px 0' }}>Niciun bon în așteptare.</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {asteptare.map(b => {
              const kind = isPreviewable(b.fisier_tip, b.fisier_nume)
              const open = previewIds.has(b.id)
              // Fuzzy, nu strict egal: o cifra citita gresit de AI (foarte frecvent, ex. "488872594"
              // in loc de "48872594") nu trebuie sa declanseze un avertisment fals cand bonul e deja
              // pe firma corecta - doar cazurile cu adevarat diferite raman semnalate.
              const cuiMatch = b.cui_client && firmaCui ? editDistanceMax1(norm(b.cui_client), norm(firmaCui)) : null
              const ghicitFirmaId = cuiMatch === false ? bestGuessFirma(b.cui_client, firmaId, firme) : null
              const movePickValue = movePick[b.id] ?? ghicitFirmaId ?? ''
              return (
                <div key={b.id}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', background: 'var(--c-161616)', border: '1px solid var(--c-262626)', borderRadius: 'var(--r-md)', padding: '10px 12px' }}>
                    <input
                      defaultValue={b.fisier_nume}
                      onBlur={e => e.target.value.trim() && e.target.value !== b.fisier_nume && patchBon(b.id, { fisier_nume: e.target.value.trim() })}
                      style={{ flex: '1 1 140px', minWidth: 0, fontSize: 'var(--fs-sm)', color: 'var(--c-dddddd)', background: 'transparent', border: 'none', outline: 'none', padding: 0 }}
                    />
                    <select
                      defaultValue={b.tip}
                      onChange={e => patchBon(b.id, { tip: e.target.value as Bon['tip'] })}
                      style={{ width: '96px', fontSize: 'var(--fs-sm)', color: 'var(--c-cccccc)', background: 'var(--c-0d0d0d)', border: '1px solid var(--c-2a2a2a)', borderRadius: 'var(--r-sm)', padding: '4px 6px', outline: 'none' }}
                    >
                      <option value="combustibil">Combustibil</option>
                      <option value="altul">Altul</option>
                    </select>
                    <input
                      defaultValue={b.comerciant || ''}
                      placeholder="comerciant"
                      onBlur={e => e.target.value.trim() !== (b.comerciant || '') && patchBon(b.id, { comerciant: e.target.value.trim() })}
                      style={{ width: '130px', fontSize: 'var(--fs-sm)', color: 'var(--c-cccccc)', background: 'var(--c-0d0d0d)', border: '1px solid var(--c-2a2a2a)', borderRadius: 'var(--r-sm)', padding: '4px 8px', outline: 'none' }}
                    />
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                      <input
                        defaultValue={b.cui_client || ''}
                        placeholder="CUI client"
                        title="CUI-ul firmei beneficiare, citit din câmpul Client C.U.I./C.I.F. de pe bon (când există)"
                        onBlur={e => e.target.value.trim() !== (b.cui_client || '') && patchBon(b.id, { cui_client: e.target.value.trim() })}
                        style={{ width: '90px', fontSize: 'var(--fs-sm)', color: 'var(--c-cccccc)', background: 'var(--c-0d0d0d)', border: '1px solid var(--c-2a2a2a)', borderRadius: 'var(--r-sm)', padding: '4px 8px', outline: 'none' }}
                      />
                      {cuiMatch === true && <span title="CUI corespunde firmei" style={{ fontSize: 'var(--fs-xs)', color: 'var(--success)' }}>✓</span>}
                      {cuiMatch === false && <span title="CUI diferit de firma curentă" style={{ fontSize: 'var(--fs-xs)', color: 'var(--danger)' }}>⚠</span>}
                    </div>
                    {cuiMatch === false && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }} title={ghicitFirmaId ? 'CUI-ul aproape se potrivește cu această firmă (probabil o cifră citită greșit) - preselectată automat' : undefined}>
                        <select
                          value={movePickValue}
                          onChange={e => setMovePick(prev => ({ ...prev, [b.id]: e.target.value }))}
                          style={{ width: '130px', fontSize: 'var(--fs-xs)', color: ghicitFirmaId && !movePick[b.id] ? 'var(--success)' : 'var(--c-cccccc)', fontWeight: ghicitFirmaId && !movePick[b.id] ? 700 : 400, background: 'var(--c-0d0d0d)', border: `1px solid ${ghicitFirmaId && !movePick[b.id] ? 'var(--success)' : 'var(--c-2a2a2a)'}`, borderRadius: 'var(--r-sm)', padding: '4px 6px', outline: 'none' }}
                        >
                          <option value="">Mută pe firma...</option>
                          {firme.filter(f => f.id !== firmaId).map(f => <option key={f.id} value={f.id}>{f.nume}</option>)}
                        </select>
                        <button
                          onClick={() => moveBon(b.id, movePickValue)}
                          disabled={!movePickValue || movingId === b.id}
                          style={{ fontSize: 'var(--fs-xs)', fontWeight: 700, padding: '4px 9px', borderRadius: 'var(--r-sm)', border: '1px solid var(--danger)', background: 'transparent', color: 'var(--danger)', cursor: 'pointer', opacity: (!movePickValue || movingId === b.id) ? .5 : 1 }}
                        >
                          {movingId === b.id ? '...' : 'Mută'}
                        </button>
                      </div>
                    )}
                    <input
                      type="number" step="0.01"
                      defaultValue={b.suma ?? ''}
                      placeholder="sumă"
                      onBlur={e => { const v = e.target.value === '' ? null : Number(e.target.value); if (v !== b.suma) patchBon(b.id, { suma: v }) }}
                      style={{ width: '80px', fontSize: 'var(--fs-sm)', color: 'var(--c-cccccc)', background: 'var(--c-0d0d0d)', border: '1px solid var(--c-2a2a2a)', borderRadius: 'var(--r-sm)', padding: '4px 8px', outline: 'none' }}
                    />
                    <input
                      type="date"
                      title="Data de pe bon — doar informativ, nu contează la asociere (se folosește data la care a fost încărcat)"
                      defaultValue={b.data_bon || ''}
                      onBlur={e => { const v = e.target.value || null; if (v !== b.data_bon) patchBon(b.id, { data_bon: v }) }}
                      style={{ width: '130px', fontSize: 'var(--fs-sm)', color: 'var(--c-cccccc)', background: 'var(--c-0d0d0d)', border: '1px solid var(--c-2a2a2a)', borderRadius: 'var(--r-sm)', padding: '4px 8px', outline: 'none' }}
                    />
                    {b.created_at && (
                      <span title={`Adăugat în platformă pe ${fmtData(b.created_at.slice(0, 10))} (data folosită la asociere)`} style={{ fontSize: 'var(--fs-xs)', color: 'var(--c-777777)', whiteSpace: 'nowrap' }}>
                        adăugat {fmtData(b.created_at.slice(0, 10))}
                      </span>
                    )}
                    {kind && (
                      <button onClick={() => togglePreview(b.id)} style={{ fontSize: 'var(--fs-xs)', fontWeight: 600, color: open ? 'var(--c-dddddd)' : 'var(--accent)', background: 'transparent', border: 'none', cursor: 'pointer' }}>
                        {open ? 'Ascunde' : 'Vezi'}
                      </button>
                    )}
                    <a href={`/api/bonuri/download?id=${b.id}`} style={{ fontSize: 'var(--fs-xs)', fontWeight: 600, color: 'var(--accent-blue)', textDecoration: 'none' }}>↓</a>
                    <button onClick={() => deleteBon(b.id)} style={{ width: '22px', height: '22px', flexShrink: 0, background: 'var(--c-1a1a1a)', border: '1px solid var(--c-2a2a2a)', borderRadius: 'var(--r-sm)', cursor: 'pointer', color: 'var(--danger)', fontSize: 'var(--fs-sm)', lineHeight: 1 }}>×</button>
                  </div>
                  {(() => {
                    const pot = potriviri[b.id]
                    if (!pot || respinse.has(cheiePotrivire(pot))) return null
                    const t = pot.tranzactie
                    return (
                      <div role="status" style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginTop: '6px', padding: '8px 12px', borderRadius: 'var(--r-md)', background: 'var(--success-soft)', border: '1px solid color-mix(in srgb, var(--success) 30%, transparent)', fontSize: 'var(--fs-sm)' }}>
                        <span style={{ flex: '1 1 260px', minWidth: 0, color: 'var(--text-secondary)' }}>
                          <b style={{ color: 'var(--success)' }}>Plata din extras:</b> {fmtData(t.data)} · {/^EPOS\b/i.test(t.descriere) ? numeContraparte({ descriere: t.descriere }) : t.descriere.slice(0, 70)} · <b style={{ color: 'var(--text-primary)' }}>{fmtRon(t.suma)} RON</b>
                          {pot.diferenta > 0.009 && <span style={{ color: 'var(--warning)' }}> · diferență {fmtRon(pot.diferenta)} RON</span>}
                          {pot.zile > 0 && <span style={{ color: 'var(--text-muted)' }}> · {pot.zile} {pot.zile === 1 ? 'zi' : 'zile'} după bon</span>}
                        </span>
                        <button onClick={() => confirmaUna(pot)} disabled={!!confirmandId} className="btn btn-sm btn-primary">{confirmandId === b.id ? '…' : 'Confirmă asocierea'}</button>
                        <button onClick={() => respinge(pot)} disabled={!!confirmandId} className="btn btn-sm">Nu e aceasta</button>
                      </div>
                    )
                  })()}
                  {open && kind === 'pdf' && (
                    <iframe src={`/api/bonuri/download?id=${b.id}&preview=1`} style={{ width: '100%', height: '65vh', border: '1px solid var(--c-262626)', borderRadius: 'var(--r-md)', marginTop: '8px', background: 'var(--c-ffffff)' }} />
                  )}
                  {open && kind === 'image' && (
                    // Bonul (bon fiscal) e o imagine înaltă și îngustă: o afișăm pe TOATĂ lățimea, cu
                    // înălțimea naturală (fără plafon de 65vh + contain, care o strângea într-o fâșie
                    // mică, ilizibilă) - așa se vede toată foaia și tot textul, se derulează pagina.
                    <img src={`/api/bonuri/download?id=${b.id}&preview=1`} alt={b.fisier_nume} style={{ display: 'block', width: '100%', height: 'auto', border: '1px solid var(--c-262626)', borderRadius: 'var(--r-md)', marginTop: '8px', background: 'var(--c-ffffff)' }} />
                  )}
                </div>
              )
            })}
          </div>
        )}
        {moveError && <p style={{ fontSize: 'var(--fs-xs)', color: 'var(--danger)', marginTop: '10px' }}>{moveError}</p>}
      </div>

      {asociate.length > 0 && (
        <div style={{ background: 'var(--c-111111)', border: '1px solid var(--c-1e1e1e)', borderRadius: 'var(--r-lg)', padding: '20px 22px' }}>
          <div style={{ fontSize: 'var(--fs-xs)', fontWeight: 700, color: 'var(--c-777777)', textTransform: 'uppercase', letterSpacing: '.1em', marginBottom: '14px' }}>
            Deja asociate ({asociate.length})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {asociate.map(b => (
              <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 12px', background: 'var(--c-0d0d0d)', border: '1px solid var(--c-1a1a1a)', borderRadius: 'var(--r-md)' }}>
                <span style={{ fontSize: 'var(--fs-xs)', fontWeight: 600, color: 'var(--success)', flexShrink: 0 }}>✓</span>
                <span style={{ flex: 1, fontSize: 'var(--fs-sm)', color: 'var(--c-777777)', textDecoration: 'line-through', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{b.comerciant || b.fisier_nume}</span>
                {b.suma != null && <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--c-666666)' }}>{b.suma.toFixed(2)} RON</span>}
                {b.data_bon && <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--c-666666)' }}>{fmtData(b.data_bon)}</span>}
                {b.created_at && <span title="Data adăugării în platformă" style={{ fontSize: 'var(--fs-xs)', color: 'var(--c-555555)' }}>adăugat {fmtData(b.created_at.slice(0, 10))}</span>}
                <button onClick={() => deleteBon(b.id)} style={{ fontSize: 'var(--fs-xs)', color: 'var(--c-555555)', background: 'transparent', border: 'none', cursor: 'pointer' }}>✕</button>
              </div>
            ))}
          </div>
        </div>
      )}

      <NextStepNav slug={firmaSlug} luna={luna} nextLabel={nextLabel} nextHref={nextHref} />
    </div>
  )
}
