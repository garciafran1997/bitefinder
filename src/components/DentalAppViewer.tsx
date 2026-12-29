import { Suspense, useEffect, useMemo, useRef, forwardRef, useImperativeHandle, useState } from 'react';
import { Canvas, useFrame, useLoader, useThree } from '@react-three/fiber';
import { OrbitControls, Environment, Html, TransformControls as DreiTransformControls } from '@react-three/drei';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import * as THREE from 'three';
import STLModel from './STLModel';
import {
    buildExcursionTables,
    bakeKeyframeHeatmap,
    sampleExcursionFrame,
    applyBakedKeyframeHeatmap,
    type ExcursionTables,
} from '../engine/dynamicOcclusion';

type AppState = 'IDLE' | 'POSITIONING' | 'ORIENTING' | 'PAINTING' | 'PRE_ALIGN' | 'SOLVING' | 'DONE';
export type JawMotionMode = 'off' | 'auto' | 'right' | 'left' | 'protrusive';

export interface DentalViewerRef {
    bakeOrientation: () => void;
    getGeometries: () => { upper: THREE.BufferGeometry; lower: THREE.BufferGeometry } | null;
    updateHeatmaps: (upper: Float32Array, lower: Float32Array) => void;
    clipPaintedAreas: () => boolean;
}

interface DentalViewer3DProps {
    stls: string[];
    jawOpen: number;
    appState: AppState;
    paintedMaskLower?: Uint8Array | null;
    brushSize?: number;
    transformMode?: 'translate' | 'rotate';
    occlusionMatrix?: number[] | null;
    isSplitView?: boolean;
    upperTransform?: { position: [number, number, number]; rotation: [number, number, number] };
    onUpperTransformChange?: (pos: THREE.Vector3, rot: THREE.Euler) => void;
    isCompareMode?: boolean;
    printableGeoms?: { upper: THREE.BufferGeometry | null, lower: THREE.BufferGeometry | null };
    showPrintable?: boolean;
    jawMotionMode?: JawMotionMode;
    onJawMotionPhase?: (phaseLabel: string) => void;
}

function CameraHandler({ isSplitView }: { isSplitView: boolean }) {
    const { camera, controls } = useThree();

    useEffect(() => {
        if (isSplitView) {
            // BiteFinder-style Split View: front-facing camera looking straight at both open arches (Before | After)
            camera.position.set(0, 0, 215);
            camera.up.set(0, 1, 0);
            camera.lookAt(0, 0, 0);
            if (controls) (controls as any).update();
        } else {
            // Vestibular (buccal) view: front-facing, Z-forward
            camera.position.set(0, 0, 180);
            camera.up.set(0, 1, 0);
            camera.lookAt(0, 0, 0);
            if (controls) (controls as any).update();
        }
    }, [isSplitView, camera, controls]);

    return null;
}

/**
 * UpperJawWithTransform - Wraps upper jaw in TransformControls when in POSITIONING state
 */
function UpperJawWithTransform({
    geometry,
    position,
    rotation,
    appState,
    onTransformChange,
    stlUrl,
    transformMode,
    brushSize,
}: {
    geometry: THREE.BufferGeometry;
    position: [number, number, number];
    rotation: [number, number, number];
    appState: AppState;
    brushSize?: number;
    onTransformChange?: (pos: THREE.Vector3, rot: THREE.Euler) => void;
    stlUrl: string;
    transformMode?: 'translate' | 'rotate';
}) {
    const groupRef = useRef<THREE.Group>(null);
    const controlsRef = useRef<any>(null);

    // Report transform changes ONLY when dragging ends
    useEffect(() => {
        if (!controlsRef.current || !onTransformChange) return;
        const controls = controlsRef.current;

        const handleDragChange = (event: any) => {
            // event.value is true when dragging starts, false when it ends
            if (!event.value && groupRef.current) {
                // Ensure state saves immediately upon releasing mouse
                onTransformChange(
                    groupRef.current.position.clone(),
                    groupRef.current.rotation.clone()
                );
            }
        };

        controls.addEventListener('dragging-changed', handleDragChange);
        return () => controls.removeEventListener('dragging-changed', handleDragChange);
    }, [onTransformChange, appState]);

    return (
        <>
            <group ref={groupRef} position={position} rotation={rotation}>
                <STLModel
                    key={stlUrl}
                    geometry={geometry}
                    position={[0, 0, 0]}
                    rotation={[0, 0, 0]}
                    appState={appState}
                    isUpperJaw={true}
                    brushSize={brushSize}
                />
            </group>

            {appState === 'POSITIONING' && (
                <DreiTransformControls
                    ref={controlsRef}
                    object={groupRef as any}
                    mode={transformMode || 'translate'}
                    size={0.8}
                />
            )}
        </>
    );
}


