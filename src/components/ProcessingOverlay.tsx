import '../index.css';

interface ProcessingOverlayProps {
    rmse: string;
    contactPoints: number;
    balanceScore: number;
    solveTime?: number;
}

export default function ProcessingOverlay({ rmse, contactPoints, balanceScore, solveTime }: ProcessingOverlayProps) {
    return (
        <div className="processing-overlay" style={{
            position: 'absolute',
            bottom: '120px',
            right: '24px',
            backgroundColor: 'rgba(34, 34, 34, 0.8)',
            backdropFilter: 'blur(10px)',
            border: '1px solid #444',
            borderRadius: '12px',
            padding: '20px',
            color: 'white',
            minWidth: '260px',
            zIndex: 20,
            animation: 'fadeIn 0.5s ease-out forwards'
        }}>
            <h3 style={{ fontSize: '1rem', marginBottom: '16px', color: 'var(--accent-pink)' }}>Análisis de Oclusión Pro</h3>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: '#888', fontSize: '0.9rem' }}>Distancia Mínima:</span>
                    <span style={{ fontWeight: '600' }}>{rmse} mm</span>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: '#888', fontSize: '0.9rem' }}>Puntos de Contacto:</span>
                    <span style={{ fontWeight: '600', color: '#4ade80' }}>{contactPoints}</span>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: '#888', fontSize: '0.9rem' }}>Balance Bilateral:</span>
                    <span style={{ fontWeight: '600', color: balanceScore > 0.8 ? '#4ade80' : '#fbbf24' }}>
                        {(balanceScore * 100).toFixed(0)}%
                    </span>
                </div>

                {solveTime !== undefined && (
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: '#888', fontSize: '0.9rem' }}>Tiempo Solver:</span>
                        <span style={{ fontWeight: '600', color: solveTime < 300 ? '#4ade80' : '#fbbf24' }}>
                            {solveTime.toFixed(0)} ms
                        </span>
                    </div>
                )}

            </div>
        </div>
    );
}
