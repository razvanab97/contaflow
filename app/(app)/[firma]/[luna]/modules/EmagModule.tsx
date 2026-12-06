'use client'
import VeziButon from '@/components/ui/VeziButon'
import { deschideDocument } from '@/lib/vizualizare'
import ConcluzieEmag from './ConcluzieEmag'
import { Fragment, useState, useCallback, useEffect, useRef } from 'react'
import TaskSection, { TaskItem } from './TaskSection'
import CopyButton from '@/components/CopyButton'
import { tint } from '@/lib/colors'
import BorderouriEmag from './BorderouriEmag'
import { anuntaSarciniSchimbate } from '@/lib/sarcini-eveniment'

interface Firma { id:string; slug:string; nume:string; culoare:string }
interface ChecklistItem { id:string; completat:boolean; checklist_templates?:{ titlu:string; descriere?:string; modul:string; ordine:number } }
interface EmagDoc { id:string; fisier_nume:string; category:string; effect:'cheltuiala'|'reducere'; amount:number; invoiceNumber:string; date:string; notes:string }
interface EmagSummary { bankReceipts:number; bankPayments:number; bankCashflow:number; emagExpenses:number; emagReductions:number; emagNetCost:number }
interface OldDoc { id:string; fisier_nume:string; tip_document?:string }
interface AvizFactura { id:string; categorie:string; id_document:string; serie_document:string; numar_cautare:string; data_document:string; valoare:number; valuta?:string; copiat:boolean; factura_document_id:string|null; factura_fisier_nume:string|null }
interface OrphanEmagInvoice { id:string; task_key:string; numar_document:string|null; fisier_nume:string }
interface AvizData { documentId:string|null; avizNumber:string; fisierNume:string; sumaAviz?:number|null; invoices:AvizFactura[]; orphanInvoices?:OrphanEmagInvoice[] }

interface Props {
  firma: Firma
  lunaId: string
  tasks: TaskItem[]
  checklistItems: ChecklistItem[]
}

function money(v: number) { return new Intl.NumberFormat('ro-RO', { minimumFractionDigits:2, maximumFractionDigits:2 }).format(v||0) }
function avizCurrency(taskKey?: string) {
  const key = String(taskKey || '').toLowerCase()
  if (key.includes('_bg')) return 'EUR'
  if (key.includes('_hu')) return 'HUF'
  return 'RON'
}
function moneyCurrency(v: number, currency: string) {
  const isHuf = currency === 'HUF'
  return `${new Intl.NumberFormat('ro-RO', {
    minimumFractionDigits: isHuf ? 0 : 2,
    maximumFractionDigits: isHuf ? 0 : 2,
  }).format(v || 0)} ${currency}`
}
function rgb(h: string) { return `${parseInt(h.slice(1,3),16)},${parseInt(h.slice(3,5),16)},${parseInt(h.slice(5,7),16)}` }
// Tipul nu e mereu disponibil in listele mai vechi — deducem si dupa extensia din nume
function isPreviewable(tip: string | undefined, nume: string): 'pdf' | 'image' | null {
  const lower = nume.toLowerCase()
  if (tip === 'application/pdf' || lower.endsWith('.pdf')) return 'pdf'
  if (tip?.startsWith('image/') || /\.(jpe?g|png)$/.test(lower)) return 'image'
  return null
}
function PreviewBox({ src, kind }: { src: string; kind: 'pdf' | 'image' }) {
  if (kind === 'pdf') return <iframe src={src} style={{ width:'100%', height:'65vh', border:'1px solid var(--c-262626)', borderRadius:'var(--r-md)', marginTop:'6px', background:'var(--c-ffffff)' }} />
  return <img src={src} alt="" style={{ width:'100%', maxHeight:'65vh', objectFit:'contain', border:'1px solid var(--c-262626)', borderRadius:'var(--r-md)', marginTop:'6px', background:'var(--c-ffffff)' }} />
}

