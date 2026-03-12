import initManifold from 'manifold-3d';

interface MeshWorkerMessage {
    type: 'GENERATE_BASE' | 'CLIP';
    positions: Float32Array;
    indices: Uint32Array;
    baseZ?: number;
    textPositions?: Float32Array;
    textIndices?: Uint32Array;
    textTransform?: number[];
    paintedMask?: Uint8Array;
}

let manifoldModule: any = null;

async function getManifold() {
    if (!manifoldModule) {
        // Explicitly tell Emscripten where the WASM is
        manifoldModule = await initManifold({
            locateFile: () => '/manifold.wasm'
        });
    }
    return manifoldModule;
}

self.onmessage = async (e: MessageEvent<MeshWorkerMessage>) => {
    const {
        type,
        positions,
        indices,
        baseZ,
        textPositions,
        textIndices,
        textTransform,
        paintedMask
    } = e.data;

    try {
        if (type === 'CLIP' && paintedMask) {
            // Clipping logic: Remove triangles that have any vertex marked in the mask
            const newIndices: number[] = [];
            for (let i = 0; i < indices.length; i += 3) {
                const v1 = indices[i];
                const v2 = indices[i + 1];
                const v3 = indices[i + 2];

                if (paintedMask[v1] === 0 && paintedMask[v2] === 0 && paintedMask[v3] === 0) {
                    newIndices.push(v1, v2, v3);
                }
            }

            // We don't necessarily need Manifold for simple index filtering, 
            // but we could use it to "heal" the mesh. For now, simple filtering.
            self.postMessage({
                type: 'completed',
                positions,
                indices: new Uint32Array(newIndices)
            });
            return;
        }

        if (type === 'GENERATE_BASE' && baseZ !== undefined) {
            // Extract boundaries
            const boundaryEdges = findBoundaryEdges(indices);

            if (boundaryEdges.length === 0) {
                self.postMessage({ type: 'completed', positions, indices });
                return;
            }

            // Generate Walls and Bottom mathematically
            const { wallPositions, wallIndices, bottomPositions, bottomIndices } = extrudeBoundary(boundaryEdges, positions, baseZ);

            // Stitch the meshes together manually (guarantees success even if the scan is non-manifold)
            const totalVertices = (positions.length + wallPositions.length + bottomPositions.length) / 3;
            const newPositions = new Float32Array(totalVertices * 3);

            // 1. Copy Original
            newPositions.set(positions, 0);
            const origVertOffset = positions.length / 3;

            // 2. Copy Walls
            newPositions.set(wallPositions, positions.length);
            const wallVertOffset = origVertOffset + (wallPositions.length / 3);

            // 3. Copy Bottom
            newPositions.set(bottomPositions, positions.length + wallPositions.length);

            // Stitch Indices
            const totalIndices = indices.length + wallIndices.length + bottomIndices.length;
            const newIndices = new Uint32Array(totalIndices);

            // 1. Original
            newIndices.set(indices, 0);

            // 2. Walls (offset vertices by origVertOffset)
            const offsetWallIndices = new Uint32Array(wallIndices.length);
            for (let i = 0; i < wallIndices.length; i++) {
                offsetWallIndices[i] = wallIndices[i] + origVertOffset;
            }
            newIndices.set(offsetWallIndices, indices.length);

            // 3. Bottom (offset vertices by wallVertOffset)
            const offsetBottomIndices = new Uint32Array(bottomIndices.length);
            for (let i = 0; i < bottomIndices.length; i++) {
                offsetBottomIndices[i] = bottomIndices[i] + wallVertOffset;
            }
            newIndices.set(offsetBottomIndices, indices.length + wallIndices.length);

            let finalPositions = newPositions;
            let finalIndices = newIndices;

            // Optional: Safe Text Engraving using Manifold
            if (textPositions && textIndices) {
                try {
                    const { Manifold } = await getManifold();

                    const baseMesh = {
                        numProp: 3,
                        vertProperties: newPositions,
                        triVerts: newIndices
                    };
                    const baseManifold = new Manifold(baseMesh);

                    const textMesh = {
                        numProp: 3,
                        vertProperties: textPositions,
                        triVerts: textIndices
                    };
                    let textManifold = new Manifold(textMesh);

                    if (textTransform) {
                        textManifold = textManifold.transform(textTransform);
                    }

                    // Subtract text from the solid base
                    const resultManifold = baseManifold.subtract(textManifold);
                    const outputMesh = resultManifold.getMesh();

                    finalPositions = outputMesh.vertProperties;
                    finalIndices = outputMesh.triVerts;
                } catch (manifoldError) {
                    console.warn("Manifold text boolean failed, returning plain base.", manifoldError);
                    // Fallback to plain base if boolean fails
                }
            }

            self.postMessage({
                type: 'completed',
                positions: finalPositions,
                indices: finalIndices
            }, [finalPositions.buffer, finalIndices.buffer] as any);
        }
    } catch (error: any) {
        self.postMessage({ type: 'error', error: error.message });
    }
};

