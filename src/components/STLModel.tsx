import { useMemo, useEffect, useRef, useCallback } from 'react';
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import * as THREE from 'three';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';

// Monkey-patch THREE at the module level
// @ts-ignore
THREE.BufferGeometry.prototype.boundsTree = null;
// @ts-ignore
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
// @ts-ignore
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
// @ts-ignore
THREE.Mesh.prototype.raycast = acceleratedRaycast;

type AppState = 'IDLE' | 'POSITIONING' | 'ORIENTING' | 'PAINTING' | 'PRE_ALIGN' | 'SOLVING' | 'DONE';

interface STLModelProps {
    geometry: THREE.BufferGeometry;
    position: [number, number, number];
    rotation: [number, number, number];
    appState: AppState;
    isUpperJaw: boolean;
    brushSize?: number;
    forceHideHeatmap?: boolean;
}

export default function STLModel({
    geometry,
    position,
    rotation,
    appState,
    isUpperJaw,
    brushSize = 5,
    forceHideHeatmap = false,
}: STLModelProps) {
    const meshRef = useRef<THREE.Mesh>(null);
    const cursorRef = useRef<THREE.Mesh>(null);
    const isPaintingRef = useRef(false);
    const { invalidate } = useThree(); // WebGL explicit frame trigger

    const styles = useMemo(() => {
        return {
            color: new THREE.Color('#a89070'),
            roughness: 0.15,
            metalness: 0.08,
            envMapIntensity: 1.2
        };
    }, []);

    const uniforms = useMemo(() => ({
        uColor: { value: styles.color },
        uShowHeatmap: { value: 0.0 },
        uShowOcclusal: { value: 0.0 },
        uShowPainted: { value: 0.0 },
    }), [styles]);

    // Update uniforms based on app state
    useEffect(() => {
        uniforms.uShowHeatmap.value = (appState === 'DONE' && !forceHideHeatmap) ? 1.0 : 0.0;
        uniforms.uShowOcclusal.value = (appState === 'PRE_ALIGN') ? 1.0 : 0.0;
        uniforms.uShowPainted.value = (appState === 'PAINTING' || appState === 'PRE_ALIGN') ? 1.0 : 0.0;
    }, [appState, forceHideHeatmap, uniforms]);

    // Build BVH and initialize vertex attributes
    useEffect(() => {
        // @ts-ignore
        if (!geometry.boundsTree) {
            // @ts-ignore
            geometry.computeBoundsTree();
        }

        if (!geometry.attributes.normal) {
            geometry.computeVertexNormals();
        }

        // Initialize contactDistance attribute (for heatmap)
        if (!geometry.attributes.contactDistance) {
            const count = geometry.attributes.position.count;
            geometry.setAttribute('contactDistance', new THREE.BufferAttribute(
                new Float32Array(count).fill(999.0), 1
            ));
        }

        // Initialize occlusalFlag attribute (for auto-detected occlusal face highlighting)
        if (!geometry.attributes.occlusalFlag) {
            const count = geometry.attributes.position.count;
            const normals = geometry.attributes.normal;
            const flags = new Float32Array(count);
            const normalThreshold = 0.2;

            for (let i = 0; i < count; i++) {
                const ny = normals.getY(i);
                if (isUpperJaw) {
                    flags[i] = ny < -normalThreshold ? 1.0 : 0.0;
                } else {
                    flags[i] = ny > normalThreshold ? 1.0 : 0.0;
                }
            }

            geometry.setAttribute('occlusalFlag', new THREE.BufferAttribute(flags, 1));
        }

        // Initialize paintedFlag attribute (for user-painted occlusal faces)
        if (!geometry.attributes.paintedFlag) {
            const count = geometry.attributes.position.count;
            geometry.setAttribute('paintedFlag', new THREE.BufferAttribute(
                new Float32Array(count), 1
            ));
        }
    }, [geometry, isUpperJaw]);

    // ─── Painting Handlers ───────────────────────────────────────────────────
    const paintAtPoint = useCallback((event: ThreeEvent<PointerEvent>, isPainting: boolean) => {
        if (appState !== 'PAINTING' || !meshRef.current) return;
        if (!event.face || event.faceIndex === undefined) return;

        // The hit point from raycaster is in world space.
        // Transform it to local space to avoid transforming every vertex.
        const localPoint = meshRef.current.worldToLocal(event.point.clone());
        const posAttr = geometry.attributes.position;
        const paintedAttr = geometry.attributes.paintedFlag as THREE.BufferAttribute;
        if (!paintedAttr) return;

        const posArray = posAttr.array as Float32Array;
        const paintedArray = paintedAttr.array as Float32Array;

        // Use squared radius for faster mathematical comparison
        const radiusSq = brushSize * brushSize;
        const lx = localPoint.x, ly = localPoint.y, lz = localPoint.z;

        let needsUpdate = false;

        // Extremely fast raw-array parsing loop (O(N) operations with N ~ 200,000)
        // Bypassing Three.js classes and React state saves ~100x processing time.
        for (let i = 0, len = posAttr.count; i < len; i++) {
            const idx = i * 3;
            // Native array distance calculations
            const dx = posArray[idx] - lx;
            const dy = posArray[idx + 1] - ly;
            const dz = posArray[idx + 2] - lz;

            if (dx * dx + dy * dy + dz * dz <= radiusSq) {
                const newVal = isPainting ? 1.0 : 0.0;
                if (paintedArray[i] !== newVal) {
                    paintedArray[i] = newVal;
                    needsUpdate = true;
                }
            }
        }

        if (needsUpdate) {
            paintedAttr.needsUpdate = true;
            invalidate(); // Force WebGL redraw instantly
        }
    }, [appState, geometry, brushSize, invalidate]);

    const onPointerDown = useCallback((event: ThreeEvent<PointerEvent>) => {
        if (appState !== 'PAINTING') return;

        // Only intercept Right-Click
        if (event.nativeEvent.button !== 2) return;

        event.stopPropagation();
        if (event.target && (event.target as Element).setPointerCapture) {
            (event.target as Element).setPointerCapture(event.pointerId);
        }

        // Update cursor position
        if (meshRef.current && cursorRef.current) {
            const localPoint = meshRef.current.worldToLocal(event.point.clone());
            cursorRef.current.position.copy(localPoint);
            invalidate();
        }

        const isPainting = !event.nativeEvent.shiftKey; // Shift+Right Click to erase
        isPaintingRef.current = isPainting;
        paintAtPoint(event, isPainting);
    }, [appState, paintAtPoint, invalidate]);

    const onPointerUp = useCallback((event: ThreeEvent<PointerEvent>) => {
        if (appState !== 'PAINTING') return;
        if (event.nativeEvent.button === 2) {
            if (event.target && (event.target as Element).releasePointerCapture) {
                (event.target as Element).releasePointerCapture(event.pointerId);
            }
        }
    }, [appState]);

    const onPointerMove = useCallback((event: ThreeEvent<PointerEvent>) => {
        if (appState !== 'PAINTING') return;
        event.stopPropagation();

        // Always update cursor position in real-time
        if (meshRef.current && cursorRef.current) {
            const localPoint = meshRef.current.worldToLocal(event.point.clone());
            cursorRef.current.position.copy(localPoint);
            invalidate(); // Force WebGL redraw instantly for smooth cursor
        }

        // Only paint while Right-Click is held down
        if (event.nativeEvent.buttons === 2) {
            paintAtPoint(event, isPaintingRef.current);
        }
    }, [appState, paintAtPoint, invalidate]);

    // ─── Frame Loop ──────────────────────────────────────────────────────────
    useFrame(() => {
        if (!meshRef.current) return;
        meshRef.current.position.set(...position);
        meshRef.current.rotation.set(...rotation);
    });

    // ─── Custom Shader ───────────────────────────────────────────────────────
    const onBeforeCompile = (shader: any) => {
        shader.uniforms.uColor = uniforms.uColor;
        shader.uniforms.uShowHeatmap = uniforms.uShowHeatmap;
        shader.uniforms.uShowOcclusal = uniforms.uShowOcclusal;
        shader.uniforms.uShowPainted = uniforms.uShowPainted;

        shader.vertexShader = `
            attribute float contactDistance;
            attribute float occlusalFlag;
            attribute float paintedFlag;
            varying float vContactDist;
            varying float vOcclusalFlag;
            varying float vPaintedFlag;
            ${shader.vertexShader}
        `.replace(
            `#include <begin_vertex>`,
            `#include <begin_vertex>
            vContactDist = contactDistance;
            vOcclusalFlag = occlusalFlag;
            vPaintedFlag = paintedFlag;
            `
        );

        shader.fragmentShader = `
            uniform vec3 uColor;
            uniform float uShowHeatmap;
            uniform float uShowOcclusal;
            uniform float uShowPainted;
            varying float vContactDist;
            varying float vOcclusalFlag;
            varying float vPaintedFlag;

            vec4 getDentalHeatmap(float dist) {
                if (dist > 999.0) return vec4(0.0); // Sin datos
                if (dist > 0.50) return vec4(0.0);  // Fuera de rango (Transparente)
                
                // Definición de colores para el gradiente Pro
                vec3 cRed    = vec3(1.0, 0.0, 0.0); // 0.00 - 0.02mm (Contacto)
                vec3 cYellow = vec3(1.0, 1.0, 0.0); // 0.05mm
                vec3 cGreen  = vec3(0.0, 1.0, 0.0); // 0.15mm
                vec3 cCyan   = vec3(0.0, 1.0, 1.0); // 0.30mm
                vec3 cBlue   = vec3(0.0, 0.0, 1.0); // 0.50mm

                if (dist <= 0.02) return vec4(cRed, 1.0);

                // Gradientes suaves entre niveles
                if (dist <= 0.05) {
                    float t = (dist - 0.02) / 0.03;
                    return vec4(mix(cRed, cYellow, t), 1.0);
                }
                if (dist <= 0.15) {
                    float t = (dist - 0.05) / 0.10;
                    return vec4(mix(cYellow, cGreen, t), 1.0);
                }
                if (dist <= 0.30) {
                    float t = (dist - 0.15) / 0.15;
                    return vec4(mix(cGreen, cCyan, t), 1.0);
                }
                if (dist <= 0.50) {
                    float t = (dist - 0.30) / 0.20;
                    return vec4(mix(cCyan, cBlue, t), 1.0);
                }

                return vec4(0.0);
            }

            ${shader.fragmentShader}
        `.replace(
            `#include <color_fragment>`,
            `#include <color_fragment>
            // Mode 1: Show user-painted faces (PAINTING / PRE_ALIGN)
            if (uShowPainted > 0.5) {
                if (vPaintedFlag > 0.5) {
                    // Painted face → bright green highlight
                    diffuseColor.rgb = vec3(0.2, 0.9, 0.3);
                } else {
                    // Unpainted → dim
                    diffuseColor.rgb = vec3(0.35, 0.30, 0.25);
                }
            }
            // Mode 2: Heatmap (DONE)
            if (uShowHeatmap > 0.5) {
                vec4 heatColor = getDentalHeatmap(vContactDist);
                if (heatColor.a > 0.5) {
                    diffuseColor.rgb = heatColor.rgb;
                }
            }
            `
        );
    };

    return (
        <group position={position} rotation={rotation}>
            <mesh
                ref={meshRef}
                geometry={geometry}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerLeave={onPointerUp}
                onPointerMissed={() => {
                    if (appState === 'PAINTING') console.log(`[STLModel] Pointer missed ${isUpperJaw ? 'upper' : 'lower'} jaw`);
                }}
                userData={{
                    isUpperJaw,
                }}
                castShadow
                receiveShadow
            >
                <meshStandardMaterial
                    color={styles.color}
                    onBeforeCompile={onBeforeCompile}
                    roughness={styles.roughness}
                    metalness={styles.metalness}
                    envMapIntensity={styles.envMapIntensity}
                    side={THREE.DoubleSide}
                    transparent={true}
                />
            </mesh>

            {/* 3D Brush Cursor */}
            <mesh ref={cursorRef} visible={appState === 'PAINTING'}>
                <sphereGeometry args={[brushSize, 16, 16]} />
                <meshBasicMaterial color="#ff2a75" transparent opacity={0.5} depthTest={false} />
            </mesh>
        </group>
    );
}
