import React, { useState, useRef, useEffect, useCallback } from 'react';
import { extractReferenceParams } from '../engine/ReferenceExtractor';
import {
  insertReferenceCase,
  getAllReferenceCases,
  deleteReferenceCase,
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
      const params = await extractReferenceParams(
        upperFile,
        lowerFile,
        caseName.trim(),
        (msg) => setUploadStatus(msg)
      );
      setUploadStatus('Subiendo a la nube...');
      await insertReferenceCase(params);
      setUploadStatus('✅ ¡Caso registrado correctamente!');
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

  const handleDeleteCase = async (id: string) => {
    if (!confirm('¿Eliminar este caso de referencia?')) return;
    try {
      await deleteReferenceCase(id);
      setCases((prev) => prev.filter((c) => c.id !== id));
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
              Sube dos STLs ya alineados en oclusión correcta. El sistema extraerá los parámetros
              automáticamente y los guardará en la nube como referencia para futuros casos.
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
                      <th>Contacto</th>
                      <th>Fecha</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {cases.map((c) => (
                      <tr key={c.id}>
                        <td className="admin-case-name">{c.case_name}</td>
                        <td>
                          <span className={`admin-arch-badge arch-${c.arch_type}`}>
                            {archBadge(c.arch_type)}
                          </span>
                        </td>
                        <td>{c.upper_width.toFixed(1)} mm</td>
                        <td>{(c.contact_ratio * 100).toFixed(1)}%</td>
                        <td className="admin-date">
                          {c.uploaded_at
                            ? new Date(c.uploaded_at).toLocaleDateString('es-ES')
                            : '—'}
                        </td>
                        <td>
                          <button
                            className="btn-admin-delete"
                            onClick={() => c.id && handleDeleteCase(c.id)}
                            title="Eliminar caso"
                          >
                            🗑️
                          </button>
                        </td>
                      </tr>
                    ))}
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
