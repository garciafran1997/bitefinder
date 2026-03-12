

interface OcclusionFeedbackModalProps {
    onConfirm: () => void;
    onReject: () => void;
    visible: boolean;
}

export default function OcclusionFeedbackModal({ onConfirm, onReject, visible }: OcclusionFeedbackModalProps) {
    if (!visible) return null;

    return (
        <div style={{
            position: 'fixed',
            top: 0,
            left: 0,
            width: '100vw',
            height: '100vh',
            backgroundColor: 'rgba(0, 0, 0, 0.7)',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            zIndex: 1000,
            backdropFilter: 'blur(5px)',
            animation: 'fadeIn 0.3s ease-out'
        }}>
            <div style={{
                backgroundColor: 'var(--bg-panel)',
                border: '1px solid #444',
                borderRadius: '16px',
                padding: '32px',
                maxWidth: '400px',
                width: '90%',
                textAlign: 'center',
                boxShadow: '0 20px 40px rgba(0,0,0,0.5)',
                color: 'white'
            }}>
                <h2 style={{ fontSize: '1.5rem', marginBottom: '12px', fontWeight: '700' }}>
                    ¿Es correcta la oclusión?
                </h2>
                <p style={{ color: '#aaa', marginBottom: '32px', lineHeight: '1.5' }}>
                    Si confirmas, la IA aprenderá de este caso para acelerar y mejorar futuras oclusiones automáticas.
                </p>
                
                <div style={{ display: 'flex', gap: '12px' }}>
                    <button 
                        onClick={onReject}
                        style={{
                            flex: 1,
                            padding: '12px',
                            borderRadius: '8px',
                            border: '1px solid #444',
                            background: 'transparent',
                            color: 'white',
                            cursor: 'pointer',
                            fontWeight: '600',
                            transition: 'all 0.2s'
                        }}
                        onMouseEnter={(e) => e.currentTarget.style.borderColor = '#666'}
                        onMouseLeave={(e) => e.currentTarget.style.borderColor = '#444'}
                    >
                        No, reintentar
                    </button>
                    <button 
                        onClick={onConfirm}
                        style={{
                            flex: 1,
                            padding: '12px',
                            borderRadius: '8px',
                            border: 'none',
                            background: 'var(--accent-pink)',
                            color: 'white',
                            cursor: 'pointer',
                            fontWeight: '600',
                            boxShadow: '0 4px 12px rgba(255, 46, 115, 0.3)',
                            transition: 'all 0.2s'
                        }}
                        onMouseEnter={(e) => e.currentTarget.style.transform = 'translateY(-2px)'}
                        onMouseLeave={(e) => e.currentTarget.style.transform = 'translateY(0)'}
                    >
                        Sí, es perfecta
                    </button>
                </div>
            </div>
        </div>
    );
}
