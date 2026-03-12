export default function HeatmapLegend() {
    const ticks = ['0.50', '0.30', '0.15', '0.05', '0.02 mm'];

    return (
        <div style={{
            position: 'absolute',
            top: '20px',
            left: '50%',
            transform: 'translateX(-50%)',
            backgroundColor: 'rgba(20, 20, 20, 0.95)',
            padding: '12px 24px',
            borderRadius: '16px',
            border: '1px solid rgba(255,255,255,0.15)',
            zIndex: 100,
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            minWidth: '420px',
            boxShadow: '0 12px 40px rgba(0,0,0,0.8)',
            backdropFilter: 'blur(16px)',
            animation: 'slideDownFade 0.4s ease-out forwards'
        }}>
            {/* Title */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ color: '#fff', fontSize: '0.75rem', fontWeight: 700, letterSpacing: '1.5px', textTransform: 'uppercase' }}>Escala de Contacto Pro (MIP)</span>
                <span style={{ color: '#aaa', fontSize: '0.7rem', fontWeight: 500 }}>Unidad: mm</span>
            </div>

            {/* Gradient Bar - Professional CAD Palette: Blue to Red */}
            <div style={{
                height: '14px',
                width: '100%',
                borderRadius: '7px',
                background: 'linear-gradient(to right, #0000ff 0%, #00ffff 40%, #00ff00 60%, #ffff00 80%, #ff0000 100%)',
                position: 'relative',
                border: '1px solid rgba(255,255,255,0.2)'
            }}>
                {/* Visual dividers for the zones */}
                {[20, 40, 60, 80].map((pos, i) => (
                    <div key={i} style={{
                        position: 'absolute',
                        left: `${pos}%`,
                        top: '0',
                        bottom: '0',
                        width: '1px',
                        backgroundColor: 'rgba(255,255,255,0.2)'
                    }}></div>
                ))}
            </div>

            {/* Numeric labels */}
            <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                padding: '0 4px',
                color: '#ddd',
                fontSize: '0.65rem',
                fontWeight: 600,
                fontFamily: "'Inter', sans-serif"
            }}>
                {ticks.map((val, i) => (
                    <span key={i} style={{
                        textAlign: 'center',
                        color: val.includes('0.02') ? '#ff4444' : (val === '0.50' ? '#5588ff' : '#ddd')
                    }}>{val}</span>
                ))}
            </div>
        </div>
    );
}
