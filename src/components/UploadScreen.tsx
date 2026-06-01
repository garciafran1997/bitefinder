import React, { useState, useRef } from 'react';

interface UploadScreenProps {
    onGenerate: (upperFile: File | null, lowerFile: File | null, title: string) => void;
    onAdmin: () => void;
}

export default function UploadScreen({ onGenerate, onAdmin }: UploadScreenProps) {
    const [upperJaw, setUpperJaw] = useState<File | null>(null);
    const [lowerJaw, setLowerJaw] = useState<File | null>(null);
    const [caseTitle, setCaseTitle] = useState('Untitled');

    const upperRef = useRef<HTMLInputElement>(null);
    const lowerRef = useRef<HTMLInputElement>(null);

    const handleFile = (
        e: React.ChangeEvent<HTMLInputElement>,
        setter: React.Dispatch<React.SetStateAction<File | null>>
    ) => {
        if (e.target.files && e.target.files.length > 0) {
            setter(e.target.files[0]);
        }
    };

    const handleDrop = (
        e: React.DragEvent<HTMLDivElement>,
        setter: React.Dispatch<React.SetStateAction<File | null>>
    ) => {
        e.preventDefault();
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            const file = e.dataTransfer.files[0];
            if (file.name.toLowerCase().endsWith('.stl')) {
                setter(file);
            } else {
                alert('Por favor, selecciona un archivo .STL');
            }
        }
    };

    const preventDefaults = (e: React.DragEvent<HTMLDivElement>) => {
        e.preventDefault();
        e.stopPropagation();
    };

    const isReady = (upperJaw !== null || lowerJaw !== null) && caseTitle.trim() !== '';

    return (
        <div className="upload-screen">
            <div className="upload-header">
                <img src="/smilecad_logo.png" alt="SmileCad Logo" style={{ width: '300px', marginBottom: '40px', mixBlendMode: 'screen' }} />
                <h1>Nuevo Caso Clínico</h1>
                <p>Sube tus Stl para comenzar el alineamiento interactivo.</p>
            </div>

            <div className="upload-container">
                {/* Upper Jaw Column */}
                <div className="upload-column">
                    <h2 className="upload-title">Select Upper Jaw <span className="req">*</span></h2>
                    <div className="jaw-illustration upper">
                        {/* Simple shape representing teeth arch */}
                        <svg viewBox="0 0 100 100" width="120" height="120" className="tooth-arch">
                            <path d="M10,80 Q50,-20 90,80" fill="none" stroke="var(--text-muted)" strokeWidth="8" strokeLinecap="round" strokeDasharray="1 15" />
                        </svg>
                    </div>

                    <div
                        className={`dropzone ${upperJaw ? 'filled' : ''}`}
                        onDragEnter={preventDefaults}
                        onDragOver={preventDefaults}
                        onDragLeave={preventDefaults}
                        onDrop={(e) => handleDrop(e, setUpperJaw)}
                    >
                        {upperJaw ? (
                            <div className="file-info">
                                <span className="file-name">{upperJaw.name}</span>
                                <span className="file-change" onClick={() => setUpperJaw(null)}>Remove</span>
                            </div>
                        ) : (
                            <div className="dropzone-content">
                                <p>Drop files here or</p>
                                <button className="btn-upload" onClick={() => upperRef.current?.click()}>SELECT FILES</button>
                            </div>
                        )}
                        <input
                            type="file"
                            accept=".stl"
                            ref={upperRef}
                            style={{ display: 'none' }}
                            onChange={(e) => handleFile(e, setUpperJaw)}
                        />
                    </div>
                </div>

                {/* Center Divider / Title Input */}
                <div className="upload-center">
                    <label className="input-label">Título del Caso</label>
                    <input
                        type="text"
                        className="title-input"
                        value={caseTitle}
                        onChange={(e) => setCaseTitle(e.target.value)}
                        placeholder="Untitled"
                    />

                    <button
                        className="btn-generate"
                        disabled={!isReady}
                        onClick={() => onGenerate(upperJaw, lowerJaw, caseTitle)}
                    >
                        Generar
                    </button>
                </div>

                {/* Lower Jaw Column */}
                <div className="upload-column">
                    <h2 className="upload-title">Select Lower Jaw <span className="req">*</span></h2>
                    <div className="jaw-illustration lower">
                        <svg viewBox="0 0 100 100" width="120" height="120" className="tooth-arch">
                            <path d="M10,20 Q50,120 90,20" fill="none" stroke="var(--text-muted)" strokeWidth="8" strokeLinecap="round" strokeDasharray="1 15" />
                        </svg>
                    </div>

                    <div
                        className={`dropzone ${lowerJaw ? 'filled' : ''}`}
                        onDragEnter={preventDefaults}
                        onDragOver={preventDefaults}
                        onDragLeave={preventDefaults}
                        onDrop={(e) => handleDrop(e, setLowerJaw)}
                    >
                        {lowerJaw ? (
                            <div className="file-info">
                                <span className="file-name">{lowerJaw.name}</span>
                                <span className="file-change" onClick={() => setLowerJaw(null)}>Remove</span>
                            </div>
                        ) : (
                            <div className="dropzone-content">
                                <p>Drop files here or</p>
                                <button className="btn-upload" onClick={() => lowerRef.current?.click()}>SELECT FILES</button>
                            </div>
                        )}
                        <input
                            type="file"
                            accept=".stl"
                            ref={lowerRef}
                            style={{ display: 'none' }}
                            onChange={(e) => handleFile(e, setLowerJaw)}
                        />
                    </div>
                </div>
            </div>

            {/* Admin button — fixed position, inside root div */}
            <button
                onClick={onAdmin}
                style={{
                    position: 'fixed', bottom: 20, right: 24,
                    background: 'transparent', border: '1px solid #333',
                    color: '#555', borderRadius: '8px', padding: '6px 12px',
                    fontSize: '0.75rem', cursor: 'pointer', transition: 'all 0.2s',
                    display: 'flex', alignItems: 'center', gap: '6px',
                }}
                onMouseEnter={e => { (e.currentTarget.style.color = '#888'); (e.currentTarget.style.borderColor = '#555'); }}
                onMouseLeave={e => { (e.currentTarget.style.color = '#555'); (e.currentTarget.style.borderColor = '#333'); }}
                title="Panel de administrador"
            >
                ⚙️ Admin
            </button>
        </div>
    );
}