function AvizRow({ item, lunaId, firmaId, culoare }: { item:ChecklistItem; lunaId:string; firmaId:string; culoare:string }) {
  const [open, setOpen] = useState(false)
  const [docs, setDocs] = useState<OldDoc[]>([])
  const [loading, setLoading] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [drag, setDrag] = useState(false)
  const [error, setError] = useState('')
  const [previewIds, setPreviewIds] = useState<Set<string>>(new Set())
  const fileRef = useRef<HTMLInputElement>(null)
  const r = rgb(culoare)
  const t = item.checklist_templates

  function togglePreview(id: string) {
    // Vezi -> vizualizatorul pop-up global (rapid, direct din storage)
    deschideDocument(`/api/checklist/docs?docId=${encodeURIComponent(id)}`)
  }

  const loadDocs = useCallback(async () => {
    setLoading(true)
    const res = await fetch(`/api/checklist/docs?itemId=${item.id}`)
    if (res.ok) { const d = await res.json(); setDocs(d.docs || []) }
    setLoading(false)
  }, [item.id])

  async function toggle() {
    if (!open) await loadDocs()
    setOpen(v => !v)
  }

  async function upload(files: FileList) {
    setUploading(true); setError('')
    for (const f of Array.from(files)) {
      const fd = new FormData()
      fd.append('file', f); fd.append('itemId', item.id)
      fd.append('firmaId', firmaId); fd.append('lunaId', lunaId)
      fd.append('tip', 'aviz_plata'); fd.append('desc', t?.titlu || '')
      const res = await fetch('/api/checklist/upload', { method:'POST', body:fd })
      if (!res.ok) { setError((await res.json().catch(()=>({}))).error || 'Eroare upload'); break }
    }
    await loadDocs(); setUploading(false)
  }

  async function deleteDoc(id: string) {
    const res = await fetch('/api/checklist/docs', { method:'DELETE', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ itemId:item.id, ids:[id] }) })
    if (res.ok) setDocs(prev => prev.filter(d => d.id !== id))
  }

  async function renameDoc(id: string, fisier_nume: string) {
    if (!fisier_nume.trim()) return
    setDocs(prev => prev.map(d => d.id === id ? { ...d, fisier_nume } : d))
    await fetch('/api/documente/rename', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id, fisier_nume }) })
  }

  const INP: React.CSSProperties = { fontSize:'var(--fs-sm)', background:'var(--c-0f0f0f)', border:'1px solid var(--c-2a2a2a)', borderRadius:'var(--r-sm)', padding:'8px 11px', color:'var(--c-bbbbbb)', outline:'none', width:'100%' }

  return (
    <div style={{ background:'var(--c-111111)', border:`1px solid ${open ? `${tint(r,.25)}` : 'var(--c-1e1e1e)'}`, borderRadius:'var(--r-md)', overflow:'hidden', transition:'border-color .2s' }}>
      <button onClick={toggle} style={{ width:'100%', display:'flex', alignItems:'center', gap:'12px', padding:'14px 18px', background:'transparent', border:'none', cursor:'pointer', textAlign:'left' }}>
        {/* Status dot */}
        <div style={{ width:'8px', height:'8px', borderRadius:'50%', flexShrink:0, background: docs.length > 0 ? 'var(--success)' : item.completat ? culoare : 'var(--c-2a2a2a)' }}/>
        <div style={{ flex:1, minWidth:0 }}>
          <div style={{ fontSize:'var(--fs-md)', fontWeight:600, color:'var(--c-e0e0e0)' }}>{t?.titlu}</div>
          {t?.descriere && <div style={{ fontSize:'var(--fs-xs)', color:'var(--c-777777)', marginTop:'2px' }}>{t.descriere}</div>}
        </div>
        {docs.length > 0 && !loading && (
          <span style={{ fontSize:'var(--fs-xs)', fontWeight:600, color:'var(--success)', flexShrink:0 }}>{docs.length} doc{docs.length>1?'umente':''}</span>
        )}
        <svg width="14" height="14" fill="none" stroke="var(--c-555555)" strokeWidth="2" viewBox="0 0 24 24" style={{ flexShrink:0, transform: open ? 'rotate(180deg)' : 'none', transition:'transform .2s' }}>
          <path d="M6 9l6 6 6-6"/>
        </svg>
      </button>

      {open && (
        <div style={{ padding:'0 18px 16px', borderTop:'1px solid var(--c-1a1a1a)' }}>
          {loading && <p style={{ fontSize:'var(--fs-sm)', color:'var(--c-777777)', padding:'12px 0 4px' }}>Se încarcă...</p>}

          {docs.length > 0 && (
            <div style={{ display:'flex', flexDirection:'column', gap:'5px', padding:'12px 0 10px' }}>
              {docs.map(doc => {
                const kind = isPreviewable(undefined, doc.fisier_nume)
                const open = previewIds.has(doc.id)
                return (
                  <div key={doc.id}>
                    <div style={{ display:'flex', alignItems:'center', gap:'10px', padding:'8px 12px', background:'var(--c-161616)', borderRadius:'var(--r-sm)' }}>
                      <div style={{ width:'7px', height:'7px', borderRadius:'50%', background:culoare, flexShrink:0 }}/>
                      <input
                        defaultValue={doc.fisier_nume}
                        onBlur={e => renameDoc(doc.id, e.target.value.trim())}
                        style={{ flex:1, minWidth:0, fontSize:'var(--fs-sm)', color:'var(--c-cccccc)', background:'transparent', border:'none', outline:'none', padding:0 }}
                      />
                      {doc.tip_document && <span style={{ fontSize:'var(--fs-xs)', color:'var(--c-666666)' }}>{doc.tip_document}</span>}
                      {kind && <button onClick={() => togglePreview(doc.id)} style={{ fontSize:'var(--fs-xs)', fontWeight:600, color: open ? 'var(--c-dddddd)' : 'var(--accent)', background:'transparent', border:'none', cursor:'pointer' }}>{open ? 'Ascunde' : 'Vezi'}</button>}
                      <a href={`/api/checklist/docs?docId=${encodeURIComponent(doc.id)}`} style={{ fontSize:'var(--fs-xs)', fontWeight:600, color:'var(--accent)' }}>↓</a>
                      <button onClick={() => deleteDoc(doc.id)} style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', background:'transparent', border:'none', cursor:'pointer' }}>✕</button>
                    </div>
                    {open && kind && <PreviewBox src={`/api/checklist/docs?docId=${encodeURIComponent(doc.id)}&preview=1`} kind={kind}/>}
                  </div>
                )
              })}
            </div>
          )}

          <div
            onClick={() => fileRef.current?.click()}
            onDragOver={e => { e.preventDefault(); setDrag(true) }}
            onDragLeave={() => setDrag(false)}
            onDrop={e => { e.preventDefault(); setDrag(false); e.dataTransfer.files.length && upload(e.dataTransfer.files) }}
            style={{ border:`1.5px dashed ${drag ? culoare : 'var(--c-252525)'}`, borderRadius:'var(--r-md)', padding:'14px', textAlign:'center', cursor:'pointer', background: drag ? `${tint(r,.04)}` : 'var(--c-0d0d0d)', marginTop: docs.length > 0 ? '4px' : '12px' }}
          >
            <p style={{ fontSize:'var(--fs-sm)', color: uploading ? 'var(--c-777777)' : 'var(--c-888888)', fontWeight:600 }}>
              {uploading ? 'Se încarcă...' : '+ Adaugă aviz PDF / JPG'}
            </p>
          </div>
          <input ref={fileRef} type="file" multiple accept=".pdf,.jpg,.jpeg,.png" style={{ position:'absolute', width:1, height:1, padding:0, margin:-1, overflow:'hidden', clip:'rect(0,0,0,0)', whiteSpace:'nowrap', border:0 }} onChange={e => e.target.files && upload(e.target.files)}/>
          {error && <p style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', marginTop:'6px' }}>{error}</p>}
        </div>
      )}
    </div>
  )
}

