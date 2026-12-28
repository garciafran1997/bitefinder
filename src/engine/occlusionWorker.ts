import * as THREE from 'three';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
import { solveOcclusion, type ReferenceSeed } from './OcclusionSolver';

// Add the extension functions to Three's geometry core
(THREE.BufferGeometry.prototype as any).computeBoundsTree = computeBoundsTree;
(THREE.BufferGeometry.prototype as any).disposeBoundsTree = disposeBoundsTree;
(THREE.Mesh.prototype as any).raycast = acceleratedRaycast;

self.onmessage = function (e) {
    const data = e.data;
    const {
        upperPositions, upperNormals,
        lowerPositions, lowerNormals,
        userConfig, userOcclusalMask,
        referenceSeed,
        precomputedResult
    } = data;

    try {
        const upperGeom = new THREE.BufferGeometry();
        upperGeom.setAttribute('position', new THREE.BufferAttribute(upperPositions, 3));
        if (upperNormals) {
            upperGeom.setAttribute('normal', new THREE.BufferAttribute(upperNormals, 3));
        }

        const lowerGeom = new THREE.BufferGeometry();
        lowerGeom.setAttribute('position', new THREE.BufferAttribute(lowerPositions, 3));
        if (lowerNormals) {
            lowerGeom.setAttribute('normal', new THREE.BufferAttribute(lowerNormals, 3));
        }

        const onProgress = (progress: number, status: string) => {
            self.postMessage({ type: 'progress', progress, status });
        };

        const result = precomputedResult
            ? precomputedResult
            : solveOcclusion(upperGeom, lowerGeom, onProgress, userConfig, userOcclusalMask, referenceSeed as ReferenceSeed | undefined);

        // --- Compute Heatmaps in the worker! ---
        onProgress(0.95, 'Generando Mapa de Calor en segundo plano...');

        // Apply final transform to upperGeom to calculate exact final distances
        // The result matrix represents how to move the LOWER jaw up to the UPPER jaw. 
        // To compute distances correctly relative to a static lower jaw, we must move the UPPER jaw DOWN by applying the INVERSE matrix.
        const finalMatrix = new THREE.Matrix4().fromArray(result.transformMatrix).invert();
        upperGeom.applyMatrix4(finalMatrix);

        // CRITICAL: Re-compute normals after rotating/translating the geometry
        // Otherwise the penetration dot-product will compare against the original upright normals, giving false positives!
        upperGeom.computeVertexNormals();
        (upperGeom as any).computeBoundsTree();

        // Function to compute distance array for a single geometry against an opposing BVH
        const computeHeatmap = (geom: THREE.BufferGeometry, opposingGeom: THREE.BufferGeometry) => {
            const posAttr = geom.attributes.position;
            const count = posAttr.count;
            const distances = new Float32Array(count).fill(999.0);
            const tempVec = new THREE.Vector3();

            // @ts-ignore
            const opposingBvh = opposingGeom.boundsTree;
            if (!opposingBvh) return distances;

            const opposingNormals = opposingGeom.attributes.normal;
            const opposingIndices = opposingGeom.index;

            // Reusable target prevents massive Garbage Collector drops in tight loops
            const target = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };

            for (let i = 0; i < count; i++) {
                tempVec.fromBufferAttribute(posAttr, i);

                // Reset target properties to prevent distance contamination from previous iteration
                target.distance = Infinity;
                target.faceIndex = -1;

                // Limit search to 2.0mm to optimize BVH pruning
                // @ts-ignore
                const closest = opposingBvh.closestPointToPoint(tempVec, target, 0, 2.0);

                if (closest && target.distance < 2.0 && target.point) {
                    let dist = target.distance;

                    // Robust penetration check using surface normals
                    if (target.faceIndex !== -1 && opposingNormals && opposingIndices) {
                        const hitNormal = new THREE.Vector3();
                        const a = opposingIndices.getX(target.faceIndex * 3);
                        const b = opposingIndices.getX(target.faceIndex * 3 + 1);
                        const c = opposingIndices.getX(target.faceIndex * 3 + 2);

                        const nA = new THREE.Vector3().fromBufferAttribute(opposingNormals, a);
                        const nB = new THREE.Vector3().fromBufferAttribute(opposingNormals, b);
                        const nC = new THREE.Vector3().fromBufferAttribute(opposingNormals, c);

                        hitNormal.add(nA).add(nB).add(nC).normalize();

                        const toSource = new THREE.Vector3().subVectors(tempVec, target.point).normalize();

                        // If the vector from hit point to source vertex is AGAINST the surface normal, it's inside
                        if (toSource.dot(hitNormal) < -0.05) {
                            dist = 0.01; // Force maximum RED intensity
                        }
                    }

                    // Allow everything under 1.5mm distance to be colored by the shader
                    if (dist < 1.5) {
                        distances[i] = dist;
                    }
                }
            }
            return distances;
        };

        // Lower geometry also needs a bounds tree to be raycast against
        (lowerGeom as any).computeBoundsTree();

        const upperHeatmap = computeHeatmap(upperGeom, lowerGeom);
        const lowerHeatmap = computeHeatmap(lowerGeom, upperGeom);

        self.postMessage({ type: 'completed', result, upperHeatmap, lowerHeatmap });
    } catch (error: any) {
        self.postMessage({ type: 'error', error: error.message || String(error) });
    }
};
