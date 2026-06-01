/**
 * ReferenceExtractor.ts
 *
 * Loads two pre-aligned STL files (upper + lower already in correct occlusion),
 * extracts geometric fingerprints and bite parameters, and returns a ReferenceCase
 * ready to be inserted into Supabase.
 */

import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { generateArchFingerprint } from './BiteIntelligence';
import { detectOcclusalVertices } from './OcclusionSolver';
import type { ReferenceCase } from '../lib/supabaseClient';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function classifyArchType(width: number, depth: number): string {
  const ratio = width / (depth || 1);
  if (ratio > 1.1) return 'square';
  if (ratio < 0.8) return 'tapered';
  return 'ovoid';
}

async function loadSTLFromFile(file: File): Promise<THREE.BufferGeometry> {
  return new Promise((resolve, reject) => {
    const loader = new STLLoader();
    const reader = new FileReader();

    reader.onload = (e) => {
      try {
        const geom = loader.parse(e.target!.result as ArrayBuffer);
        geom.computeVertexNormals();
        resolve(geom);
      } catch (err) {
        reject(new Error(`Error al parsear STL: ${(err as Error).message}`));
      }
    };

    reader.onerror = () => reject(new Error('Error al leer el archivo STL'));
    reader.readAsArrayBuffer(file);
  });
}

// ─── Main Extractor ───────────────────────────────────────────────────────────

/**
 * Extracts all reference parameters from two pre-aligned STL files.
 *
 * @param upperFile   The upper jaw STL, already in correct occlusion position
 * @param lowerFile   The lower jaw STL, already in correct occlusion position
 * @param caseName    Human-readable name for this reference case
 * @param onProgress  Optional callback to report extraction status
 */
export async function extractReferenceParams(
  upperFile: File,
  lowerFile: File,
  caseName: string,
  onProgress?: (msg: string) => void
): Promise<Omit<ReferenceCase, 'id' | 'uploaded_at'>> {

  onProgress?.('Cargando STL superior...');
  const upperGeom = await loadSTLFromFile(upperFile);

  onProgress?.('Cargando STL inferior...');
  const lowerGeom = await loadSTLFromFile(lowerFile);

  onProgress?.('Calculando geometría y fingerprints...');

  upperGeom.computeBoundingBox();
  lowerGeom.computeBoundingBox();

  const upperCenter = new THREE.Vector3();
  const lowerCenter = new THREE.Vector3();
  upperGeom.boundingBox!.getCenter(upperCenter);
  lowerGeom.boundingBox!.getCenter(lowerCenter);

  // Facing direction: from lower → upper (the mandibular closing direction)
  const facingDir = new THREE.Vector3()
    .subVectors(upperCenter, lowerCenter)
    .normalize();

  // Bite depth: Euclidean distance between centroids along the bite axis
  const biteDepth = upperCenter.distanceTo(lowerCenter);

  // ── Upper fingerprint ──
  const upperFacingDir = facingDir.clone().multiplyScalar(-1); // upper faces downward
  const upperMask = detectOcclusalVertices(upperGeom, upperFacingDir);
  const upperFP = generateArchFingerprint(upperGeom, upperMask);

  // ── Lower fingerprint ──
  const lowerMask = detectOcclusalVertices(lowerGeom, facingDir);
  const lowerFP = generateArchFingerprint(lowerGeom, lowerMask);

  onProgress?.('Calculando ángulos de mordida...');

  // Extract bite angles from the facing direction relative to world axes.
  // These approximate the mandibular inclination and lateral deviation.
  const bite_angle_x = Math.asin(Math.max(-1, Math.min(1, facingDir.z))); // sagittal tilt
  const bite_angle_y = Math.atan2(facingDir.x, facingDir.y);               // lateral deviation
  const bite_angle_z = 0;                                                   // torsion (not extractable from centers)

  const archType = classifyArchType(upperFP.dimensions.width, upperFP.dimensions.depth);

  // Occlusal coverage ratio — proportion of occlusal vertices in each arch
  const upperOcclusal = upperMask.reduce((s, v) => s + v, 0);
  const lowerOcclusal = lowerMask.reduce((s, v) => s + v, 0);
  const contactRatio =
    (upperOcclusal / (upperGeom.attributes.position.count || 1) +
      lowerOcclusal / (lowerGeom.attributes.position.count || 1)) /
    2;

  onProgress?.('Preparando registro...');

  return {
    case_name: caseName,

    upper_vertex_count: upperFP.vertexCount,
    upper_width: upperFP.dimensions.width,
    upper_depth: upperFP.dimensions.depth,
    upper_height: upperFP.dimensions.height,
    upper_z_histogram: upperFP.zDistribution,
    upper_surface_area: upperFP.surfaceAreaApprox,

    lower_vertex_count: lowerFP.vertexCount,
    lower_width: lowerFP.dimensions.width,
    lower_depth: lowerFP.dimensions.depth,
    lower_height: lowerFP.dimensions.height,
    lower_z_histogram: lowerFP.zDistribution,
    lower_surface_area: lowerFP.surfaceAreaApprox,

    facing_dir_x: facingDir.x,
    facing_dir_y: facingDir.y,
    facing_dir_z: facingDir.z,
    bite_angle_x,
    bite_angle_y,
    bite_angle_z,
    bite_depth: biteDepth,
    arch_type: archType,
    contact_ratio: contactRatio,
    verified: true,
  };
}