function findBoundaryEdges(indices: Uint32Array): number[][] {
    const edgeMap = new Map<string, number[]>();

    for (let i = 0; i < indices.length; i += 3) {
        const v1 = indices[i];
        const v2 = indices[i + 1];
        const v3 = indices[i + 2];

        const edges = [[v1, v2], [v2, v3], [v3, v1]];

        for (const [a, b] of edges) {
            const key = a < b ? `${a}_${b}` : `${b}_${a}`;
            if (!edgeMap.has(key)) {
                edgeMap.set(key, [a, b, 0]);
            }
            edgeMap.get(key)![2]++;
        }
    }

    const bEdges: number[][] = [];
    edgeMap.forEach((val) => {
        if (val[2] === 1) {
            bEdges.push([val[0], val[1]]);
        }
    });

    return bEdges;
}

function extrudeBoundary(bEdges: number[][], positions: Float32Array, baseZ: number) {
    const wallPositions: number[] = [];
    const wallIndices: number[] = [];

    // Thickness of the wall for the "shell" (in mm)
    const wallThickness = 2.5;

    for (const [a, b] of bEdges) {
        const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
        const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];

        // 1. Outer Wall
        const startIdx = wallPositions.length / 3;
        wallPositions.push(
            ax, ay, az,
            bx, by, bz,
            ax, ay, baseZ,
            bx, by, baseZ
        );
        wallIndices.push(startIdx, startIdx + 1, startIdx + 2);
        wallIndices.push(startIdx + 1, startIdx + 3, startIdx + 2);

        // 2. Inner Wall (Offset inward)
        // Simple 2D offset for teeth models
        const center = { x: 0, y: 0 };
        const dirA = { x: ax - center.x, y: ay - center.y };
        const lenA = Math.sqrt(dirA.x * dirA.x + dirA.y * dirA.y);
        const offAx = ax - (dirA.x / lenA) * wallThickness;
        const offAy = ay - (dirA.y / lenA) * wallThickness;

        const dirB = { x: bx - center.x, y: by - center.y };
        const lenB = Math.sqrt(dirB.x * dirB.x + dirB.y * dirB.y);
        const offBx = bx - (dirB.x / lenB) * wallThickness;
        const offBy = by - (dirB.y / lenB) * wallThickness;

        const innerStartIdx = wallPositions.length / 3;
        // Inner wall goes from baseZ back to a slightly lower point than AZ to create a rim
        const rimZ = az - (baseZ > az ? 2 : -2); // 2mm rim

        wallPositions.push(
            offAx, offAy, rimZ,
            offBx, offBy, rimZ,
            offAx, offAy, baseZ,
            offBx, offBy, baseZ
        );
        // Correct winding for inner faces
        wallIndices.push(innerStartIdx, innerStartIdx + 2, innerStartIdx + 1);
        wallIndices.push(innerStartIdx + 1, innerStartIdx + 2, innerStartIdx + 3);

        // 3. Bottom Rim (Connect outer base to inner base)
        const rimStartIdx = wallPositions.length / 3;
        wallPositions.push(
            ax, ay, baseZ,
            bx, by, baseZ,
            offAx, offAy, baseZ,
            offBx, offBy, baseZ
        );
        wallIndices.push(rimStartIdx, rimStartIdx + 2, rimStartIdx + 1);
        wallIndices.push(rimStartIdx + 1, rimStartIdx + 2, rimStartIdx + 3);
    }

    return {
        wallPositions: new Float32Array(wallPositions),
        wallIndices: new Uint32Array(wallIndices),
        bottomPositions: new Float32Array(0), // No longer needed as we are hollow
        bottomIndices: new Uint32Array(0)
    };
}