const LoadedModels = forwardRef<DentalViewerRef, {
    stls: string[];
    jawOpen: number;
    appState: AppState;
    occlusionMatrix?: number[] | null;
    isSplitView?: boolean;
    upperTransform?: { position: [number, number, number]; rotation: [number, number, number] };
    onUpperTransformChange?: (pos: THREE.Vector3, rot: THREE.Euler) => void;
    brushSize?: number;
    transformMode?: 'translate' | 'rotate';
    isCompareMode?: boolean;
    jawMotionMode?: JawMotionMode;
    onJawMotionPhase?: (phaseLabel: string) => void;
}>(({
    stls,
    jawOpen,
    appState,
    occlusionMatrix = null,
    isSplitView = false,
    upperTransform,
    onUpperTransformChange,
    brushSize = 5,
    transformMode,
    isCompareMode = false,
    jawMotionMode = 'off',
    onJawMotionPhase,
}, ref) => {
    const geometries = useLoader(STLLoader, stls);
    const [refreshKey, setRefreshKey] = useState(0);
    const orientGroupRef = useRef<THREE.Group>(null);
    const lowerMotionGroupRef = useRef<THREE.Group>(null);
    const motionTimeRef = useRef(0);
    const lastBakedKeyRef = useRef('');
    const lastPhaseRef = useRef('');
    const excursionTablesRef = useRef<ExcursionTables | null>(null);
    const savedMipHeatmapRef = useRef<{ upper: Float32Array; lower: Float32Array } | null>(null);

    // Invalidate cached excursion trajectories whenever occlusion or STLs change
    useEffect(() => {
        excursionTablesRef.current = null;
        savedMipHeatmapRef.current = null;
        lastBakedKeyRef.current = '';
    }, [occlusionMatrix, stls, upperTransform]);

    // Silently pre-compute contact-guided trajectories & heatmaps in the background
    // as soon as occlusion finishes (appState === 'DONE'), so clicking Lateralidades is instant!
    useEffect(() => {
        if (appState !== 'DONE' || isSplitView || geometries.length < 2) return;
        let cancelled = false;

        // Yield 250ms so the final MIP frame renders cleanly first
        const startTimer = setTimeout(() => {
            if (cancelled) return;

            if (!savedMipHeatmapRef.current) {
                const uAttr = geometries[0].attributes.contactDistance as THREE.BufferAttribute | undefined;
                const lAttr = geometries[1].attributes.contactDistance as THREE.BufferAttribute | undefined;
                if (uAttr && lAttr) {
                    savedMipHeatmapRef.current = {
                        upper: new Float32Array(uAttr.array as Float32Array),
                        lower: new Float32Array(lAttr.array as Float32Array),
                    };
                }
            }

            if (!excursionTablesRef.current) {
                const upperMat = new THREE.Matrix4().compose(
                    new THREE.Vector3(...(upperTransform ? upperTransform.position : [0, 0, 0])),
                    new THREE.Quaternion().setFromEuler(
                        new THREE.Euler(...(upperTransform ? upperTransform.rotation : [0, 0, 0]))
                    ),
                    new THREE.Vector3(1, 1, 1)
                );
                if (occlusionMatrix && !isCompareMode) {
                    const occInv = new THREE.Matrix4().fromArray(occlusionMatrix).invert();
                    upperMat.premultiply(occInv);
                }
                excursionTablesRef.current = buildExcursionTables(
                    geometries[0],
                    geometries[1],
                    upperMat
                );
            }

            const tables = excursionTablesRef.current;
            const queue = [...tables.right, ...tables.left, ...tables.protrusive];
            let idx = 0;

            const bakeNext = () => {
                if (cancelled || idx >= queue.length) return;
                const kf = queue[idx++];
                if (!kf.upperDists || !kf.lowerDists) {
                    bakeKeyframeHeatmap(geometries[0], geometries[1], tables, kf);
                }
                // Give the browser 20ms breathing room between keyframes so UI stays 60 FPS
                setTimeout(bakeNext, 20);
            };
            setTimeout(bakeNext, 20);
        }, 250);

        return () => {
            cancelled = true;
            clearTimeout(startTimer);
        };
    }, [appState, isSplitView, geometries, occlusionMatrix, upperTransform, isCompareMode]);

    // Reset animation clock on mode switch and restore MIP heatmap on motion stop
    useEffect(() => {
        motionTimeRef.current = 0;
        lastBakedKeyRef.current = '';

        if (jawMotionMode === 'off') {
            if (lowerMotionGroupRef.current) {
                lowerMotionGroupRef.current.position.set(0, 0, 0);
                lowerMotionGroupRef.current.rotation.set(0, 0, 0);
            }
            // Restore original static MIP contact heatmap
            if (savedMipHeatmapRef.current && geometries.length >= 2) {
                const uAttr = geometries[0].attributes.contactDistance as THREE.BufferAttribute | undefined;
                const lAttr = geometries[1].attributes.contactDistance as THREE.BufferAttribute | undefined;
                if (uAttr && uAttr.array.length === savedMipHeatmapRef.current.upper.length) {
                    (uAttr.array as Float32Array).set(savedMipHeatmapRef.current.upper);
                    uAttr.needsUpdate = true;
                }
                if (lAttr && lAttr.array.length === savedMipHeatmapRef.current.lower.length) {
                    (lAttr.array as Float32Array).set(savedMipHeatmapRef.current.lower);
                    lAttr.needsUpdate = true;
                }
            }
            if (lastPhaseRef.current !== '') {
                lastPhaseRef.current = '';
                onJawMotionPhase?.('');
            }
        }
    }, [jawMotionMode, geometries, onJawMotionPhase]);

    // Locked 60 FPS contact-guided mandibular excursions + instant pre-baked heatmap swaps (< 0.1 ms)
    useFrame((_, delta) => {
        const grp = lowerMotionGroupRef.current;
        if (!grp) return;

        if (jawMotionMode === 'off' || appState !== 'DONE' || isSplitView) {
            if (grp.position.lengthSq() > 0 || grp.rotation.x !== 0 || grp.rotation.y !== 0 || grp.rotation.z !== 0) {
                grp.position.set(0, 0, 0);
                grp.rotation.set(0, 0, 0);
            }
            return;
        }

        const tables = excursionTablesRef.current;
        if (!tables || geometries.length < 2) return;

        const dt = Math.min(delta, 0.05);
        motionTimeRef.current += dt;

        const phaseDuration = 3.8; // seconds per excursion (out to canine/incisal contact + back to MIP)

        let activePhase: 'right' | 'left' | 'protrusive';
        let localT: number;

        if (jawMotionMode === 'auto') {
            const totalCycle = phaseDuration * 3;
            const cyc = motionTimeRef.current % totalCycle;
            if (cyc < phaseDuration) {
                activePhase = 'right';
                localT = cyc / phaseDuration;
            } else if (cyc < phaseDuration * 2) {
                activePhase = 'left';
                localT = (cyc - phaseDuration) / phaseDuration;
            } else {
                activePhase = 'protrusive';
                localT = (cyc - phaseDuration * 2) / phaseDuration;
            }
        } else {
            activePhase = jawMotionMode;
            localT = (motionTimeRef.current % phaseDuration) / phaseDuration;
        }

        // Smooth ease-in-out fraction u in [0, 1] -> glides from MIP out along tooth guidance and back
        const u = 0.5 * (1 - Math.cos(localT * Math.PI * 2));

        const table =
            activePhase === 'right'
                ? tables.right
                : activePhase === 'left'
                    ? tables.left
                    : tables.protrusive;

        const { frame, nearestIdx } = sampleExcursionFrame(table, u);
        grp.position.set(frame.tx, frame.ty, frame.tz);
        grp.rotation.set(frame.rx, frame.ry, frame.rz);

        // Apply pre-baked keyframe heatmap only when keyframe changes (< 0.1 ms, zero stutter!)
        const key = `${activePhase}_${nearestIdx}`;
        if (key !== lastBakedKeyRef.current) {
            const applied = applyBakedKeyframeHeatmap(
                geometries[0],
                geometries[1],
                tables,
                table[nearestIdx]
            );
            if (applied) {
                lastBakedKeyRef.current = key;
            }
        }

        const label =
            activePhase === 'right'
                ? 'Guía Canina Derecha'
                : activePhase === 'left'
                    ? 'Guía Canina Izquierda'
                    : 'Protrusiva (Guía Incisal)';

        if (label !== lastPhaseRef.current) {
            lastPhaseRef.current = label;
            onJawMotionPhase?.(label);
        }
    });

    // Compute centering offset once based on initial geometries
    const groupOffset = useMemo(() => {
        const box = new THREE.Box3();
        for (const geom of geometries) {
            geom.computeBoundingBox();
            if (geom.boundingBox) {
                box.union(geom.boundingBox);
            }
        }
        const center = new THREE.Vector3();
        box.getCenter(center);
        return [-center.x, -center.y, -center.z] as [number, number, number];
    }, [geometries, refreshKey]);

    // Per-arch centering offsets so Split View lays both arches on the exact same plane
    const archOffsets = useMemo(() => {
        return geometries.map((geom) => {
            geom.computeBoundingBox();
            const c = new THREE.Vector3();
            geom.boundingBox?.getCenter(c);
            return [-c.x, -c.y, -c.z] as [number, number, number];
        });
    }, [geometries, refreshKey]);

    useImperativeHandle(ref, () => ({
        bakeOrientation: () => {
            if (!orientGroupRef.current) return;

            // The user-adjusted orientation matrix
            const orientMatrix = orientGroupRef.current.matrix.clone();

            // The centering matrix that aligns the original STL to [0,0,0]
            const centerMatrix = new THREE.Matrix4().makeTranslation(groupOffset[0], groupOffset[1], groupOffset[2]);

            // The true combined transform
            const finalMatrix = new THREE.Matrix4().multiplyMatrices(orientMatrix, centerMatrix);

            geometries.forEach(geom => {
                geom.applyMatrix4(finalMatrix);
                geom.computeBoundingBox();
                geom.computeVertexNormals();

                // Rebuild the raycasting BVH tree since the vertices have permanently moved
                // @ts-ignore
                if (geom.boundsTree && geom.disposeBoundsTree) {
                    // @ts-ignore
                    geom.disposeBoundsTree();
                }
                // @ts-ignore
                if (geom.computeBoundsTree) {
                    // @ts-ignore
                    geom.computeBoundsTree();
                }
            });

            // Reset orient group completely
            orientGroupRef.current.position.set(0, 0, 0);
            orientGroupRef.current.rotation.set(0, 0, 0);
            orientGroupRef.current.scale.set(1, 1, 1);
            orientGroupRef.current.updateMatrix();

            // Trigger recomputation of the centering box
            setRefreshKey(prev => prev + 1);
        },
        getGeometries: () => {
            if (geometries.length < 2) return null;

            const upper = geometries[0].clone();
            const lower = geometries[1].clone();

            if (orientGroupRef.current) {
                // Ensure the world matrix is up-to-date before cloning orientation
                orientGroupRef.current.updateMatrixWorld(true);

                // Apply the current orientation to the clones
                const orientMatrix = orientGroupRef.current.matrix.clone();
                const centerMatrix = new THREE.Matrix4().makeTranslation(groupOffset[0], groupOffset[1], groupOffset[2]);
                const combined = new THREE.Matrix4().multiplyMatrices(orientMatrix, centerMatrix);

                upper.applyMatrix4(combined);
                lower.applyMatrix4(combined);
            }

            return { upper, lower };
        },
        updateHeatmaps: (upperDist: Float32Array, lowerDist: Float32Array) => {
            if (geometries.length < 2) return;

            const upper = geometries[0];
            const lower = geometries[1];

            upper.setAttribute('contactDistance', new THREE.BufferAttribute(upperDist, 1));
            upper.attributes.contactDistance.needsUpdate = true;

            lower.setAttribute('contactDistance', new THREE.BufferAttribute(lowerDist, 1));
            lower.attributes.contactDistance.needsUpdate = true;
        },
        clipPaintedAreas: () => {
            let clippedAny = false;

            for (const geom of geometries) {
                const paintedAttr = geom.attributes.paintedFlag as THREE.BufferAttribute | undefined;
                const posAttr = geom.attributes.position as THREE.BufferAttribute | undefined;
                if (!paintedAttr || !posAttr) continue;

                const mask = paintedAttr.array as Float32Array;
                let hasPainted = false;
                for (let i = 0; i < mask.length; i++) {
                    if (mask[i] > 0.5) {
                        hasPainted = true;
                        break;
                    }
                }
                if (!hasPainted) continue;

                const posArr = posAttr.array as Float32Array;
                const normAttr = geom.attributes.normal as THREE.BufferAttribute | undefined;
                const normArr = normAttr ? (normAttr.array as Float32Array) : null;

                // Filter out triangles that touch any painted vertex
                const keptPositions: number[] = [];
                const keptNormals: number[] = [];

                if (geom.index) {
                    const idxArr = geom.index.array;
                    for (let i = 0; i < idxArr.length; i += 3) {
                        const a = idxArr[i];
                        const b = idxArr[i + 1];
                        const c = idxArr[i + 2];
                        if (mask[a] <= 0.5 && mask[b] <= 0.5 && mask[c] <= 0.5) {
                            keptPositions.push(
                                posArr[a * 3], posArr[a * 3 + 1], posArr[a * 3 + 2],
                                posArr[b * 3], posArr[b * 3 + 1], posArr[b * 3 + 2],
                                posArr[c * 3], posArr[c * 3 + 1], posArr[c * 3 + 2]
                            );
                            if (normArr) {
                                keptNormals.push(
                                    normArr[a * 3], normArr[a * 3 + 1], normArr[a * 3 + 2],
                                    normArr[b * 3], normArr[b * 3 + 1], normArr[b * 3 + 2],
                                    normArr[c * 3], normArr[c * 3 + 1], normArr[c * 3 + 2]
                                );
                            }
                        }
                    }
                    geom.setIndex(null);
                } else {
                    const vertCount = posAttr.count;
                    for (let i = 0; i + 2 < vertCount; i += 3) {
                        if (mask[i] <= 0.5 && mask[i + 1] <= 0.5 && mask[i + 2] <= 0.5) {
                            const i0 = i * 3;
                            keptPositions.push(
                                posArr[i0], posArr[i0 + 1], posArr[i0 + 2],
                                posArr[i0 + 3], posArr[i0 + 4], posArr[i0 + 5],
                                posArr[i0 + 6], posArr[i0 + 7], posArr[i0 + 8]
                            );
                            if (normArr) {
                                keptNormals.push(
                                    normArr[i0], normArr[i0 + 1], normArr[i0 + 2],
                                    normArr[i0 + 3], normArr[i0 + 4], normArr[i0 + 5],
                                    normArr[i0 + 6], normArr[i0 + 7], normArr[i0 + 8]
                                );
                            }
                        }
                    }
                }

                const newVertCount = keptPositions.length / 3;
                if (newVertCount === 0) continue;

                geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(keptPositions), 3));
                geom.attributes.position.needsUpdate = true;
                if (keptNormals.length === keptPositions.length) {
                    geom.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(keptNormals), 3));
                    geom.attributes.normal.needsUpdate = true;
                } else {
                    geom.computeVertexNormals();
                }

                geom.setAttribute('paintedFlag', new THREE.BufferAttribute(new Float32Array(newVertCount), 1));
                geom.setAttribute('occlusalFlag', new THREE.BufferAttribute(new Float32Array(newVertCount), 1));
                geom.setAttribute('contactDistance', new THREE.BufferAttribute(new Float32Array(newVertCount).fill(999.0), 1));
                geom.attributes.paintedFlag.needsUpdate = true;
                geom.attributes.occlusalFlag.needsUpdate = true;
                geom.attributes.contactDistance.needsUpdate = true;

                geom.computeBoundingBox();
                geom.computeBoundingSphere();

                // Rebuild BVH on the real rendered geometry
                // @ts-ignore
                if (geom.boundsTree && geom.disposeBoundsTree) geom.disposeBoundsTree();
                // @ts-ignore
                if (geom.computeBoundsTree) geom.computeBoundsTree();

                clippedAny = true;
            }

            return clippedAny;
        }
    }), [geometries, groupOffset]);

    return (
        <>
            <group ref={orientGroupRef}>
                {isSplitView && geometries.length >= 2 ? (
                    /* BiteFinder-style Split View:
                       Left column = Before (clean) | Right column = After (with contact heatmap)
                       Top row = Upper arch open (incisors UP) | Bottom row = Lower arch open (incisors DOWN) */
                    <group>
                        {/* LEFT COLUMN — ANTES (Before, without heatmap) */}
                        <group position={[-46, 32, 0]} rotation={[-Math.PI / 2, 0, 0]}>
                            <group position={archOffsets[0] ?? groupOffset}>
                                <STLModel
                                    key={`${stls[0]}-split-before`}
                                    geometry={geometries[0]}
                                    position={[0, 0, 0]}
                                    rotation={[0, 0, 0]}
                                    appState={appState}
                                    isUpperJaw={true}
                                    brushSize={brushSize}
                                    forceHideHeatmap={true}
                                />
                            </group>
                        </group>
                        <group position={[-46, -32, 0]} rotation={[Math.PI / 2, 0, 0]}>
                            <group position={archOffsets[1] ?? groupOffset}>
                                <STLModel
                                    key={`${stls[1]}-split-before`}
                                    geometry={geometries[1]}
                                    position={[0, 0, 0]}
                                    rotation={[0, 0, 0]}
                                    appState={appState}
                                    isUpperJaw={false}
                                    brushSize={brushSize}
                                    forceHideHeatmap={true}
                                />
                            </group>
                        </group>

                        {/* RIGHT COLUMN — DESPUÉS (After, with contact heatmap) */}
                        <group position={[46, 32, 0]} rotation={[-Math.PI / 2, 0, 0]}>
                            <group position={archOffsets[0] ?? groupOffset}>
                                <STLModel
                                    key={`${stls[0]}-split-after`}
                                    geometry={geometries[0]}
                                    position={[0, 0, 0]}
                                    rotation={[0, 0, 0]}
                                    appState={appState}
                                    isUpperJaw={true}
                                    brushSize={brushSize}
                                    forceHideHeatmap={false}
                                />
                            </group>
                        </group>
                        <group position={[46, -32, 0]} rotation={[Math.PI / 2, 0, 0]}>
                            <group position={archOffsets[1] ?? groupOffset}>
                                <STLModel
                                    key={`${stls[1]}-split-after`}
                                    geometry={geometries[1]}
                                    position={[0, 0, 0]}
                                    rotation={[0, 0, 0]}
                                    appState={appState}
                                    isUpperJaw={false}
                                    brushSize={brushSize}
                                    forceHideHeatmap={false}
                                />
                            </group>
                        </group>
                    </group>
                ) : (
                    <group position={groupOffset}>
                        {geometries.map((geometry, i) => {
                            const isLower = i === 1;
                            const jawMargin = jawOpen * 0.2;

                            let position: [number, number, number] = [0, 0, 0];
                            let rotation: [number, number, number] = [0, 0, 0];

                            if (isLower) {
                                position = [0, -jawMargin, 0];
                                rotation = [0, 0, 0];
                            } else {
                                // Base transform for upper jaw (manual positioning)
                                const baseMatrix = new THREE.Matrix4().compose(
                                    new THREE.Vector3(...(upperTransform ? upperTransform.position : [0, 0, 0])),
                                    new THREE.Quaternion().setFromEuler(new THREE.Euler(...(upperTransform ? upperTransform.rotation : [0, 0, 0]))),
                                    new THREE.Vector3(1, 1, 1)
                                );

                                // When MIC solver finishes, apply the INVERSE of the solver's lower jaw transform
                                // IF NOT IN COMPARE MODE (Compare mode shows the "Before" state)
                                if (appState === 'DONE' && occlusionMatrix && !isCompareMode) {
                                    const occMat = new THREE.Matrix4().fromArray(occlusionMatrix).invert();
                                    baseMatrix.premultiply(occMat);
                                }

                                const pos = new THREE.Vector3();
                                const quat = new THREE.Quaternion();
                                const scale = new THREE.Vector3();
                                baseMatrix.decompose(pos, quat, scale);
                                const euler = new THREE.Euler().setFromQuaternion(quat);

                                position = [pos.x, pos.y, pos.z];
                                rotation = [euler.x, euler.y, euler.z];
                            }

                            if (!isLower) {
                                // Upper jaw with optional TransformControls
                                return (
                                    <UpperJawWithTransform
                                        key={stls[i]}
                                        geometry={geometry}
                                        position={position}
                                        rotation={rotation}
                                        appState={appState}
                                        brushSize={brushSize}
                                        onTransformChange={onUpperTransformChange}
                                        stlUrl={stls[i]}
                                        transformMode={transformMode}
                                    />
                                );
                            }

                            return (
                                <group key={stls[i]} ref={lowerMotionGroupRef}>
                                    <STLModel
                                        geometry={geometry}
                                        position={position}
                                        rotation={rotation}
                                        appState={appState}
                                        isUpperJaw={false}
                                        brushSize={brushSize}
                                    />
                                </group>
                            );
                        })}
                    </group>
                )}

            </group>

            {appState === 'ORIENTING' && (
                <DreiTransformControls
                    key="orient-controls"
                    object={orientGroupRef as any}
                    mode={transformMode || 'translate'}
                    size={0.8}
                />
            )}
        </>
    );
});