function FacturaRow({ inv, firmaId, lunaId, culoare, currency, onChange }: {
  inv: AvizFactura; firmaId:string; lunaId:string; culoare:string; currency:string; onChange:()=>void|Promise<void>
}) {
  const [uploading, setUploading] = useState(false)
  const [drag, setDrag] = useState(false)
  const [preview, setPreview] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  async function markCopied() {
    if (inv.copiat) return
    await fetch('/api/emag/aviz/factura', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:inv.id, copiat:true }) })
    await onChange()
  }
  async function unmarkCopied() {
    await fetch('/api/emag/aviz/factura', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:inv.id, copiat:false }) })
    await onChange()
  }
  async function renameNumarCautare(numar_cautare: string) {
    if (!numar_cautare.trim() || numar_cautare === inv.numar_cautare) return
    await fetch('/api/emag/aviz/factura', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:inv.id, numar_cautare }) })
    await onChange()
  }
  async function renameFacturaFisier(fisier_nume: string) {
    if (!inv.factura_document_id || !fisier_nume.trim() || fisier_nume === inv.factura_fisier_nume) return
    await fetch('/api/documente/rename', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:inv.factura_document_id, fisier_nume }) })
    await onChange()
  }
  async function uploadFactura(file: File) {
    setUploading(true)
    const fd = new FormData()
    fd.append('file', file)
    fd.append('facturaId', inv.id)
    fd.append('firmaId', firmaId)
    fd.append('lunaId', lunaId)
    await fetch('/api/emag/aviz/factura', { method:'POST', body:fd })
    await onChange()
    setUploading(false)
  }
  async function removeFactura() {
    if (!confirm('Ștergi factura încărcată?')) return
    await fetch(`/api/emag/aviz/factura?facturaId=${encodeURIComponent(inv.id)}`, { method:'DELETE' })
    await onChange()
  }

  const kind = inv.factura_document_id ? isPreviewable(undefined, inv.factura_fisier_nume || '') : null

  return (
    <div>
      <div style={{ display:'flex', alignItems:'center', gap:'10px', padding:'8px 12px', background:'var(--c-161616)', borderRadius:'var(--r-sm)', flexWrap:'wrap' }}>
        <span style={{ flex:1, minWidth:'140px', fontSize:'var(--fs-sm)', color:'var(--c-cccccc)', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{inv.categorie} · {moneyCurrency(inv.valoare, inv.valuta || currency)}</span>
        <input
          defaultValue={inv.numar_cautare}
          onBlur={e => renameNumarCautare(e.target.value.trim())}
          title="Numărul de căutat — corectează dacă AI-ul l-a citit greșit"
          style={{ width:'110px', fontSize:'var(--fs-md)', fontWeight:700, color:'var(--c-ffffff)', fontFamily:'monospace', background:'transparent', border:'none', outline:'none', padding:0 }}
        />
        <div style={{ position:'relative', display:'inline-flex' }}>
          <CopyButton value={inv.numar_cautare} onCopy={markCopied}/>
          {inv.copiat && (
            <button onClick={unmarkCopied} title="Cod deja folosit — click pentru anulare" style={{ position:'absolute', top:'-6px', right:'-6px', width:'14px', height:'14px', borderRadius:'50%', background:'var(--danger)', border:'1px solid var(--c-0d0d0d)', color:'var(--c-ffffff)', fontSize:'var(--fs-xs)', fontWeight:700, display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', lineHeight:1, padding:0 }}>
              ✕
            </button>
          )}
        </div>
        {inv.factura_document_id ? (
          <div style={{ display:'flex', alignItems:'center', gap:'6px' }}>
            <span style={{ fontSize:'var(--fs-xs)', fontWeight:600, color:'var(--success)' }}>✓</span>
            <input
              defaultValue={inv.factura_fisier_nume || ''}
              onBlur={e => renameFacturaFisier(e.target.value.trim())}
              style={{ width:'130px', fontSize:'var(--fs-xs)', fontWeight:600, color:'var(--success)', background:'transparent', border:'none', outline:'none', padding:0 }}
            />
            {kind && <button onClick={() => deschideDocument(`/api/emag?docId=${encodeURIComponent(inv.factura_document_id!)}`)} style={{ fontSize:'var(--fs-xs)', fontWeight:600, color: preview ? 'var(--c-dddddd)' : 'var(--accent)', background:'transparent', border:'none', cursor:'pointer' }}>{preview ? 'Ascunde' : 'Vezi'}</button>}
            <a href={`/api/emag?docId=${encodeURIComponent(inv.factura_document_id)}`} style={{ fontSize:'var(--fs-xs)', color:'var(--accent)' }}>↓</a>
            <button onClick={removeFactura} style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', background:'transparent', border:'none', cursor:'pointer' }}>✕</button>
          </div>
        ) : (
          <>
            <button
              onClick={() => fileRef.current?.click()}
              onDragOver={e => { e.preventDefault(); setDrag(true) }}
              onDragLeave={() => setDrag(false)}
              onDrop={e => { e.preventDefault(); setDrag(false); e.dataTransfer.files[0] && uploadFactura(e.dataTransfer.files[0]) }}
              style={{ fontSize:'var(--fs-xs)', fontWeight:600, padding:'5px 10px', borderRadius:'var(--r-sm)', border:`1px dashed ${drag ? culoare : 'var(--c-333333)'}`, background: drag ? 'var(--overlay-hover)' : 'transparent', color:'var(--c-888888)', cursor:'pointer' }}
            >
              {uploading ? '...' : '+ Factură'}
            </button>
            <input ref={fileRef} type="file" accept=".pdf,.jpg,.jpeg,.png" style={{ position:'absolute', width:1, height:1, padding:0, margin:-1, overflow:'hidden', clip:'rect(0,0,0,0)', whiteSpace:'nowrap', border:0 }} onChange={e => e.target.files?.[0] && uploadFactura(e.target.files[0])}/>
          </>
        )}
      </div>
      {preview && kind && inv.factura_document_id && <PreviewBox src={`/api/emag?docId=${encodeURIComponent(inv.factura_document_id)}&preview=1`} kind={kind}/>}
    </div>
  )
}

// „Încarcă tot”: avize + facturi amestecate, în orice ordine. Fiecare aviz e citit și pus singur în
// categoria lui (RO / BG / HU / Heyblu × început / jumătate); apoi facturile se leagă de rândul lor
// din avizul potrivit. La final: lista cu unde a ajuns fiecare fișier.
type RezultatTot = { fisier:string; ok:boolean; text:string }
function IncarcaTotZone({ firmaId, lunaId, culoare, etichete, onChange }: {
  firmaId:string; lunaId:string; culoare:string; etichete:Record<string,string>; onChange:()=>void|Promise<void>
}) {
  const [stare, setStare] = useState<string | null>(null)
  const [drag, setDrag] = useState(false)
  const [rez, setRez] = useState<RezultatTot[]>([])
  const fileRef = useRef<HTMLInputElement>(null)
  const r = rgb(culoare)

  async function incarca(lista: FileList) {
    const files = Array.from(lista)
    const out: RezultatTot[] = []
    const facturi: File[] = []
    setRez([])
    for (let i = 0; i < files.length; i++) {
      const f = files[i]
      if (!/\.pdf$/i.test(f.name) && f.type !== 'application/pdf') { facturi.push(f); continue }
      setStare(`Citesc avizele… ${i + 1}/${files.length}`)
      const fd = new FormData()
      fd.append('file', f); fd.append('firmaId', firmaId); fd.append('lunaId', lunaId); fd.append('taskKey', 'auto')
      const res = await fetch('/api/emag/aviz', { method:'POST', body:fd })
      const d = await res.json().catch(() => ({ error:'Eroare la încărcare' }))
      if (d.nuEAviz) { facturi.push(f); continue }
      const unde = etichete[d.taskKey] || d.eticheta || d.taskKey || ''
      if (d.existent) out.push({ fisier:f.name, ok:true, text:`aviz ${d.avizNumber} → ${unde} (era deja încărcat)` })
      else if (d.ok) out.push({ fisier:f.name, ok:true, text:`aviz ${d.avizNumber} → ${unde}${d.invoices?.length ? ` · ${d.invoices.length} facturi de adăugat` : ''}` })
      else out.push({ fisier:f.name, ok:false, text:d.error || 'nu s-a putut încărca' })
      setRez([...out])
    }
    // facturile, dupa ce toate avizele sunt la locul lor - cate 5 pe cerere
    for (let i = 0; i < facturi.length; i += 5) {
      setStare(`Asociez facturile… ${Math.min(i + 5, facturi.length)}/${facturi.length}`)
      const fd = new FormData()
      facturi.slice(i, i + 5).forEach(f => fd.append('files', f))
      fd.append('firmaId', firmaId); fd.append('lunaId', lunaId)
      const res = await fetch('/api/emag/aviz/factura/bulk', { method:'POST', body:fd })
      const d = await res.json().catch(() => ({ matched:[], unmatched:facturi.slice(i, i + 5).map(f => ({ fileName:f.name, reason:'Eroare la încărcare' })) }))
      for (const m of d.matched || []) out.push({ fisier:m.fileName, ok:true, text:`factura ${m.numarCautare} → ${etichete[m.taskKey] || m.taskKey}` })
      for (const u of d.unmatched || []) out.push({ fisier:u.fileName, ok:false, text:u.reason })
      setRez([...out])
    }
    setStare(null)
    await onChange()
  }

  const bune = rez.filter(x => x.ok).length
  return (
    <div style={{ marginBottom:'4px' }}>
      <div
        onClick={() => !stare && fileRef.current?.click()}
        onDragOver={e => { e.preventDefault(); setDrag(true) }}
        onDragLeave={() => setDrag(false)}
        onDrop={e => { e.preventDefault(); setDrag(false); if (!stare && e.dataTransfer.files.length) incarca(e.dataTransfer.files) }}
        style={{ border:`1.5px dashed ${drag ? culoare : `rgba(${r},.45)`}`, borderRadius:'var(--r-md)', padding:'16px', textAlign:'center', cursor: stare ? 'default' : 'pointer', background: drag ? tint(r,.06) : tint(r,.025) }}
      >
        <p style={{ fontSize:'var(--fs-sm)', fontWeight:700, color: stare ? 'var(--c-777777)' : culoare }}>
          {stare || '+ Încarcă tot — avize și facturi deodată'}
        </p>
        {!stare && <p style={{ fontSize:'var(--fs-xs)', color:'var(--c-888888)', marginTop:'4px' }}>Fiecare aviz merge singur la piața lui (RO / BG / HU) ca plata 1, 2, 3…, iar facturile se leagă de avizul lor.</p>}
      </div>
      <input ref={fileRef} type="file" multiple accept=".pdf,.jpg,.jpeg,.png" style={{ position:'absolute', width:1, height:1, padding:0, margin:-1, overflow:'hidden', clip:'rect(0,0,0,0)', whiteSpace:'nowrap', border:0 }} onChange={e => { if (e.target.files?.length) incarca(e.target.files); e.target.value = '' }}/>
      {rez.length > 0 && (
        <div style={{ marginTop:'8px', display:'flex', flexDirection:'column', gap:'3px' }}>
          <span style={{ fontSize:'var(--fs-xs)', fontWeight:700, color: bune === rez.length ? 'var(--success)' : 'var(--c-888888)' }}>
            {bune}/{rez.length} fișiere puse la locul lor{bune < rez.length ? ' — cele cu roșu trebuie verificate' : ''}
          </span>
          {rez.map((x, i) => (
            <div key={i} style={{ fontSize:'var(--fs-xs)', color: x.ok ? 'var(--c-888888)' : 'var(--danger)' }}>
              {x.ok ? '✓' : '✕'} {x.text} <span style={{ color:'var(--c-555555)' }}>· {x.fisier}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function BulkUploadZone({ documentId, firmaId, lunaId, culoare, onChange }: {
  documentId:string; firmaId:string; lunaId:string; culoare:string; onChange:()=>void|Promise<void>
}) {
  const [uploading, setUploading] = useState(false)
  const [drag, setDrag] = useState(false)
  const [result, setResult] = useState<{ matched:{fileName:string;numarCautare:string}[]; unmatched:{fileName:string;reason:string}[] } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const r = rgb(culoare)

  async function uploadBulk(files: FileList) {
    setUploading(true); setResult(null)
    const fd = new FormData()
    for (const f of Array.from(files)) fd.append('files', f)
    fd.append('documentId', documentId)
    fd.append('firmaId', firmaId)
    fd.append('lunaId', lunaId)
    const res = await fetch('/api/emag/aviz/factura/bulk', { method:'POST', body:fd })
    const d = await res.json().catch(() => ({ matched:[], unmatched:[] }))
    setResult(d)
    await onChange()
    setUploading(false)
  }

  return (
    <div style={{ marginTop:'10px' }}>
      <div
        onClick={() => fileRef.current?.click()}
        onDragOver={e => { e.preventDefault(); setDrag(true) }}
        onDragLeave={() => setDrag(false)}
        onDrop={e => { e.preventDefault(); setDrag(false); e.dataTransfer.files.length && uploadBulk(e.dataTransfer.files) }}
        style={{ border:`1.5px dashed ${drag ? culoare : 'var(--c-252525)'}`, borderRadius:'var(--r-md)', padding:'12px', textAlign:'center', cursor:'pointer', background: drag ? `${tint(r,.04)}` : 'var(--c-0d0d0d)' }}
      >
        <p style={{ fontSize:'var(--fs-xs)', color: uploading ? 'var(--c-777777)' : 'var(--c-888888)', fontWeight:600 }}>
          {uploading ? 'Se asociază facturile...' : '+ Adaugă toate facturile deodată (se asociază automat)'}
        </p>
      </div>
      <input ref={fileRef} type="file" multiple accept=".pdf,.jpg,.jpeg,.png" style={{ position:'absolute', width:1, height:1, padding:0, margin:-1, overflow:'hidden', clip:'rect(0,0,0,0)', whiteSpace:'nowrap', border:0 }} onChange={e => e.target.files?.length && uploadBulk(e.target.files)}/>
      {result && (
        <div style={{ marginTop:'8px', display:'flex', flexDirection:'column', gap:'3px' }}>
          {result.matched.length > 0 && (
            <span style={{ fontSize:'var(--fs-xs)', color:'var(--success)' }}>✓ {result.matched.length} factur{result.matched.length===1?'ă asociată':'i asociate'} automat</span>
          )}
          {result.unmatched.length > 0 && (
            <div>
              <span style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', fontWeight:600 }}>
                {result.unmatched.length} nu s-a{result.unmatched.length===1?'':'u'}u putut asocia — încarcă-le manual pe rândul potrivit:
              </span>
              {result.unmatched.map(u => (
                <div key={u.fileName} style={{ fontSize:'var(--fs-xs)', color:'var(--c-888888)', marginTop:'2px' }}>· {u.fileName}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function AvizUploadRow({ taskKey, label, descriere, data, firmaId, lunaId, culoare, onChange }: {
  taskKey:string; label:string; descriere?:string; data?:AvizData; firmaId:string; lunaId:string; culoare:string
  onChange:()=>void|Promise<void>
}) {
  // Avizul cu facturi inca nedescarcate se deschide singur, ca sa vezi imediat ce ai de descarcat pe fiecare
  // (dupa ce incarci 3-4 avize deodata, fiecare se deschide cu facturile lui). Se auto-deschide o singura data,
  // ca sa nu lupte cu inchiderea manuala.
  const facturiDeDescarcat = !!data?.documentId && (data?.invoices || []).some(inv => !inv.factura_document_id)
  const [open, setOpen] = useState(facturiDeDescarcat)
  const autoDeschis = useRef(facturiDeDescarcat)
  useEffect(() => { if (facturiDeDescarcat && !autoDeschis.current) { setOpen(true); autoDeschis.current = true } }, [facturiDeDescarcat])
  const [uploading, setUploading] = useState(false)
  const [drag, setDrag] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const r = rgb(culoare)
  const currency = avizCurrency(taskKey)
  const avizTotal = data?.invoices.reduce((sum, inv) => sum + (Number(inv.valoare) || 0), 0) || 0
  const hasAviz = !!data?.documentId
  const orphanInvoices = data?.orphanInvoices || []
  // numarul unui aviz eMAG arata ca „2027-4100090739” (AAAA-41……); daca are alt format (ex. C-MKTP-…,
  // N/A), PDF-ul e de fapt o factura pusa din greseala la avize -> o semnalam ca sa poata fi stearsa.
  const pareFactura = hasAviz && !!data?.avizNumber && !/\d{4}-41\d{8}/.test(data.avizNumber)

  // accepta si mai multe fisiere deodata (eMAG plateste de 3-4 ori pe luna): se incarca pe rand, toate pe aceeasi piata
  async function upload(files: FileList | File[]) {
    const lista = Array.from(files).filter(Boolean)
    if (!lista.length) return
    setUploading(true); setError('')
    const erori: string[] = []
    for (const file of lista) {
      const fd = new FormData()
      fd.append('file', file)
      fd.append('firmaId', firmaId)
      fd.append('lunaId', lunaId)
      fd.append('taskKey', taskKey)
      const res = await fetch('/api/emag/aviz', { method:'POST', body:fd })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) erori.push(lista.length > 1 ? `${file.name}: ${d.error || 'eroare'}` : (d.error || 'Eroare la procesarea avizului'))
    }
    setError(erori.join(' · '))
    await onChange()
    setUploading(false)
  }

  async function removeAviz() {
    if (!data?.documentId || !confirm('Ștergi avizul și facturile extrase din el?')) return
    const res = await fetch(`/api/emag/aviz?id=${encodeURIComponent(data.documentId)}`, { method:'DELETE' })
    if (res.ok) await onChange()
  }
  async function removeOrphan(id: string) {
    if (!confirm('Ștergi factura?')) return
    const res = await fetch(`/api/emag?id=${encodeURIComponent(id)}`, { method:'DELETE' })
    if (res.ok) await onChange()
  }

  async function renameAvizNumber(numar_document: string) {
    if (!data?.documentId || !numar_document.trim() || numar_document === data.avizNumber) return
    await fetch('/api/documente/rename', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:data.documentId, numar_document }) })
    await onChange()
  }
  async function renameAvizFisier(fisier_nume: string) {
    if (!data?.documentId || !fisier_nume.trim() || fisier_nume === data.fisierNume) return
    await fetch('/api/documente/rename', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:data.documentId, fisier_nume }) })
    await onChange()
  }

  return (
    <div style={{ background:'var(--c-111111)', border:`1px solid ${open ? `${tint(r,.25)}` : 'var(--c-1e1e1e)'}`, borderRadius:'var(--r-md)', overflow:'hidden', transition:'border-color .2s' }}>
      <button onClick={() => setOpen(v => !v)} style={{ width:'100%', display:'flex', alignItems:'center', gap:'12px', padding:'14px 18px', background:'transparent', border:'none', cursor:'pointer', textAlign:'left' }}>
        <div style={{ width:'8px', height:'8px', borderRadius:'50%', flexShrink:0, background: pareFactura ? 'var(--danger)' : hasAviz ? 'var(--success)' : orphanInvoices.length ? 'var(--accent)' : 'var(--c-2a2a2a)' }}/>
        <div style={{ flex:1, minWidth:0 }}>
          <div style={{ fontSize:'var(--fs-md)', fontWeight:600, color:'var(--c-e0e0e0)' }}>{label}</div>
          {pareFactura
            ? <div style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', marginTop:'2px', fontWeight:600 }}>⚠ Pare o factură ({data!.avizNumber}), nu un aviz — șterge-l cu ✕ și pune-l la „+ Factură"</div>
            : descriere && <div style={{ fontSize:'var(--fs-xs)', color:'var(--c-777777)', marginTop:'2px' }}>{descriere}</div>}
        </div>
        {/* totalul incasat din aviz (randul Total); facturile retinute din el, separat - la Heyblu nu sunt facturi */}
        {hasAviz && <span style={{ fontSize:'var(--fs-xs)', fontWeight:600, color:'var(--success)', flexShrink:0, textAlign:'right' }}>
          {data!.sumaAviz != null && <>{moneyCurrency(data!.sumaAviz, currency)} încasat · </>}
          {data!.invoices.length ? <>{data!.invoices.length} factur{data!.invoices.length===1?'ă':'i'} ({moneyCurrency(avizTotal, currency)})</> : 'fără facturi'}
        </span>}
        {!hasAviz && orphanInvoices.length > 0 && <span style={{ fontSize:'var(--fs-xs)', fontWeight:600, color:'var(--accent)', flexShrink:0 }}>{orphanInvoices.length} factur{orphanInvoices.length===1?'ă':'i'} fără aviz</span>}
        <svg width="14" height="14" fill="none" stroke="var(--c-555555)" strokeWidth="2" viewBox="0 0 24 24" style={{ flexShrink:0, transform: open ? 'rotate(180deg)' : 'none', transition:'transform .2s' }}>
          <path d="M6 9l6 6 6-6"/>
        </svg>
      </button>

      {open && (
        <div style={{ padding:'0 18px 16px', borderTop:'1px solid var(--c-1a1a1a)' }}>
          {hasAviz ? (
            <div style={{ padding:'12px 0 4px' }}>
              <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'8px', gap:'12px' }}>
                <div style={{ display:'flex', alignItems:'center', gap:'6px', flex:1, minWidth:0 }}>
                  <span style={{ fontSize:'var(--fs-xs)', color:'var(--c-888888)', flexShrink:0 }}>Aviz</span>
                  <input
                    defaultValue={data.avizNumber}
                    onBlur={e => renameAvizNumber(e.target.value.trim())}
                    placeholder="nr. aviz"
                    size={Math.max(8, String(data.avizNumber || '').length + 2)}
                    style={{ width:'auto', fontSize:'var(--fs-xs)', fontWeight:600, color:'var(--c-cccccc)', background:'transparent', border:'none', outline:'none', padding:0 }}
                  />
                  <input
                    defaultValue={data.fisierNume}
                    onBlur={e => renameAvizFisier(e.target.value.trim())}
                    style={{ flex:1, minWidth:0, fontSize:'var(--fs-xs)', color:'var(--c-888888)', background:'transparent', border:'none', outline:'none', padding:0 }}
                  />
                </div>
                <div style={{ display:'flex', gap:'12px', alignItems:'center', flexShrink:0 }}>
                  <button onClick={() => deschideDocument(`/api/emag?docId=${encodeURIComponent(data!.documentId!)}`)} style={{ fontSize:'var(--fs-xs)', fontWeight:600, color: preview ? 'var(--c-dddddd)' : 'var(--accent)', background:'transparent', border:'none', cursor:'pointer' }}>{preview ? 'Ascunde' : 'Vezi aviz'}</button>
                  <a href={`/api/emag/aviz/pdf?documentId=${encodeURIComponent(data!.documentId!)}`} style={{ fontSize:'var(--fs-xs)', fontWeight:600, color:'var(--accent)' }}>↓ PDF (aviz + facturi)</a>
                  <button onClick={removeAviz} style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', background:'transparent', border:'none', cursor:'pointer' }}>✕</button>
                </div>
              </div>
              {preview && <PreviewBox src={`/api/emag?docId=${encodeURIComponent(data!.documentId!)}&preview=1`} kind="pdf"/>}
              {data.invoices.length === 0 ? (
                <p style={{ fontSize:'var(--fs-sm)', color:'var(--c-666666)' }}>{data.sumaAviz != null ? `Fără facturi în aviz — doar încasarea de ${moneyCurrency(data.sumaAviz, currency)}.` : 'Nicio factură detectată în aviz.'}</p>
              ) : (
                <div style={{ display:'flex', flexDirection:'column', gap:'5px' }}>
                  {data.invoices.map(inv => (
                    <FacturaRow key={inv.id} inv={inv} firmaId={firmaId} lunaId={lunaId} culoare={culoare} currency={currency} onChange={onChange}/>
                  ))}
                </div>
              )}
              {data.invoices.some(inv => !inv.factura_document_id) && (
                <BulkUploadZone documentId={data!.documentId!} firmaId={firmaId} lunaId={lunaId} culoare={culoare} onChange={onChange}/>
              )}
              {orphanInvoices.length > 0 && (
                <div style={{ marginTop:'10px', padding:'9px 10px', border:'1px solid var(--accent)', borderRadius:'var(--r-md)', background:'light-dark(rgba(245,124,0,.16), rgba(245,158,11,.08))' }}>
                  <div style={{ fontSize:'var(--fs-xs)', fontWeight:700, color:'var(--accent)', marginBottom:'5px' }}>Facturi existente fără legătură cu avizul</div>
                  {orphanInvoices.map(inv => (
                    <div key={inv.id} style={{ display:'flex', alignItems:'center', gap:'8px', fontSize:'var(--fs-xs)', color:'var(--c-888888)', padding:'3px 0' }}>
                      <span style={{ flex:1, minWidth:0, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{inv.numar_document || inv.fisier_nume}</span>
                      <VeziButon url={`/api/emag?docId=${encodeURIComponent(inv.id)}`} />
                      <a href={`/api/emag?docId=${encodeURIComponent(inv.id)}`} style={{ color:'var(--accent)', textDecoration:'none' }}>↓</a>
                      <button onClick={() => removeOrphan(inv.id)} title="Șterge factura" style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', background:'transparent', border:'none', cursor:'pointer', padding:0 }}>✕</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div style={{ paddingTop:'12px' }}>
              {orphanInvoices.length > 0 && (
                <div style={{ marginBottom:'10px', padding:'9px 10px', border:'1px solid var(--accent)', borderRadius:'var(--r-md)', background:'light-dark(rgba(245,124,0,.16), rgba(245,158,11,.08))' }}>
                  <div style={{ fontSize:'var(--fs-xs)', fontWeight:700, color:'var(--accent)', marginBottom:'5px' }}>Există facturi de comision, dar lipsește avizul/fisa de plată.</div>
                  {orphanInvoices.map(inv => (
                    <div key={inv.id} style={{ display:'flex', alignItems:'center', gap:'8px', fontSize:'var(--fs-xs)', color:'var(--c-888888)', padding:'3px 0' }}>
                      <span style={{ flex:1, minWidth:0, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{inv.numar_document || inv.fisier_nume}</span>
                      <VeziButon url={`/api/emag?docId=${encodeURIComponent(inv.id)}`} />
                      <a href={`/api/emag?docId=${encodeURIComponent(inv.id)}`} style={{ color:'var(--accent)', textDecoration:'none' }}>↓</a>
                      <button onClick={() => removeOrphan(inv.id)} title="Șterge factura" style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', background:'transparent', border:'none', cursor:'pointer', padding:0 }}>✕</button>
                    </div>
                  ))}
                </div>
              )}
              <div
                onClick={() => fileRef.current?.click()}
                onDragOver={e => { e.preventDefault(); setDrag(true) }}
                onDragLeave={() => setDrag(false)}
                onDrop={e => { e.preventDefault(); setDrag(false); e.dataTransfer.files.length && upload(e.dataTransfer.files) }}
                style={{ border:`1.5px dashed ${drag ? culoare : 'var(--c-252525)'}`, borderRadius:'var(--r-md)', padding:'14px', textAlign:'center', cursor:'pointer', background: drag ? `${tint(r,.04)}` : 'var(--c-0d0d0d)' }}
              >
                <p style={{ fontSize:'var(--fs-sm)', color: uploading ? 'var(--c-777777)' : 'var(--c-888888)', fontWeight:600 }}>
                  {uploading ? 'Se procesează avizele...' : orphanInvoices.length ? '+ Adaugă avizul lipsă (se leagă automat)' : '+ Adaugă avize PDF (poți pune mai multe deodată)'}
                </p>
              </div>
            </div>
          )}
          <input ref={fileRef} type="file" multiple accept=".pdf,application/pdf" style={{ position:'absolute', width:1, height:1, padding:0, margin:-1, overflow:'hidden', clip:'rect(0,0,0,0)', whiteSpace:'nowrap', border:0 }} onChange={e => e.target.files?.length && upload(e.target.files)}/>
          {error && <p style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', marginTop:'6px' }}>{error}</p>}
        </div>
      )}
    </div>
  )
}

// Dropzone mereu vizibil sub avizele unei piete: adauga 1 SAU mai multe avize deodata (eMAG plateste de
// 3-4 ori pe luna). Fiecare fisier se incarca pe aceeasi piata si apare ca o plata separata (plata 1, 2, 3…),
// cu facturile lui; randurile cu facturi de descarcat se deschid singure.
function AvizMultiAdd({ taskKey, firmaId, lunaId, culoare, onChange }: {
  taskKey:string; firmaId:string; lunaId:string; culoare:string; onChange:()=>void|Promise<void>
}) {
  const [uploading, setUploading] = useState(false)
  const [drag, setDrag] = useState(false)
  const [error, setError] = useState('')
  const [progres, setProgres] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const r = rgb(culoare)
  async function adauga(files: FileList | File[]) {
    const lista = Array.from(files).filter(Boolean)
    if (!lista.length) return
    setUploading(true); setError('')
    const erori: string[] = []
    for (let i = 0; i < lista.length; i++) {
      if (lista.length > 1) setProgres(`Se încarcă ${i + 1}/${lista.length}…`)
      const fd = new FormData()
      fd.append('file', lista[i]); fd.append('firmaId', firmaId); fd.append('lunaId', lunaId); fd.append('taskKey', taskKey)
      const res = await fetch('/api/emag/aviz', { method:'POST', body:fd })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) erori.push(lista.length > 1 ? `${lista[i].name}: ${d.error || 'eroare'}` : (d.error || 'Eroare la procesarea avizului'))
    }
    setProgres(''); setError(erori.join(' · '))
    await onChange()
    setUploading(false)
  }
  return (
    <div>
      <div
        onClick={() => { if (!uploading) fileRef.current?.click() }}
        onDragOver={e => { e.preventDefault(); setDrag(true) }}
        onDragLeave={() => setDrag(false)}
        onDrop={e => { e.preventDefault(); setDrag(false); if (!uploading && e.dataTransfer.files.length) adauga(e.dataTransfer.files) }}
        style={{ border:`1.5px dashed ${drag ? culoare : 'var(--c-222222)'}`, borderRadius:'var(--r-md)', padding:'10px', textAlign:'center', cursor: uploading ? 'default' : 'pointer', background: drag ? `${tint(r,.04)}` : 'transparent' }}
      >
        <p style={{ fontSize:'var(--fs-xs)', color: uploading ? 'var(--c-777777)' : 'var(--c-888888)', fontWeight:600 }}>
          {uploading ? (progres || 'Se procesează avizele…') : '+ Adaugă avize (poți pune mai multe deodată)'}
        </p>
      </div>
      <input ref={fileRef} type="file" multiple accept=".pdf,application/pdf" style={{ position:'absolute', width:1, height:1, padding:0, margin:-1, overflow:'hidden', clip:'rect(0,0,0,0)', whiteSpace:'nowrap', border:0 }} onChange={e => { if (e.target.files?.length) adauga(e.target.files); e.target.value = '' }}/>
      {error && <p style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', marginTop:'6px' }}>{error}</p>}
    </div>
  )
}

export default function EmagModule({ firma, lunaId, tasks, checklistItems }: Props) {
  const [summary, setSummary] = useState<EmagSummary|null>(null)
  const [docs, setDocs] = useState<EmagDoc[]>([])
  const [avizData, setAvizData] = useState<Record<string, AvizData>>({})
  const [moduleTasks, setModuleTasks] = useState<TaskItem[]>(tasks)
  const [file, setFile] = useState<File|null>(null)
  const [drag, setDrag] = useState(false)
  const [amount, setAmount] = useState('')
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pdfBusy, setPdfBusy] = useState(false)
  const [previewIds, setPreviewIds] = useState<Set<string>>(new Set())
  const fileRef = useRef<HTMLInputElement>(null)
  const taskStatusRef = useRef<Record<string, boolean>>({})
  const r = rgb(firma.culoare)
  const INP: React.CSSProperties = { fontSize:'var(--fs-sm)', background:'var(--c-0f0f0f)', border:'1px solid var(--c-2a2a2a)', borderRadius:'var(--r-md)', padding:'9px 12px', color:'var(--c-bbbbbb)', outline:'none', width:'100%' }

  useEffect(() => { setModuleTasks(tasks) }, [tasks])
  useEffect(() => {
    taskStatusRef.current = Object.fromEntries(moduleTasks.map(t => [t.key, t.completat]))
  }, [moduleTasks])

  function togglePreview(id: string) {
    // Vezi -> vizualizatorul pop-up global (rapid, direct din storage)
    deschideDocument(`/api/emag?docId=${encodeURIComponent(id)}`)
  }

  const load = useCallback(async () => {
    const res = await fetch(`/api/emag?lunaId=${encodeURIComponent(lunaId)}`)
    const data = await res.json().catch(() => ({}))
    if (res.ok) { setDocs(data.documents || []); setSummary(data.summary || null) }
  }, [lunaId])

  const setTaskCompleted = useCallback((taskKey: string, completat: boolean) => {
    if (!tasks.some(t => t.key === taskKey)) return
    if (taskStatusRef.current[taskKey] === completat) return

    taskStatusRef.current = { ...taskStatusRef.current, [taskKey]: completat }
    setModuleTasks(prev => prev.map(t => t.key === taskKey ? { ...t, completat } : t))

    fetch('/api/tasks/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lunaId, taskKey, completat }),
    }).then(res => {
      if (res.ok) { anuntaSarciniSchimbate(); return }
      taskStatusRef.current = { ...taskStatusRef.current, [taskKey]: !completat }
      setModuleTasks(prev => prev.map(t => t.key === taskKey ? { ...t, completat: !completat } : t))
    }).catch(() => {
      taskStatusRef.current = { ...taskStatusRef.current, [taskKey]: !completat }
      setModuleTasks(prev => prev.map(t => t.key === taskKey ? { ...t, completat: !completat } : t))
    })
  }, [lunaId, tasks])

  const syncEmagTasks = useCallback((data: Record<string, AvizData>) => {
    for (const task of tasks) {
      if (task.key.startsWith('emag.aviz_')) setTaskCompleted(task.key, !!data[task.key]?.documentId)
    }

    for (const market of ['ro', 'bg', 'hu']) {
      const avize = Object.entries(data)
        .filter(([key]) => key.startsWith(`emag.aviz_${market}_`))
        .map(([, value]) => value)
        .filter(value => !!value.documentId)
      const invoices = avize.flatMap(aviz => aviz.invoices || [])
      const hasInvoices = invoices.length > 0
      const allInvoicesAttached = hasInvoices && invoices.every(inv => !!inv.factura_document_id)
      setTaskCompleted(`emag.facturi_${market}`, allInvoicesAttached)
    }
  }, [setTaskCompleted, tasks])

  const loadAvize = useCallback(async () => {
    const res = await fetch(`/api/emag/aviz?lunaId=${encodeURIComponent(lunaId)}`)
    const data = await res.json().catch(() => ({}))
    if (res.ok) {
      setAvizData(data)
      syncEmagTasks(data)
    }
  }, [lunaId, syncEmagTasks])

  useEffect(() => { load(); loadAvize() }, [load, loadAvize])

  async function addDoc() {
    if (!file) return
    setBusy(true); setError('')
    const fd = new FormData()
    fd.append('file', file)
    fd.append('firmaId', firma.id)
    fd.append('lunaId', lunaId)
    fd.append('category', 'automat')
    fd.append('effect', 'automat')
    fd.append('amount', amount)
    fd.append('invoiceNumber', invoiceNumber)
    fd.append('date', date)
    const res = await fetch('/api/emag', { method:'POST', body:fd })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) setError(data.error || 'Importul nu a reușit')
    else { setFile(null); setAmount(''); setInvoiceNumber(''); await load() }
    setBusy(false)
  }

  async function removeDoc(id: string) {
    if (!confirm('Ștergi factura?')) return
    const res = await fetch(`/api/emag?id=${encodeURIComponent(id)}`, { method:'DELETE' })
    if (res.ok) await load()
  }

  async function renameDoc(id: string, fisier_nume: string) {
    if (!fisier_nume.trim()) return
    setDocs(prev => prev.map(d => d.id === id ? { ...d, fisier_nume } : d))
    await fetch('/api/documente/rename', { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id, fisier_nume }) })
  }

  async function savePdf() {
    setPdfBusy(true)
    const res = await fetch('/api/export/pdf', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ lunaId, title:`Facturi_eMAG_Dante_${firma.nume}`, scope:{ section:'emag-calcul' } }) })
    if (res.ok) { const b=await res.blob(); const u=URL.createObjectURL(b); const a=document.createElement('a'); a.href=u; a.download=`Facturi_eMAG_Dante_${firma.nume}.pdf`; a.click(); URL.revokeObjectURL(u) }
    setPdfBusy(false)
  }

  const sortedItems = [...checklistItems].sort((a, b) => (a.checklist_templates?.ordine||0) - (b.checklist_templates?.ordine||0))
  return (
    <div style={{ display:'flex', flexDirection:'column', gap:'20px' }}>

      {/* Task-uri bifabile */}
      <TaskSection tasks={moduleTasks} lunaId={lunaId} culoare={firma.culoare} onItemsChange={setModuleTasks}/>

      {/* Concluzia eMAG: vanzari -> retineri -> incasat -> costuri separate -> rezultat */}
      <ConcluzieEmag lunaId={lunaId} />

      {/* Avize de plată — încarcă PDF-ul, AI-ul extrage facturile de căutat + copy */}
      <div style={{ display:'flex', flexDirection:'column', gap:'8px' }}>
        <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'2px' }}>
          <span style={{ fontSize:'var(--fs-xs)', fontWeight:700, color:'var(--c-666666)', textTransform:'uppercase', letterSpacing:'.1em' }}>
            Avize de plată
          </span>
          <button onClick={savePdf} disabled={pdfBusy} style={{ fontSize:'var(--fs-xs)', fontWeight:600, padding:'5px 13px', borderRadius:'var(--r-sm)', border:'1px solid var(--accent)', background:'transparent', color:'var(--accent)', cursor:'pointer', opacity:pdfBusy?.6:1 }}>
            {pdfBusy ? 'Se generează...' : 'Descarcă tot'}
          </button>
        </div>
        <IncarcaTotZone firmaId={firma.id} lunaId={lunaId} culoare={firma.culoare}
          etichete={Object.fromEntries(moduleTasks.filter(t => t.key.startsWith('emag.aviz_')).map(t => [t.key, t.label.replace(/^Avize? plată |^Notificare plată /, '')]))}
          onChange={loadAvize}/>
        {moduleTasks.filter(t => t.key.startsWith('emag.aviz_')).map(t => {
          // eMAG plateste de 3-4 ori pe luna: avizele se stivuiesc pe piata ca „cheie#2”, „cheie#3”... (vezi GET /api/emag/aviz)
          const extra = Object.keys(avizData).filter(k => k.startsWith(`${t.key}#`)).sort((a, b) => Number(a.split('#')[1]) - Number(b.split('#')[1]))
          return (
            <Fragment key={t.key}>
              <AvizUploadRow taskKey={t.key} label={extra.length ? `${t.label} · plata 1` : t.label} descriere={t.descriere} data={avizData[t.key]} firmaId={firma.id} lunaId={lunaId} culoare={firma.culoare} onChange={loadAvize}/>
              {extra.map(k => (
                <AvizUploadRow key={k} taskKey={t.key} label={`${t.label} · plata ${k.split('#')[1]}`} descriere={`Aviz ${avizData[k]?.avizNumber || ''} — încă o plată eMAG din această lună`} data={avizData[k]} firmaId={firma.id} lunaId={lunaId} culoare={firma.culoare} onChange={loadAvize}/>
              ))}
              <AvizMultiAdd taskKey={t.key} firmaId={firma.id} lunaId={lunaId} culoare={firma.culoare} onChange={loadAvize}/>
            </Fragment>
          )
        })}
      </div>

      {/* Borderourile eMAG (DP cash/card, DC, extras de cont): data pentru eCap, descarcabile, verificate cu avizele */}
      <BorderouriEmag firmaId={firma.id} lunaId={lunaId} culoare={firma.culoare} versiuneAvize={Object.values(avizData).filter(a => a.documentId).length}/>

      {/* Avize de plată din sistemul vechi (cu documente deja încărcate) */}
      {sortedItems.length > 0 && (
        <div style={{ display:'flex', flexDirection:'column', gap:'8px' }}>
          <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'2px' }}>
            <span style={{ fontSize:'var(--fs-xs)', fontWeight:700, color:'var(--c-666666)', textTransform:'uppercase', letterSpacing:'.1em' }}>
              Avize de plată
            </span>
            <button onClick={savePdf} disabled={pdfBusy} style={{ fontSize:'var(--fs-xs)', fontWeight:600, padding:'5px 13px', borderRadius:'var(--r-sm)', border:'1px solid var(--accent)', background:'transparent', color:'var(--accent)', cursor:'pointer', opacity:pdfBusy?.6:1 }}>
              {pdfBusy ? 'Se generează...' : 'Salvează PDF'}
            </button>
          </div>
          {sortedItems.map(item => (
            <AvizRow key={item.id} item={item} lunaId={lunaId} firmaId={firma.id} culoare={firma.culoare}/>
          ))}
        </div>
      )}

      {/* Facturi Dante International */}
      <div style={{ background:'var(--c-111111)', border:'1px solid var(--c-1e1e1e)', borderRadius:'var(--r-lg)', overflow:'hidden' }}>
        <div style={{ padding:'16px 20px', borderBottom:'1px solid var(--c-1a1a1a)' }}>
          <div style={{ fontSize:'var(--fs-md)', fontWeight:600, color:'var(--c-e0e0e0)' }}>Facturi Dante International</div>
          <div style={{ fontSize:'var(--fs-sm)', color:'var(--c-888888)', marginTop:'2px' }}>
            {docs.length > 0
              ? `${docs.length} facturi · cost net ${money(summary?.emagNetCost || 0)} RON`
              : 'Adaugă facturi Dante prin PDF'}
          </div>
        </div>

        <div style={{ padding:'16px 20px' }}>
          {docs.map(doc => {
            const kind = isPreviewable(undefined, doc.fisier_nume)
            const open = previewIds.has(doc.id)
            return (
              <div key={doc.id}>
                <div style={{ display:'flex', alignItems:'center', gap:'8px', padding:'8px 10px', marginBottom:'5px', background:'var(--c-161616)', borderRadius:'var(--r-md)' }}>
                  <strong style={{ flexShrink:0, fontSize:'var(--fs-sm)', color: doc.effect==='reducere' ? 'var(--success)' : 'var(--danger)' }}>
                    {doc.effect==='reducere' ? '−' : '+'}{money(doc.amount)} RON
                  </strong>
                  <input
                    defaultValue={doc.fisier_nume}
                    onBlur={e => renameDoc(doc.id, e.target.value.trim())}
                    style={{ flex:1, minWidth:0, fontSize:'var(--fs-sm)', color:'var(--c-cccccc)', background:'transparent', border:'none', outline:'none', padding:0 }}
                  />
                  {kind && <button onClick={() => togglePreview(doc.id)} style={{ fontSize:'var(--fs-xs)', fontWeight:600, color: open ? 'var(--c-dddddd)' : 'var(--accent)', background:'transparent', border:'none', cursor:'pointer' }}>{open ? 'Ascunde' : 'Vezi'}</button>}
                  <a href={`/api/emag?docId=${encodeURIComponent(doc.id)}`} style={{ fontSize:'var(--fs-xs)', color:'var(--accent)' }}>↓</a>
                  <button onClick={() => removeDoc(doc.id)} style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', background:'transparent', border:'none', cursor:'pointer' }}>✕</button>
                </div>
                {open && kind && <PreviewBox src={`/api/emag?docId=${encodeURIComponent(doc.id)}&preview=1`} kind={kind}/>}
              </div>
            )
          })}

          <div
            onClick={() => fileRef.current?.click()}
            onDragOver={e => { e.preventDefault(); setDrag(true) }}
            onDragLeave={() => setDrag(false)}
            onDrop={e => { e.preventDefault(); setDrag(false); e.dataTransfer.files[0] && setFile(e.dataTransfer.files[0]) }}
            style={{ border:`1.5px dashed ${drag ? firma.culoare : 'var(--c-252525)'}`, borderRadius:'var(--r-md)', padding:'14px', textAlign:'center', cursor:'pointer', background: drag ? `${tint(r,.04)}` : 'var(--c-0d0d0d)', marginTop: docs.length > 0 ? '10px' : '0' }}
          >
            <p style={{ fontSize:'var(--fs-sm)', color: file ? 'var(--c-cccccc)' : 'var(--c-888888)', fontWeight:600 }}>
              {file ? file.name : '+ Adaugă PDF factură Dante'}
            </p>
          </div>
          <input ref={fileRef} type="file" accept=".pdf,application/pdf" style={{ position:'absolute', width:1, height:1, padding:0, margin:-1, overflow:'hidden', clip:'rect(0,0,0,0)', whiteSpace:'nowrap', border:0 }} onChange={e => e.target.files?.[0] && setFile(e.target.files[0])}/>

          <div className="stack-mobile" style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'8px', marginTop:'8px' }}>
            <input type="number" value={amount} onChange={e=>setAmount(e.target.value)} placeholder="Suma RON (opțional, se detectează automat)" style={INP}/>
            <input value={invoiceNumber} onChange={e=>setInvoiceNumber(e.target.value)} placeholder="Nr. factură (opțional)" style={INP}/>
          </div>
          <button onClick={addDoc} disabled={busy || !file} style={{ marginTop:'8px', width:'100%', padding:'9px', borderRadius:'var(--r-md)', border:'none', background: busy || !file ? 'var(--c-1a1a1a)' : firma.culoare, color: busy || !file ? 'var(--c-555555)' : 'var(--c-ffffff)', fontSize:'var(--fs-sm)', fontWeight:600, cursor: busy || !file ? 'not-allowed' : 'pointer' }}>
            {busy ? 'Se importă...' : '+ Adaugă factură'}
          </button>
          {error && <p style={{ fontSize:'var(--fs-xs)', color:'var(--danger)', marginTop:'8px' }}>{error}</p>}
        </div>
      </div>
    </div>
  )
}
