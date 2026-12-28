import React, { useState, useRef, useEffect, useCallback } from 'react';
import { extractReferenceParams } from '../engine/ReferenceExtractor';
import {
  insertReferenceCase,
  getAllReferenceCases,
  deleteReferenceCase,
  uploadSTLFile,
  getSTLPublicUrl,
  type ReferenceCase,
} from '../lib/supabaseClient';

const ADMIN_PIN = 'Cad97lab';

interface AdminPanelProps {
  onClose: () => void;
}

type AdminView = 'pin' | 'main';

export default function AdminPanel({ onClose }: AdminPanelProps) {
  const [view, setView] = useState<AdminView>('pin');
  const [pin, setPin] = useState('');
  const [pinError, setPinError] = useState('');

  // Upload state
  const [upperFile, setUpperFile] = useState<File | null>(null);
  const [lowerFile, setLowerFile] = useState<File | null>(null);
  const [caseName, setCaseName] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState('');
  const [uploadError, setUploadError] = useState('');

  // Cases list state
  const [cases, setCases] = useState<ReferenceCase[]>([]);
  const [loadingCases, setLoadingCases] = useState(false);

  const upperRef = useRef<HTMLInputElement>(null);
  const lowerRef = useRef<HTMLInputElement>(null);

  const loadCases = useCallback(async () => {
    setLoadingCases(true);
    try {
      const data = await getAllReferenceCases();
      setCases(data);
    } catch (e) {
      console.error('Error cargando casos:', e);
    } finally {
      setLoadingCases(false);
    }
  }, []);

  useEffect(() => {
    if (view === 'main') loadCases();
  }, [view, loadCases]);

  // ── PIN gate ──────────────────────────────────────────────────────────────

  const handlePinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (pin === ADMIN_PIN) {
      setView('main');
      setPinError('');
    } else {
      setPinError('Contraseña incorrecta');
      setPin('');
    }
  };

  // ── File handlers ─────────────────────────────────────────────────────────

  const handleFileDrop = (
    e: React.DragEvent<HTMLDivElement>,
    setter: (f: File) => void
  ) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file?.name.toLowerCase().endsWith('.stl')) setter(file);
  };

  const prevent = (e: React.DragEvent) => { e.preventDefault(); e.stopPropagation(); };

  // ── Upload & extract ──────────────────────────────────────────────────────

  const handleExtractAndRegister = async () => {
    if (!upperFile || !lowerFile || !caseName.trim()) return;
    setUploading(true);
    setUploadError('');
    setUploadStatus('Iniciando extracción...');
    try {
      const trimmedName = caseName.trim();
      const params = await extractReferenceParams(
        upperFile,
        lowerFile,
        trimmedName,
        (msg) => setUploadStatus(msg)
      );

      const folderId = `${Date.now()}_${trimmedName
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 60) || 'case'}`;

      const upperMB = (upperFile.size / (1024 * 1024)).toFixed(1);
      setUploadStatus(`Subiendo STL superior (${upperMB} MB) a Storage...`);
      const upperUpload = await uploadSTLFile(upperFile, trimmedName, 'upper', folderId);

      const lowerMB = (lowerFile.size / (1024 * 1024)).toFixed(1);
      setUploadStatus(`Subiendo STL inferior (${lowerMB} MB) a Storage...`);
      const lowerUpload = await uploadSTLFile(lowerFile, trimmedName, 'lower', folderId);

      setUploadStatus('Registrando caso en base de datos...');
      await insertReferenceCase({
        ...params,
        upper_stl_path: upperUpload.path,
        lower_stl_path: lowerUpload.path,
        upper_stl_size: upperUpload.size,
        lower_stl_size: lowerUpload.size,
      });

      setUploadStatus('✅ ¡Caso y archivos STL guardados correctamente en la nube!');
      setUpperFile(null);
      setLowerFile(null);
      setCaseName('');
      await loadCases();
    } catch (err) {
      setUploadError(`Error: ${(err as Error).message}`);
      setUploadStatus('');
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteCase = async (item: ReferenceCase) => {
    if (!item.id) return;
    if (!confirm('¿Eliminar este caso de referencia y sus archivos STL guardados?')) return;
    try {
      await deleteReferenceCase(item.id, [item.upper_stl_path, item.lower_stl_path]);
      setCases((prev) => prev.filter((c) => c.id !== item.id));
    } catch (e) {
      alert('Error al eliminar: ' + (e as Error).message);
    }
  };

  // ── Render: PIN screen ────────────────────────────────────────────────────

  if (view === 'pin') {
    return (
      <div className="admin-overlay">
        <div className="admin-pin-card">
          <div className="admin-pin-icon">🔐</div>
          <h2>Panel de Administrador</h2>
          <p className="admin-pin-sub">Introduce la contraseña para continuar</p>
          <form onSubmit={handlePinSubmit} className="admin-pin-form">
            <input
              type="password"
              className="admin-pin-input"
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              placeholder="Contraseña"
              autoFocus
            />
            {pinError && <p className="admin-pin-error">{pinError}</p>}
            <div className="admin-pin-actions">
              <button type="button" className="btn-admin-cancel" onClick={onClose}>
                Cancelar
              </button>
              <button type="submit" className="btn-admin-primary">
                Acceder
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  // ── Render: Main panel ────────────────────────────────────────────────────

  const isReady = upperFile && lowerFile && caseName.trim() !== '' && !uploading;

  const archBadge = (type: string) => {
    const map: Record<string, string> = {
      square: '⬛ Cuadrado',
      tapered: '🔺 Cónico',
      ovoid: '🥚 Ovoide',
    };
    return map[type] ?? type;
  };

  return (
    <div className="admin-overlay">
      <div className="admin-panel">
        {/* Header */}
        <div className="admin-header">
          <div className="admin-header-left">
            <div className="admin-logo">⚙️</div>
            <div>
              <h2>Panel de Administrador</h2>
              <p className="admin-sub">Base de Referencia de Oclusiones — Nube</p>
            </div>
          </div>
          <button className="admin-close-btn" onClick={onClose} title="Cerrar">✕</button>
        </div>

        <div className="admin-body">
          {/* ── UPLOAD SECTION ── */}
          <section className="admin-section">
            <h3 className="admin-section-title">
              <span className="admin-section-icon">📤</span>
              Registrar Nuevo Caso de Referencia
            </h3>
            <p className="admin-section-desc">
              Sube dos STLs ya alineados en oclusión correcta. El sistema guardará los archivos STL
              completos en Supabase Storage y extraerá sus parámetros para benchmarks y entrenamiento 3D.
            </p>

            <div className="admin-upload-grid">
              {/* Upper dropzone */}
              <div
                className={`admin-dropzone ${upperFile ? 'filled' : ''}`}
                onDragEnter={prevent} onDragOver={prevent} onDragLeave={prevent}
                onDrop={(e) => handleFileDrop(e, setUpperFile)}
                onClick={() => !upperFile && upperRef.current?.click()}
              >
                {upperFile ? (
                  <div className="admin-file-info">
                    <span className="admin-file-icon">🦷</span>
                    <span className="admin-file-name">{upperFile.name}</span>
                    <button className="admin-file-remove" onClick={(e) => { e.stopPropagation(); setUpperFile(null); }}>✕</button>
                  </div>
                ) : (
                  <>
                    <span className="admin-dropzone-icon">⬆️</span>
                    <span className="admin-dropzone-label">STL Superior</span>
                    <span className="admin-dropzone-hint">Ya en posición de oclusión</span>
                  </>
                )}
                <input type="file" accept=".stl" ref={upperRef} style={{ display: 'none' }}
                  onChange={(e) => e.target.files?.[0] && setUpperFile(e.target.files[0])} />
              </div>

              {/* Lower dropzone */}
              <div
                className={`admin-dropzone ${lowerFile ? 'filled' : ''}`}
                onDragEnter={prevent} onDragOver={prevent} onDragLeave={prevent}
                onDrop={(e) => handleFileDrop(e, setLowerFile)}
                onClick={() => !lowerFile && lowerRef.current?.click()}
              >
                {lowerFile ? (
                  <div className="admin-file-info">
                    <span className="admin-file-icon">🦷</span>
                    <span className="admin-file-name">{lowerFile.name}</span>
                    <button className="admin-file-remove" onClick={(e) => { e.stopPropagation(); setLowerFile(null); }}>✕</button>
                  </div>
                ) : (
                  <>
                    <span className="admin-dropzone-icon">⬇️</span>
                    <span className="admin-dropzone-label">STL Inferior</span>
                    <span className="admin-dropzone-hint">Ya en posición de oclusión</span>
                  </>
                )}
                <input type="file" accept=".stl" ref={lowerRef} style={{ display: 'none' }}
                  onChange={(e) => e.target.files?.[0] && setLowerFile(e.target.files[0])} />
              </div>
            </div>

            {/* Case name + submit */}
            <div className="admin-upload-footer">
              <input
                type="text"
                className="admin-name-input"
                placeholder="Nombre del caso (ej: Adulto_Clase1_Caso03)"
                value={caseName}
                onChange={(e) => setCaseName(e.target.value)}
              />
              <button
                className="btn-admin-primary"
                onClick={handleExtractAndRegister}
                disabled={!isReady}
              >
                {uploading ? '⏳ Procesando...' : '🧬 Extraer y Registrar'}
              </button>
            </div>

            {/* Status / Error messages */}
            {uploadStatus && (
              <div className={`admin-status ${uploadStatus.startsWith('✅') ? 'success' : ''}`}>
                {uploadStatus}
              </div>
            )}
            {uploadError && <div className="admin-status error">{uploadError}</div>}
          </section>

          {/* ── CASES TABLE ── */}
          <section className="admin-section">
            <div className="admin-section-header">
              <h3 className="admin-section-title">
                <span className="admin-section-icon">📊</span>
                Base de Casos ({cases.length})
              </h3>
              <button className="btn-admin-refresh" onClick={loadCases} title="Actualizar">↺</button>
            </div>

            {loadingCases ? (
              <div className="admin-loading">Cargando casos...</div>
            ) : cases.length === 0 ? (
              <div className="admin-empty">
                <p>No hay casos de referencia registrados aún.</p>
                <p style={{ fontSize: '0.8rem', marginTop: 4 }}>Sube el primer par de STLs arriba ↑</p>
              </div>
            ) : (
              <div className="admin-table-wrapper">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Nombre</th>
                      <th>Tipo de Arco</th>
                      <th>Ancho Sup.</th>
                      <th>STL 3D</th>
                      <th>Fecha</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {cases.map((c) => {
                      const hasStl = Boolean(c.upper_stl_path && c.lower_stl_path);
                      const totalMb =
                        ((c.upper_stl_size ?? 0) + (c.lower_stl_size ?? 0)) / (1024 * 1024);
                      return (
                        <tr key={c.id}>
                          <td className="admin-case-name">{c.case_name}</td>
                          <td>
                            <span className={`admin-arch-badge arch-${c.arch_type}`}>
                              {archBadge(c.arch_type)}
                            </span>
                          </td>
                          <td>{c.upper_width.toFixed(1)} mm</td>
                          <td>
                            {hasStl ? (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '6px',
                                  fontSize: '0.78rem',
                                  color: '#4ade80',
                                }}
                                title={`${totalMb.toFixed(1)} MB en Supabase Storage`}
                              >
                                ✅ {totalMb > 0 ? `${totalMb.toFixed(1)} MB` : 'Guardado'}
                                <a
                                  href={getSTLPublicUrl(c.upper_stl_path!)}
                                  target="_blank"
                                  rel="noreferrer"
                                  style={{ color: '#60a5fa', textDecoration: 'underline' }}
                                  title="Descargar STL superior"
                                >
                                  Sup
                                </a>
                                <a
                                  href={getSTLPublicUrl(c.lower_stl_path!)}
                                  target="_blank"
                                  rel="noreferrer"
                                  style={{ color: '#60a5fa', textDecoration: 'underline' }}
                                  title="Descargar STL inferior"
                                >
                                  Inf
                                </a>
                              </span>
                            ) : (
                              <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                                ⚠️ Solo datos
                              </span>
                            )}
                          </td>
                          <td className="admin-date">
                            {c.uploaded_at
                              ? new Date(c.uploaded_at).toLocaleDateString('es-ES')
                              : '—'}
                          </td>
                          <td>
                            <button
                              className="btn-admin-delete"
                              onClick={() => handleDeleteCase(c)}
                              title="Eliminar caso"
                            >
                              🗑️
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* ── STATS ── */}
          {cases.length > 0 && (
            <section className="admin-section admin-stats-row">
              <div className="admin-stat">
                <span className="admin-stat-value">{cases.length}</span>
                <span className="admin-stat-label">Casos totales</span>
              </div>
              <div className="admin-stat">
                <span className="admin-stat-value" style={{ color: '#4ade80' }}>
                  {cases.filter((c) => c.upper_stl_path && c.lower_stl_path).length}
                </span>
                <span className="admin-stat-label">Con STL 3D</span>
              </div>
              <div className="admin-stat">
                <span className="admin-stat-value">
                  {cases.filter((c) => c.arch_type === 'square').length}
                </span>
                <span className="admin-stat-label">Cuadrado</span>
              </div>
              <div className="admin-stat">
                <span className="admin-stat-value">
                  {cases.filter((c) => c.arch_type === 'ovoid').length}
                </span>
                <span className="admin-stat-label">Ovoide</span>
              </div>
              <div className="admin-stat">
                <span className="admin-stat-value">
                  {cases.filter((c) => c.arch_type === 'tapered').length}
                </span>
                <span className="admin-stat-label">Cónico</span>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