const DentalAppViewer = forwardRef<DentalViewerRef, DentalViewer3DProps>(({
    stls,
    jawOpen,
    appState = 'IDLE',
    occlusionMatrix = null,
    isSplitView = false,
    upperTransform,
    onUpperTransformChange,
    brushSize,
    transformMode = 'translate',
    isCompareMode = false,
    jawMotionMode = 'off',
    onJawMotionPhase,
}, ref) => {
    const hasStls = stls.length > 0;

    return (
        <Canvas
            shadows
            camera={{ position: [0, 0, 180], fov: 45 }}
            gl={{ antialias: true, preserveDrawingBuffer: true }}
            onContextMenu={(e) => {
                if (appState === 'PAINTING') {
                    e.preventDefault();
                    e.stopPropagation();
                }
            }}
            onPointerMissed={() => {
                if (appState === 'PAINTING') console.log('Pointer missed mesh during painting');
            }}
            style={{ cursor: appState === 'PAINTING' ? 'crosshair' : 'auto' }}
        >
            <CameraHandler isSplitView={isSplitView} />
            <OrbitControls
                makeDefault
                minDistance={10}
                maxDistance={500}
                enabled={appState !== 'POSITIONING' && appState !== 'ORIENTING'}
                enablePan={appState !== 'PAINTING'}
            />
            <Environment preset="studio" />

            <color attach="background" args={['#181818']} />

            <ambientLight intensity={0.6} />
            <directionalLight
                position={[100, 100, 100]}
                intensity={1.2}
                castShadow
                shadow-mapSize={[2048, 2048]}
                shadow-camera-left={-100}
                shadow-camera-right={100}
                shadow-camera-top={100}
                shadow-camera-bottom={-100}
            />
            <directionalLight position={[-100, 50, -50]} intensity={0.4} color="#ffffff" />
            <pointLight position={[0, -50, 0]} intensity={0.5} color="#444444" />

            {hasStls ? (
                <Suspense fallback={
                    <Html center>
                        <div style={{ color: 'var(--accent-pink)', padding: '20px', background: 'var(--bg-panel)', borderRadius: '8px', border: '1px solid #444', textAlign: 'center', width: '200px' }}>
                            <h3>Organizando Dinámica...</h3>
                        </div>
                    </Html>
                }>
                    <LoadedModels
                        ref={ref}
                        stls={stls}
                        jawOpen={jawOpen}
                        appState={appState}
                        occlusionMatrix={occlusionMatrix}
                        isSplitView={isSplitView}
                        upperTransform={upperTransform}
                        onUpperTransformChange={onUpperTransformChange}
                        brushSize={brushSize}
                        transformMode={transformMode}
                        isCompareMode={isCompareMode}
                        jawMotionMode={jawMotionMode}
                        onJawMotionPhase={onJawMotionPhase}
                    />
                </Suspense>
            ) : null}
        </Canvas>
    );
});

export default DentalAppViewer;
