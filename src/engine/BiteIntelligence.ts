import * as THREE from 'three';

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
 * Used as a key in the database.
 */
export function generateKnowledgeKey(upper: ArchFingerprint, lower: ArchFingerprint): string {
    // We use vertex counts and dimensions as a "loose" hash
    // In a production environment, we'd use a more robust hashing algorithm
    return `u${upper.vertexCount}_${upper.dimensions.width.toFixed(2)}x${upper.dimensions.depth.toFixed(2)}_l${lower.vertexCount}_${lower.dimensions.width.toFixed(2)}x${lower.dimensions.depth.toFixed(2)}`;
}
