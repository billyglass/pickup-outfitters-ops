import { useEffect, useState } from 'react'
import { store } from '../lib/store.js'
import { useCollapsed, CollapseButton } from './CollapsibleCard.jsx'

// Photo gallery on a product/service record (shared catalog). Files live
// in the private 'product-photos' Storage bucket and are shown via 1-hour
// signed URLs — the bucket is never public. Only the uploader or an Admin may delete a
// photo (migration 035); everyone active can view and upload.
// Mirrors CustomerPhotos.jsx.
export default function ProductPhotos({ productId, userId, isAdmin }) {
  const [photos, setPhotos] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [caption, setCaption] = useState('')
  const [uploading, setUploading] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  // Minimize (Nov 27): header stays, the gallery hides with CSS — never
  // unmounted, so an in-progress upload is not lost.
  const { collapsed, toggle } = useCollapsed(userId, 'product-photos')

  async function load() {
    if (!store.configured) { setLoading(false); return }
    setLoading(true)
    setError('')
    try {
      setPhotos(await store.listProductPhotos(productId))
    } catch (err) {
      setError(err.message || 'Could not load photos.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [productId]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!store.configured) {
    return (
      <div className="card">
        <h3 style={{ marginTop: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>Photos (0)</span>
          <CollapseButton collapsed={collapsed} onToggle={toggle} label="Product photos" />
        </h3>
        <div className="collapse-body" style={collapsed ? { display: 'none' } : undefined}>
        <p className="muted">Photos are available when connected to the live database.</p>
        </div>
      </div>
    )
  }

  async function onFiles(e) {
    const files = [...(e.target.files || [])]
    e.target.value = ''
    if (!files.length) return
    setError('')
    setUploading(true)
    try {
      for (const f of files) {
        const saved = await store.uploadProductPhoto(productId, f, caption, userId)
        setPhotos((ps) => [saved, ...ps])
      }
      setCaption('')
    } catch (err) {
      setError(err.message || 'Upload failed.')
    } finally {
      setUploading(false)
    }
  }

  async function remove(photo) {
    setError('')
    try {
      const result = await store.deleteProductPhoto(photo)
      setPhotos((ps) => ps.filter((p) => p.id !== photo.id))
      if (result?.cleanupWarning) setError(result.cleanupWarning)
      setConfirmDeleteId(null)
    } catch (err) {
      setError(err.message || 'Delete failed.')
    }
  }

  return (
    <div className="card">
      <h3 style={{ marginTop: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span>Photos ({photos.length})</span>
        <CollapseButton collapsed={collapsed} onToggle={toggle} label="Product photos" />
      </h3>
      <div className="collapse-body" style={collapsed ? { display: 'none' } : undefined}>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <div>
          <label>Caption (optional — applies to this upload)</label>
          <input value={caption} onChange={(e) => setCaption(e.target.value)} placeholder="e.g. Installed on a 2025 F-250…" />
        </div>
        <div>
          <label>Upload photos</label>
          <input type="file" accept="image/*" multiple disabled={uploading} onChange={onFiles} />
        </div>
      </div>
      <p className="muted small">Images only, up to 5 MB each. Click a photo to open the full image in a new tab.</p>
      {uploading && <p className="muted">Uploading…</p>}
      {error && <div className="error">{error}</div>}
      {loading ? (
        <p className="muted">Loading photos…</p>
      ) : photos.length === 0 ? (
        <p className="muted">No photos yet — upload the first one above.</p>
      ) : (
        <div className="photo-grid">
          {photos.map((p) => (
            <div key={p.id} className="photo-item">
              <a href={p.signedUrl || '#'} target="_blank" rel="noreferrer">
                {p.signedUrl
                  ? <img src={p.signedUrl} alt={p.caption || p.file_name || 'Product photo'} />
                  : <div className="photo-missing">Preview unavailable</div>}
              </a>
              {p.caption && <div className="photo-caption">{p.caption}</div>}
              <div className="photo-actions">
                {(isAdmin || (p.created_by && p.created_by === userId)) && (confirmDeleteId === p.id ? (
                  <span>
                    Delete this photo?{' '}
                    <button className="btn danger small" type="button" onClick={() => remove(p)}>Yes, delete</button>{' '}
                    <button className="btn secondary small" type="button" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                  </span>
                ) : (
                  <button className="btn secondary small" type="button" onClick={() => setConfirmDeleteId(p.id)}>Delete</button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
      </div>
    </div>
  )
}
