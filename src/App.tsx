import { useState, useRef, useCallback, useEffect } from 'react';
import './index.css';
import DentalAppViewer, { type DentalViewerRef, type JawMotionMode } from './components/DentalAppViewer';
import UploadScreen from './components/UploadScreen';
import ProcessingOverlay from './components/ProcessingOverlay';
import HeatmapLegend from './components/HeatmapLegend';
import type { OcclusionResult } from './engine/OcclusionSolver';
import OcclusionWorker from './engine/occlusionWorker?worker';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import * as THREE from 'three';
import OcclusionFeedbackModal from './components/OcclusionFeedbackModal';
import { generateArchFingerprint, generateKnowledgeKey, fetchReferenceSeed } from './engine/BiteIntelligence';
import { isPythonSolverAvailable, solveWithPythonBackend } from './engine/pythonSolverClient';
import { knowledgeBase } from './engine/BiteKnowledgeBase';
import { detectOcclusalVertices } from './engine/OcclusionSolver';
import AdminPanel from './components/AdminPanel';
import { countReferenceCases, insertReferenceCase } from './lib/supabaseClient';
import type { ReferenceSeed } from './lib/supabaseClient';

type ScreenState = 'UPLOAD' | 'VIEWER';
type AppState = 'IDLE' | 'POSITIONING' | 'ORIENTING' | 'PAINTING' | 'PRE_ALIGN' | 'SOLVING' | 'DONE';

