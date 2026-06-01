import * as THREE from 'three';
import { getAllReferenceCases, type ReferenceSeed } from '../lib/supabaseClient';

/**
 * Bite Intelligence Arch Descriptor
 * 
 * Generates a unique "fingerprint" for a dental model based on its geometric properties.
 * This is used to look up previously solved occlusions in the Knowledge Base.
 */

export interface ArchFingerprint {
    dimensions: {
        width: number;
        depth: number;
        height: number;
    };
    vertexCount: number;
    occlusalVertexCount: number;
    centroid: { x: number; y: number; z: number };
    surfaceAreaApprox: number;
    zDistribution: number[]; // Histogram of Z values for occlusal vertices
}

/**
 * Generates a fingerprint for a given geometry.
 * @param geometry The BufferGeometry of the arch.
 * @param occlusalMask Mask identifying occlusal vertices (1 = occlusal).
 */
export function generateArchFingerprint(
    geometry: THREE.BufferGeometry,
    occlusalMask: Uint8Array
): ArchFingerprint {
    geometry.computeBoundingBox();
    const bb = geometry.boundingBox!;
    const size = bb.getSize(new THREE.Vector3());
    
    const pos = geometry.attributes.position;
    const count = pos.count;
    
    let occlusalCount = 0;
    const centroid = new THREE.Vector3();
    const zValues: number[] = [];
    
    for (let i = 0; i < count; i++) {
        if (occlusalMask[i] === 1) {
            occlusalCount++;
            const x = pos.getX(i);
            const y = pos.getY(i);
            const z = pos.getZ(i);
            centroid.add(new THREE.Vector3(x, y, z));
            zValues.push(z);
        }
    }
    
    if (occlusalCount > 0) {
        centroid.divideScalar(occlusalCount);
    }
    
    // Generate a simple Z-distribution histogram (10 bins)
    const bins = 10;
    const histogram = new Array(bins).fill(0);
    if (zValues.length > 0) {
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (const z of zValues) {
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
        }
        const range = maxZ - minZ || 1;
        
        for (const z of zValues) {
            const bin = Math.min(bins - 1, Math.floor(((z - minZ) / range) * bins));
            histogram[bin]++;
        }
        
        // Normalize histogram
        for (let i = 0; i < bins; i++) {
            histogram[i] /= zValues.length;
        }
    }
    
    return {
        dimensions: {
            width: size.x,
            depth: size.z,
            height: size.y
        },
        vertexCount: count,
        occlusalVertexCount: occlusalCount,
        centroid: { x: centroid.x, y: centroid.y, z: centroid.z },
        surfaceAreaApprox: size.x * size.z, // Simple approximation
        zDistribution: histogram
    };
}

/**
 * Compara dos fingerprints para ver si son del mismo modelo (o muy similares).
 * @param a First fingerprint
 * @param b Second fingerprint
 * @param threshold Similarity threshold (0-1, where 1 is identical)
 */
export function areArchesSimilar(
    a: ArchFingerprint,
    b: ArchFingerprint,
    threshold: number = 0.98
): boolean {
    // 1. Check basic vertex counts (must be very close)
    const countDiff = Math.abs(a.vertexCount - b.vertexCount) / a.vertexCount;
    if (countDiff > 0.01) return false;
    
    // 2. Check dimensions
    const widthDiff = Math.abs(a.dimensions.width - b.dimensions.width) / a.dimensions.width;
    const depthDiff = Math.abs(a.dimensions.depth - b.dimensions.depth) / a.dimensions.depth;
    if (widthDiff > 0.005 || depthDiff > 0.005) return false;
    
    // 3. Check Z-distribution (Correlation)
    let correlation = 0;
    for (let i = 0; i < a.zDistribution.length; i++) {
        correlation += Math.min(a.zDistribution[i], b.zDistribution[i]);
    }
    
    return correlation > threshold;
}

/**
 * Generates a stable hash string for a pair of fingerprints.
 * Used as a key in the local IndexedDB database.
 */
export function generateKnowledgeKey(upper: ArchFingerprint, lower: ArchFingerprint): string {
    return `u${upper.vertexCount}_${upper.dimensions.width.toFixed(2)}x${upper.dimensions.depth.toFixed(2)}_l${lower.vertexCount}_${lower.dimensions.width.toFixed(2)}x${lower.dimensions.depth.toFixed(2)}`;
}

// ─── Cloud Reference Lookup ──────────────────────────────────────────────────

/**
 * Computes a 0–1 similarity score between the current case and a reference case
 * stored in Supabase.  Weights: dimensions 55%, Z-histogram 30%, vertex count 15%.
 */
function computeCloudSimilarity(
    upperFP: ArchFingerprint,
    lowerFP: ArchFingerprint,
    ref: {
        upper_width: number; upper_depth: number; upper_height: number;
        upper_vertex_count: number; upper_z_histogram: number[];
        lower_width: number; lower_depth: number; lower_height: number;
        lower_vertex_count: number; lower_z_histogram: number[];
    }
): number {
    const dimSim = (a: number, b: number, tol: number) =>
        Math.max(0, 1 - Math.abs(a - b) / (tol * Math.max(Math.abs(a), 1)));

    // Upper dimensions
    const uW = dimSim(upperFP.dimensions.width,  ref.upper_width,  0.3);
    const uD = dimSim(upperFP.dimensions.depth,  ref.upper_depth,  0.3);
    const uH = dimSim(upperFP.dimensions.height, ref.upper_height, 0.3);

    // Lower dimensions
    const lW = dimSim(lowerFP.dimensions.width,  ref.lower_width,  0.3);
    const lD = dimSim(lowerFP.dimensions.depth,  ref.lower_depth,  0.3);
    const lH = dimSim(lowerFP.dimensions.height, ref.lower_height, 0.3);

    const dimScore = (uW + uD + uH + lW + lD + lH) / 6;

    // Histogram correlation (Bhattacharyya-like intersection)
    let histScore = 0;
    const uHist = ref.upper_z_histogram;
    const lHist = ref.lower_z_histogram;
    if (upperFP.zDistribution.length === uHist.length) {
        for (let i = 0; i < upperFP.zDistribution.length; i++)
            histScore += Math.min(upperFP.zDistribution[i], uHist[i]);
    }
    let lHistScore = 0;
    if (lowerFP.zDistribution.length === lHist.length) {
        for (let i = 0; i < lowerFP.zDistribution.length; i++)
            lHistScore += Math.min(lowerFP.zDistribution[i], lHist[i]);
    }
    const combinedHist = (histScore + lHistScore) / 2;

    // Vertex count closeness
    const uVC = dimSim(upperFP.vertexCount, ref.upper_vertex_count, 0.25);
    const lVC = dimSim(lowerFP.vertexCount, ref.lower_vertex_count, 0.25);
    const vcScore = (uVC + lVC) / 2;

    return dimScore * 0.55 + combinedHist * 0.30 + vcScore * 0.15;
}

/**
 * Fetches the best matching reference seed from the cloud (Supabase).
 * Returns null if no case reaches the minimum similarity threshold.
 *
 * @param upperFP   Fingerprint of the upper arch being solved
 * @param lowerFP   Fingerprint of the lower arch being solved
 * @param threshold Minimum similarity (0–1) to accept; default 0.75
 */
export async function fetchReferenceSeed(
    upperFP: ArchFingerprint,
    lowerFP: ArchFingerprint,
    threshold = 0.75
): Promise<ReferenceSeed | null> {
    try {
        const cases = await getAllReferenceCases();
        if (!cases || cases.length === 0) return null;

        let bestSim = -1;
        let bestCase = null;

        for (const c of cases) {
            const sim = computeCloudSimilarity(upperFP, lowerFP, c);
            if (sim > bestSim) {
                bestSim = sim;
                bestCase = c;
            }
        }

        if (!bestCase || bestSim < threshold) return null;

        console.log(`☁️ Referencia encontrada: "${bestCase.case_name}" (similitud: ${(bestSim * 100).toFixed(1)}%)`);

        return {
            facingDir: {
                x: bestCase.facing_dir_x,
                y: bestCase.facing_dir_y,
                z: bestCase.facing_dir_z,
            },
            bite_angle_x: bestCase.bite_angle_x,
            bite_angle_y: bestCase.bite_angle_y,
            bite_angle_z: bestCase.bite_angle_z,
            bite_depth: bestCase.bite_depth,
            similarity: bestSim,
            caseName: bestCase.case_name,
        };
    } catch (err) {
        console.warn('⚠️ No se pudo obtener referencia de la nube:', err);
        return null;
    }
}