function App() {
  const [screen, setScreen] = useState<ScreenState>('UPLOAD');
  const [appState, setAppState] = useState<AppState>('IDLE');
  const [stls, setStls] = useState<string[]>([]);
  const [caseName, setCaseName] = useState('Example_1');
  const [jawOpen, setJawOpen] = useState(0);
  const [showHeatmap, setShowHeatmap] = useState(true);
  const [isSplitView, setIsSplitView] = useState(false);
  const [isCompareMode, setIsCompareMode] = useState(false);
  const [jawMotionMode, setJawMotionMode] = useState<JawMotionMode>('off');
  const [jawMotionPhase, setJawMotionPhase] = useState('');

  // Positioning Mode (Translation/Rotation toggle)
  const [transformMode, setTransformMode] = useState<'translate' | 'rotate'>('translate');

  // Upper jaw transform (set by user in POSITIONING step)
  const [upperTransform, setUpperTransform] = useState<{
    position: [number, number, number];
    rotation: [number, number, number];
  } | undefined>(undefined);

  const viewerRef = useRef<DentalViewerRef>(null);

  // Solver state
  const [occlusionResult, setOcclusionResult] = useState<OcclusionResult | null>(null);
  const [occlusionMatrix, setOcclusionMatrix] = useState<number[] | null>(null);
  const [solverProgress, setSolverProgress] = useState(0);
  const [solverStatus, setSolverStatus] = useState('');
  const [showFeedbackModal, setShowFeedbackModal] = useState(false);
  const [isMemoryMatch, setIsMemoryMatch] = useState(false);
  const [referenceSeed, setReferenceSeed] = useState<ReferenceSeed | null>(null);
  const [refCount, setRefCount] = useState<number>(0);
  const [showAdmin, setShowAdmin] = useState(false);

  // Store raw STL files for solver access
  const stlFilesRef = useRef<{ upper: File | null; lower: File | null }>({ upper: null, lower: null });

  // ─── Navigate to Viewer ───────────────────────────────────────────────────
  const navigateToViewer = useCallback(async (upperFile: File | null, lowerFile: File | null, title: string) => {
    const newUrls: string[] = [];
    if (upperFile) newUrls.push(URL.createObjectURL(upperFile));
    if (lowerFile) newUrls.push(URL.createObjectURL(lowerFile));

    stlFilesRef.current = { upper: upperFile, lower: lowerFile };

    setStls(newUrls);
    if (title) setCaseName(title);
    setOcclusionMatrix(null);
    setScreen('VIEWER');
    setAppState('IDLE');
    setJawOpen(0);
    setUpperTransform(undefined);
  }, []);

  // Fetch reference count on mount
  useEffect(() => {
    countReferenceCases()
      .then(setRefCount)
      .catch(() => setRefCount(0));
  }, [showAdmin]); // refresh when admin panel closes

  // ─── UPPER JAW POSITIONING TOOL ───────────────────────────────────────────
  const togglePositioningMode = () => {
    if (appState === 'POSITIONING') {
      setAppState('IDLE');
    } else {
      setAppState('POSITIONING');
      setTransformMode('translate'); // default to translate
      setOcclusionResult(null); // Clear previous solves if adjusting
      setJawOpen(0);
    }
  };

  const toggleOrientingMode = () => {
    if (appState === 'ORIENTING') {
      setAppState('IDLE');
    } else {
      setAppState('ORIENTING');
      setTransformMode('rotate'); // default to rotation
      setOcclusionResult(null);
      setOcclusionMatrix(null);
      setJawOpen(0);
    }
  };

  const acceptPosition = () => {
    setAppState('IDLE'); // Lock position and return to idle
  };

  const acceptOrientation = () => {
    if (viewerRef.current) {
      viewerRef.current.bakeOrientation();
    }
    setAppState('IDLE');
  };

  const handleUpperTransformChange = useCallback((pos: THREE.Vector3, rot: THREE.Euler) => {
    setUpperTransform({
      position: [pos.x, pos.y, pos.z],
      rotation: [rot.x, rot.y, rot.z],
    });
  }, []);

  // ─── Painting / Trimming State ───────────────────────────────────────────
  // Masks are now managed internally in the STLModel WebGL buffer for 60FPS fluid painting.
  const [brushSize, setBrushSize] = useState(5);

  const runClipping = useCallback(async () => {
    setSolverStatus('Recortando Malla...');
    try {
      const clipped = viewerRef.current?.clipPaintedAreas() ?? false;
      if (!clipped) {
        alert('Primero pinta con Clic Derecho la zona que quieres recortar (Shift + Clic Derecho para borrar).');
      }
    } catch (e) {
      console.error('Clipping error:', e);
      alert('Error al recortar la malla.');
    } finally {
      setSolverStatus('');
    }
  }, [viewerRef]);

  // ─── WORKFLOW: Start Generating Occlusion ─────────────────────────────────
  const runMICSolver = useCallback(async () => {
    const geoms = viewerRef.current?.getGeometries();
    if (!geoms) {
      return;
    }

    setAppState('SOLVING');
    setSolverProgress(0);
    setSolverStatus('Cargando geometrías...');
    setOcclusionMatrix(null);
    setOcclusionResult(null);

    try {
      const upperGeom = geoms.upper.clone();
      const lowerGeom = geoms.lower.clone();

      if (upperTransform) {
        const matrix = new THREE.Matrix4().compose(
          new THREE.Vector3(...upperTransform.position),
          new THREE.Quaternion().setFromEuler(new THREE.Euler(...upperTransform.rotation)),
          new THREE.Vector3(1, 1, 1)
        );
        upperGeom.applyMatrix4(matrix);
      }

      setSolverStatus('Buscando en memoria IA...');
      
      const upperCenterForFP = new THREE.Vector3();
      const lowerCenterForFP = new THREE.Vector3();
      upperGeom.computeBoundingBox();
      lowerGeom.computeBoundingBox();
      upperGeom.boundingBox!.getCenter(upperCenterForFP);
      lowerGeom.boundingBox!.getCenter(lowerCenterForFP);
      const facingDirFP = new THREE.Vector3().subVectors(upperCenterForFP, lowerCenterForFP).normalize();
      
      let cached = null;
      let currentUpperFP: ReturnType<typeof generateArchFingerprint> | null = null;
      let currentLowerFP: ReturnType<typeof generateArchFingerprint> | null = null;
      
      try {
          const upperMask = detectOcclusalVertices(upperGeom, facingDirFP.clone().multiplyScalar(-1));
          const lowerMask = detectOcclusalVertices(lowerGeom, facingDirFP);
          
          currentUpperFP = generateArchFingerprint(upperGeom, upperMask);
          currentLowerFP = generateArchFingerprint(lowerGeom, lowerMask);
          const key = generateKnowledgeKey(currentUpperFP, currentLowerFP);
          
          cached = await knowledgeBase.getOcclusion(key);
      } catch (kbError) {
          console.warn('⚠️ KB Lookup failed, falling back to full solve:', kbError);
      }
      
      if (cached) {
          console.log('🧠 IA: Coincidencia encontrada en memoria. Usando solución previa.');
          setIsMemoryMatch(true);
          setSolverStatus('Oclusión cargada desde memoria IA');
          
          // Reconstruct result from cache
          const cachedResult: OcclusionResult = {
              transformMatrix: cached.solution.transformMatrix,
              minimumDistance: 0, // Will be recalculated or used as is
              totalContacts: 0,
              contactsAnterior: 0,
              contactsPostLeft: 0,
              contactsPostRight: 0,
              balanceScore: 0,
              solveTimeMs: 0,
              iterations: 0,
              occlusionOffset: new THREE.Vector3(cached.solution.occlusionOffset.x, cached.solution.occlusionOffset.y, cached.solution.occlusionOffset.z),
              occlusionRotation: new THREE.Euler(cached.solution.occlusionRotation.x, cached.solution.occlusionRotation.y, cached.solution.occlusionRotation.z, cached.solution.occlusionRotation.order as any),
              contactPoints: [],
              contactDistances: []
          };
          
          setOcclusionResult(cachedResult);
          setOcclusionMatrix(cachedResult.transformMatrix);
          setAppState('DONE');
          
          // We still want to update heatmaps for visual feedback
          // This would require a quick heatmap-only run or storing heatmap data (heavy)
          // For now, let's just show the result.
          return;
      }
      
      setIsMemoryMatch(false);
      setSolverStatus('Consultando referencias en la nube...');

      // ── Cloud reference seed lookup ────────────────────────────────────
      let cloudSeed: ReferenceSeed | null = null;
      if (currentUpperFP && currentLowerFP) {
        try {
          cloudSeed = await fetchReferenceSeed(currentUpperFP, currentLowerFP);
          if (cloudSeed) {
            setReferenceSeed(cloudSeed);
            setSolverStatus(`☁️ Referencia "${cloudSeed.caseName}" (${(cloudSeed.similarity * 100).toFixed(0)}% similar)`);
          } else {
            setReferenceSeed(null);
          }
        } catch {
          setReferenceSeed(null);
        }
      }

      if (!upperGeom.attributes.normal) upperGeom.computeVertexNormals();
      if (!lowerGeom.attributes.normal) lowerGeom.computeVertexNormals();

      const upperPos = upperGeom.attributes.position.array as Float32Array;
      const upperNorm = upperGeom.attributes.normal.array as Float32Array;
      const lowerPos = lowerGeom.attributes.position.array as Float32Array;
      const lowerNorm = lowerGeom.attributes.normal.array as Float32Array;

      // ── Try Scientific 6-DoF Python Backend first (if running) ─────────
      let pythonResult: OcclusionResult | null = null;
      const pythonUrl = await isPythonSolverAvailable();
      if (pythonUrl) {
        try {
          setSolverProgress(0.15);
          setSolverStatus('🐍 Resolviendo oclusión 6-DoF en motor científico Python...');
          pythonResult = await solveWithPythonBackend(
            pythonUrl,
            upperPos,
            upperNorm,
            lowerPos,
            lowerNorm
          );
          setSolverProgress(0.85);
          setSolverStatus('Generando mapa de calor de contactos...');
        } catch (pyErr) {
          console.warn('⚠️ Motor Python falló, usando WebWorker local:', pyErr);
          pythonResult = null;
        }
      }

      if (!pythonResult) {
        setSolverStatus('Transfiriendo geometría...');
      }

      const result = await new Promise<OcclusionResult>((resolve, reject) => {
        const worker = new OcclusionWorker();

        worker.onmessage = (e) => {
          const { type, progress, status, result, error, upperHeatmap, lowerHeatmap } = e.data;
          if (type === 'progress') {
            setSolverProgress(progress);
            setSolverStatus(status);
          } else if (type === 'completed') {
            if (geoms?.upper && upperHeatmap && geoms?.lower && lowerHeatmap) {
              viewerRef.current?.updateHeatmaps(upperHeatmap, lowerHeatmap);
            }
            worker.terminate();
            resolve(pythonResult ?? result);
          } else if (type === 'error') {
            worker.terminate();
            reject(new Error(error));
          }
        };

        worker.onerror = (error) => {
          worker.terminate();
          reject(error);
        };

        worker.postMessage({
          upperPositions: upperPos,
          upperNormals: upperNorm,
          lowerPositions: lowerPos,
          lowerNormals: lowerNorm,
          referenceSeed: cloudSeed ?? undefined,
          precomputedResult: pythonResult ?? undefined,
        });
      });

      setOcclusionResult(result);
      setOcclusionMatrix(result.transformMatrix);
      setAppState('DONE');
      // Modal removed from here as per user request

      console.log('✅ MIC solved via Web Worker:', {
        time: `${result.solveTimeMs.toFixed(0)}ms`,
        distance: `${result.minimumDistance.toFixed(4)}mm`,
        contacts: result.totalContacts,
        balance: `${(result.balanceScore * 100).toFixed(0)}%`,
      });

    } catch (error) {
      console.error('MIC solver Web Worker error:', error);
      setSolverStatus('Error en el solver');
      setAppState('IDLE');
      alert('Se produjo un error al calcular la oclusión de forma segura.');
    }
  }, [appState, upperTransform]);

  // ─── STL Export ───────────────────────────────────────────────────────────
  // Actual download logic split into a separate function
  const triggerDownloadSTL = useCallback(async () => {
    const geoms = viewerRef.current?.getGeometries();
    if (!geoms || !occlusionResult || !occlusionMatrix) return;

    try {
      const exporter = new STLExporter();

      const upperGeom = geoms.upper.clone();
      const lowerGeom = geoms.lower.clone();

      // Apply occlusion matrix to upper jaw
      // The viewer mathematically does: upperTransformMatrix pre-multiplied by inverse(occlusionMatrix)
      const baseMatrix = new THREE.Matrix4().compose(
        new THREE.Vector3(...(upperTransform ? upperTransform.position : [0, 0, 0])),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(...(upperTransform ? upperTransform.rotation : [0, 0, 0]))),
        new THREE.Vector3(1, 1, 1)
      );

      const occMat = new THREE.Matrix4().fromArray(occlusionMatrix).invert();
      baseMatrix.premultiply(occMat);

      upperGeom.applyMatrix4(baseMatrix);
      upperGeom.attributes.position.needsUpdate = true;

      const dummyMat = new THREE.MeshBasicMaterial();

      // Download upper
      const upperSTL = exporter.parse(new THREE.Mesh(upperGeom, dummyMat), { binary: true });
      const upperLink = document.createElement('a');
      upperLink.href = URL.createObjectURL(new Blob([upperSTL], { type: 'application/octet-stream' }));
      upperLink.download = `${caseName}_upper_occlusion.stl`;
      upperLink.click();

      // Download lower
      const lowerSTL = exporter.parse(new THREE.Mesh(lowerGeom, dummyMat), { binary: true });
      const lowerLink = document.createElement('a');
      lowerLink.href = URL.createObjectURL(new Blob([lowerSTL], { type: 'application/octet-stream' }));
      lowerLink.download = `${caseName}_lower_occlusion.stl`;
      lowerLink.click();

      // Download combined
      const combinedGroup = new THREE.Group();
      combinedGroup.add(new THREE.Mesh(upperGeom, dummyMat));
      combinedGroup.add(new THREE.Mesh(lowerGeom, dummyMat));
      const combinedSTL = exporter.parse(combinedGroup, { binary: true });
      const combinedLink = document.createElement('a');
      combinedLink.href = URL.createObjectURL(new Blob([combinedSTL], { type: 'application/octet-stream' }));
      combinedLink.download = `${caseName}_occlusion_combined.stl`;
      combinedLink.click();

      console.log('✅ STLs exported');
    } catch (error) {
      console.error('STL export error:', error);
      alert('Error al exportar STL.');
    }
  }, [occlusionResult, occlusionMatrix, caseName, upperTransform]);

  const saveOcclusionSTL = useCallback(async () => {
    if (!occlusionResult || !occlusionMatrix) {
      alert('No hay oclusión generada para guardar.');
      return;
    }
    
    // Show feedback modal first as requested
    setShowFeedbackModal(true);
  }, [occlusionResult, occlusionMatrix]);

  const handleOcclusionConfirm = useCallback(async () => {
    if (!occlusionResult || !viewerRef.current) return;

    try {
      const geoms = viewerRef.current.getGeometries();
      if (!geoms) return;

      const upperCenter = new THREE.Vector3();
      const lowerCenter = new THREE.Vector3();
      geoms.upper.computeBoundingBox();
      geoms.lower.computeBoundingBox();
      geoms.upper.boundingBox!.getCenter(upperCenter);
      geoms.lower.boundingBox!.getCenter(lowerCenter);
      const facingDir = new THREE.Vector3().subVectors(upperCenter, lowerCenter).normalize();

      const upperMask = detectOcclusalVertices(geoms.upper, facingDir.clone().multiplyScalar(-1));
      const lowerMask = detectOcclusalVertices(geoms.lower, facingDir);

      const upperFP = generateArchFingerprint(geoms.upper, upperMask);
      const lowerFP = generateArchFingerprint(geoms.lower, lowerMask);
      const key = generateKnowledgeKey(upperFP, lowerFP);

      // ── 1. Save to local IndexedDB (same-session fast lookup) ──────────────
      await knowledgeBase.saveOcclusion({
        id: key,
        upperFingerprint: upperFP,
        lowerFingerprint: lowerFP,
        solution: {
          transformMatrix: occlusionResult.transformMatrix,
          occlusionOffset: { x: occlusionResult.occlusionOffset.x, y: occlusionResult.occlusionOffset.y, z: occlusionResult.occlusionOffset.z },
          occlusionRotation: {
            x: occlusionResult.occlusionRotation.x,
            y: occlusionResult.occlusionRotation.y,
            z: occlusionResult.occlusionRotation.z,
            order: occlusionResult.occlusionRotation.order
          },
        },
        metadata: {
          timestamp: Date.now(),
          verified: true,
          solveTimeMs: occlusionResult.solveTimeMs
        }
      });

      // ── 2. Auto-learn: push mathematical contact patterns to cloud ──────────
      // This runs silently in the background — no geometry is sent, only math.
      // Over thousands of cases the cloud DB accumulates arch interaction patterns
      // that make future solves faster and more accurate for everyone.
      const archType = (() => {
        const r = upperFP.dimensions.width / (upperFP.dimensions.depth || 1);
        if (r > 1.1) return 'square';
        if (r < 0.8) return 'tapered';
        return 'ovoid';
      })();

      const upperOcclusal = upperMask.reduce((s: number, v: number) => s + v, 0);
      const lowerOcclusal = lowerMask.reduce((s: number, v: number) => s + v, 0);
      const contactRatio =
        (upperOcclusal / (geoms.upper.attributes.position.count || 1) +
         lowerOcclusal / (geoms.lower.attributes.position.count || 1)) / 2;

      // Extract bite direction angles from the facing vector
      const bite_angle_x = Math.asin(Math.max(-1, Math.min(1, facingDir.z)));
      const bite_angle_y = Math.atan2(facingDir.x, facingDir.y);

      insertReferenceCase({
        case_name: `auto_${caseName}_${Date.now()}`,
        upper_vertex_count: upperFP.vertexCount,
        upper_width:        upperFP.dimensions.width,
        upper_depth:        upperFP.dimensions.depth,
        upper_height:       upperFP.dimensions.height,
        upper_z_histogram:  upperFP.zDistribution,
        upper_surface_area: upperFP.surfaceAreaApprox,
        lower_vertex_count: lowerFP.vertexCount,
        lower_width:        lowerFP.dimensions.width,
        lower_depth:        lowerFP.dimensions.depth,
        lower_height:       lowerFP.dimensions.height,
        lower_z_histogram:  lowerFP.zDistribution,
        lower_surface_area: lowerFP.surfaceAreaApprox,
        facing_dir_x:   facingDir.x,
        facing_dir_y:   facingDir.y,
        facing_dir_z:   facingDir.z,
        bite_angle_x,
        bite_angle_y,
        bite_angle_z:   occlusionResult.occlusionRotation.z,
        bite_depth:     upperCenter.distanceTo(lowerCenter),
        arch_type:      archType,
        contact_ratio:  contactRatio,
        verified:       true,
      }).then(() => {
        console.log('☁️ Patrón de contacto enviado a la nube (auto-aprendizaje)');
        setRefCount(prev => prev + 1);
      }).catch((err) => {
        // Silent fail — local save already succeeded
        console.warn('⚠️ Auto-learn cloud push failed (local save OK):', err);
      });

      console.log('🧠 Knowledge Base updated for key:', key);
      setShowFeedbackModal(false);

      // After confirmation, proceed with the actual download
      triggerDownloadSTL();
    } catch (e) {
      console.error('Error saving to Knowledge Base:', e);
      setShowFeedbackModal(false);
      triggerDownloadSTL();
    }
  }, [occlusionResult, triggerDownloadSTL, caseName]);






  if (screen === 'UPLOAD') {
    return (
      <>
        <UploadScreen onGenerate={navigateToViewer} onAdmin={() => setShowAdmin(true)} />
        {showAdmin && <AdminPanel onClose={() => setShowAdmin(false)} />}
      </>
    );
  }

  const isInWorkflow = appState === 'SOLVING';

  return (
    <div className="app-layout">
      <aside className="left-sidebar">
        <div className="logo-pin"></div>
        <div className={`icon-btn ${showHeatmap ? 'active' : ''}`} onClick={() => setShowHeatmap(!showHeatmap)} title="Alternar Mapa">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"></path>
          </svg>
        </div>


        <div className="spacer"></div>
        <div className="icon-btn" onClick={() => { setStls([]); setScreen('UPLOAD'); }}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>
            <polyline points="9 22 9 12 15 12 15 22"></polyline>
          </svg>
        </div>
      </aside>

      <main className="main-area">
        <header className="top-header">
          <div className="search-pill" style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 12px' }}>
            <span style={{ fontWeight: '600' }}>{caseName}</span>
          </div>
          <div className="top-right" style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            {appState === 'PAINTING' && (
              <span style={{ color: '#22c55e', fontSize: '0.8rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '4px' }}>
                🖌️ Modo Pintura Activo
              </span>
            )}
            {appState === 'POSITIONING' && (
              <span style={{ color: 'var(--accent-pink)', fontSize: '0.8rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '4px' }}>
                Posicionamiento Manual (Sup)
              </span>
            )}
            {appState === 'ORIENTING' && (
              <span style={{ color: 'var(--accent-pink)', fontSize: '0.8rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '4px' }}>
                Orientación Global
              </span>
            )}
            {isMemoryMatch && (
              <span style={{ color: '#4ade80', fontSize: '0.8rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '4px' }}>
                🧠 Memoria IA Activa
              </span>
            )}
            {referenceSeed && appState === 'DONE' && (
              <span style={{ color: '#60a5fa', fontSize: '0.8rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '4px' }}>
                ☁️ Ref: {referenceSeed.caseName} ({(referenceSeed.similarity * 100).toFixed(0)}%)
              </span>
            )}
            {refCount > 0 && (
              <span style={{ background: 'rgba(96,165,250,0.15)', color: '#60a5fa', fontSize: '0.75rem', fontWeight: '600', padding: '2px 8px', borderRadius: '999px', border: '1px solid rgba(96,165,250,0.3)' }}>
                ☁️ {refCount} refs
              </span>
            )}
            <span style={{ color: 'var(--accent-pink)', fontSize: '0.8rem', fontWeight: 'bold' }}>iBiteSmile AI</span>
          </div>
        </header>

        <div className="canvas-wrapper">
          <DentalAppViewer
            ref={viewerRef}
            stls={stls}
            jawOpen={jawOpen}
            appState={appState}
            occlusionMatrix={occlusionMatrix}
            isSplitView={isSplitView}
            upperTransform={upperTransform}
            onUpperTransformChange={handleUpperTransformChange}
            brushSize={brushSize}
            transformMode={transformMode}
            isCompareMode={isCompareMode}
            jawMotionMode={jawMotionMode}
            onJawMotionPhase={setJawMotionPhase}
          />



          {/* Solving Indication Overlay */}
          {appState === 'SOLVING' && (
            <div style={{
              position: 'absolute', top: 20, left: '50%', transform: 'translateX(-50%)',
              background: 'var(--bg-panel)', padding: '16px 24px', borderRadius: '8px',
              boxShadow: '0 4px 12px rgba(0,0,0,0.5)', zIndex: 100, color: 'white',
              display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px'
            }}>
              <div className="spinner" style={{ width: 24, height: 24, borderTopColor: 'var(--accent-pink)', borderRightColor: 'var(--accent-pink)', borderRadius: '50%', border: '3px solid rgba(255,255,255,0.1)', animation: 'spin 1s linear infinite' }}></div>
              <h3 style={{ margin: 0, fontSize: '1.1rem' }}>Buscando Oclusión Ideal...</h3>
              <div style={{ width: '100%', height: 4, background: '#333', borderRadius: 2, overflow: 'hidden' }}>
                <div style={{ height: '100%', width: `${solverProgress * 100}%`, background: 'var(--accent-pink)', transition: 'width 0.2s' }}></div>
              </div>
              <span style={{ fontSize: '0.9rem', color: '#aaa' }}>{solverStatus}</span>
            </div>
          )}

          {/* Results Overlay */}
          {appState === 'DONE' && occlusionResult && (
            <ProcessingOverlay
              rmse={occlusionResult.minimumDistance.toFixed(3)}
              contactPoints={occlusionResult.totalContacts}
              balanceScore={occlusionResult.balanceScore}
              solveTime={occlusionResult.solveTimeMs}
            />
          )}

          {/* Split View Before / After header labels */}
          {isSplitView && stls.length >= 2 && (
            <div
              style={{
                position: 'absolute',
                top: '18px',
                left: '50%',
                transform: 'translateX(-50%)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '6px',
                pointerEvents: 'none',
                zIndex: 15,
              }}
            >
              <span style={{ fontSize: '0.75rem', color: '#94a3b8', letterSpacing: '0.04em' }}>
                {jawMotionMode !== 'off' && jawMotionPhase
                  ? `⇄ Lateralidades en vivo · ${jawMotionPhase}`
                  : '⇄ Evaluación Oclusal'}
              </span>
              <div style={{ display: 'flex', gap: '72px', fontSize: '0.85rem', fontWeight: 600 }}>
                <span style={{ color: '#cbd5e1' }}>↙ Antes</span>
                <span style={{ color: jawMotionMode !== 'off' ? '#4ade80' : '#f472b6' }}>
                  {jawMotionMode !== 'off' ? 'Contactos Dinámicos ↘' : 'Después ↘'}
                </span>
              </div>
            </div>
          )}

          {/* Heatmap Legend */}
          {appState === 'DONE' && showHeatmap && !isSplitView && <HeatmapLegend />}

          {stls.length === 0 && (
            <div style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', textAlign: 'center', pointerEvents: 'none' }}>
              <h2 style={{ color: 'var(--text-muted)' }}>No Models Loaded</h2>
            </div>
          )}
        </div>

        <div className="right-tools">
          <div className={`tool-action ${appState === 'POSITIONING' ? 'active' : ''}`} onClick={togglePositioningMode}>
            <div className="tool-icon" style={appState === 'POSITIONING' ? { borderColor: 'var(--accent-pink)', color: 'var(--accent-pink)' } : {}}></div>
            Posicionar
          </div>
          <div className={`tool-action ${appState === 'ORIENTING' ? 'active' : ''}`} onClick={toggleOrientingMode}>
            <div className="tool-icon" style={appState === 'ORIENTING' ? { borderColor: 'var(--accent-pink)', color: 'var(--accent-pink)' } : {}}></div>
            Orientar
          </div>
          <div
            className={`tool-action ${isCompareMode ? 'active' : ''}`}
            onClick={() => {
              if (appState === 'DONE') {
                setIsCompareMode(!isCompareMode);
              } else {
                alert('Primero genera la oclusión para poder comparar.');
              }
            }}
            style={{ opacity: appState === 'DONE' ? 1 : 0.5, cursor: appState === 'DONE' ? 'pointer' : 'not-allowed' }}
          >
            <div className="tool-icon" style={isCompareMode ? { borderColor: 'var(--accent-pink)' } : {}}></div>
            Comparar
          </div>
          <div className={`tool-action ${isSplitView ? 'active' : ''}`} onClick={() => setIsSplitView(!isSplitView)}>
            <div className="tool-icon" style={isSplitView ? { borderColor: 'var(--accent-pink)' } : {}}></div>
            Split
          </div>
          <div className="tool-action active" onClick={appState === 'IDLE' ? runMICSolver : undefined}>
            <div className="tool-icon" style={{ borderColor: 'var(--accent-pink)' }}></div>
            Occlusion
          </div>
          <div className={`tool-action ${appState === 'PAINTING' ? 'active' : ''}`} onClick={() => setAppState(appState === 'PAINTING' ? 'IDLE' : 'PAINTING')}>
            <div className="tool-icon" style={appState === 'PAINTING' ? { borderColor: 'var(--accent-pink)' } : {}}></div>
            Recortar
          </div>
        </div>

        <div className="bottom-controls">
          <div className="playback-panel" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '8px' }}>
            {/* Botón Lateralidades (Guía Canina + Protrusiva automática) encima de Apertura Manual */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <button
                className={jawMotionMode !== 'off' ? 'btn-accent' : 'btn-secondary'}
                style={{
                  padding: '4px 12px',
                  fontSize: '0.78rem',
                  opacity: appState === 'DONE' ? 1 : 0.45,
                  cursor: appState === 'DONE' ? 'pointer' : 'not-allowed',
                }}
                disabled={appState !== 'DONE'}
                onClick={() => {
                  setJawOpen(0);
                  setJawMotionMode((prev) => (prev === 'off' ? 'auto' : 'off'));
                }}
                title="Ejecutar lateralidades (Guía Canina Der/Izq y Protrusiva) automáticamente"
              >
                {jawMotionMode !== 'off' ? '⏹ Detener Lateralidades' : '▶ Lateralidades'}
              </button>

              {appState === 'DONE' && jawMotionMode !== 'off' && (
                <>
                  {(
                    [
                      ['auto', 'Auto'],
                      ['right', 'Canina Der.'],
                      ['left', 'Canina Izq.'],
                      ['protrusive', 'Protrusiva'],
                    ] as [JawMotionMode, string][]
                  ).map(([modeKey, label]) => (
                    <button
                      key={modeKey}
                      onClick={() => setJawMotionMode(modeKey)}
                      style={{
                        padding: '3px 8px',
                        fontSize: '0.72rem',
                        borderRadius: '6px',
                        border: '1px solid',
                        borderColor: jawMotionMode === modeKey ? 'var(--accent-pink)' : '#444',
                        background: jawMotionMode === modeKey ? 'rgba(236, 72, 153, 0.2)' : 'transparent',
                        color: jawMotionMode === modeKey ? '#f472b6' : '#cbd5e1',
                        cursor: 'pointer',
                      }}
                    >
                      {label}
                    </button>
                  ))}
                  {jawMotionPhase && (
                    <span style={{ fontSize: '0.74rem', color: '#4ade80', marginLeft: '4px', fontWeight: 500 }}>
                      • {jawMotionPhase}
                    </span>
                  )}
                </>
              )}
            </div>

            <div className="slider-container" style={{ width: '100%', maxWidth: '400px' }}>
              <span className="slider-label">Apertura Manual</span>
              <div style={{ position: 'relative', flexGrow: 1, display: 'flex', alignItems: 'center' }}>
                <div className="slider-track-fill" style={{ width: `${jawOpen}%` }}></div>
                <input
                  type="range"
                  className="custom-slider"
                  min="0"
                  max="100"
                  value={jawOpen}
                  onChange={(e) => {
                    if (jawMotionMode !== 'off') setJawMotionMode('off');
                    setJawOpen(Number(e.target.value));
                  }}
                  disabled={isInWorkflow || appState === 'POSITIONING' || appState === 'ORIENTING'}
                />
              </div>
            </div>
          </div>

          <div className="action-buttons">
            {appState === 'PAINTING' ? (
              <div style={{ display: 'flex', gap: '8px', marginRight: '16px' }}>
                <span className="slider-label" style={{ minWidth: 'auto', alignSelf: 'center', marginRight: '8px' }}>Pincel: {brushSize}</span>
                <input
                  type="range"
                  min="1"
                  max="20"
                  value={brushSize}
                  onChange={(e) => setBrushSize(Number(e.target.value))}
                  style={{ width: '100px', alignSelf: 'center', marginRight: '16px' }}
                />
                <button className="btn-accent" onClick={runClipping}>
                  Recortar
                </button>
                <button className="btn-secondary" onClick={() => setAppState('IDLE')}>
                  Aceptar
                </button>
              </div>
            ) : (appState === 'POSITIONING' || appState === 'ORIENTING') ? (
              <div style={{ display: 'flex', gap: '8px', marginRight: '16px', alignItems: 'center' }}>
                {appState === 'POSITIONING' && (
                  <>
                    <button
                      className={transformMode === 'translate' ? 'btn-accent' : 'btn-secondary'}
                      onClick={() => setTransformMode('translate')}
                      title="Mover maxilar superior (flechas)"
                    >
                      ↔️ Mover
                    </button>
                    <button
                      className={transformMode === 'rotate' ? 'btn-accent' : 'btn-secondary'}
                      onClick={() => setTransformMode('rotate')}
                      title="Rotar maxilar superior (aros)"
                    >
                      🔄 Rotar
                    </button>
                    <button
                      className="btn-secondary"
                      onClick={() => setUpperTransform(undefined)}
                      title="Volver a la posición original"
                    >
                      ↺ Resetear
                    </button>
                    <button
                      className="btn-accent"
                      style={{ padding: '0 32px', fontSize: '1.05rem' }}
                      onClick={acceptPosition}
                    >
                      Aceptar Posición
                    </button>
                  </>
                )}
                {appState === 'ORIENTING' && (
                  <button
                    className="btn-accent"
                    style={{ padding: '0 40px', fontSize: '1.1rem', background: 'var(--accent-pink)', borderColor: 'var(--accent-pink)' }}
                    onClick={acceptOrientation}
                  >
                    Aceptar Orientación
                  </button>
                )}
              </div>
            ) : (
              <>
                <button className="btn-secondary" onClick={() => { setStls([]); setScreen('UPLOAD'); }}>
                  Nuevo Caso
                </button>
                <button
                  className="btn-accent"
                  style={{ padding: '0 40px', fontSize: '1.1rem' }}
                  onClick={runMICSolver}
                  disabled={appState === 'SOLVING' || stls.length < 2}
                >
                  Generar Oclusión
                </button>
                <button
                  className="btn-accent"
                  onClick={saveOcclusionSTL}
                  disabled={appState !== 'DONE' || !occlusionResult}
                  style={{ opacity: appState === 'DONE' ? 1 : 0.5 }}
                >
                  Guardar STL
                </button>
              </>
            )}
          </div>
        </div>
      </main>

      <OcclusionFeedbackModal
        visible={showFeedbackModal}
        onConfirm={handleOcclusionConfirm}
        onReject={() => setShowFeedbackModal(false)}
      />
      {showAdmin && <AdminPanel onClose={() => setShowAdmin(false)} />}
    </div>
  );
}

export default App;
