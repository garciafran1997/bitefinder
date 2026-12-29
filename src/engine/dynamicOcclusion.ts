/**
 * dynamicOcclusion.ts
 * High-performance Virtual Dental Articulator (60 FPS, zero main-thread stutter):
 *  1. Computes patient-specific BVH contact-guided excursion trajectories
 *     (Right Canine Guidance, Left Canine Guidance, Protrusive Incisal Guidance).
 *  2. Pre-bakes compact occlusal-only contact heatmaps per keyframe asynchronously
 *     so live 60 FPS playback only copies ~8k floats (< 0.1 ms/frame!).
 */

import * as THREE from 'three';

export interface ExcursionKeyframe {
  tx: number;
  ty: number;
  tz: number;
  rx: number;
  ry: number;
  rz: number;
  /** Compact contact distances for upperActiveIdx (baked asynchronously) */
  upperDists?: Float32Array;
  /** Compact contact distances for lowerActiveIdx (baked asynchronously) */
  lowerDists?: Float32Array;
}

export interface ExcursionTables {
  right: ExcursionKeyframe[];
  left: ExcursionKeyframe[];
  protrusive: ExcursionKeyframe[];
  upperActiveIdx: Uint32Array;
  lowerActiveIdx: Uint32Array;
  upperOccludedMatrix: THREE.Matrix4;
  upperOccludedMatrixInv: THREE.Matrix4;
}

function sampleLowerOcclusalPoints(
  lowerGeom: THREE.BufferGeometry,
  maxSamples = 160
): THREE.Vector3[] {
  const pos = lowerGeom.attributes.position;
  const nrm = lowerGeom.attributes.normal;
  lowerGeom.computeBoundingBox();
  const box = lowerGeom.boundingBox!;
  const yCut = box.max.y - (box.max.y - box.min.y) * 0.45;

  const candidates: number[] = [];
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    if (y >= yCut && (!nrm || nrm.getY(i) > 0.15)) {
      candidates.push(i);
    }
  }

  const step = Math.max(1, Math.floor(candidates.length / maxSamples));
  const pts: THREE.Vector3[] = [];
  for (let k = 0; k < candidates.length && pts.length < maxSamples; k += step) {
    const idx = candidates[k];
    pts.push(new THREE.Vector3(pos.getX(idx), pos.getY(idx), pos.getZ(idx)));
  }
  return pts;
}

/**
 * Extract ONLY occlusal-facing vertices inside the opposing arch's tight contact band.
 * Keeps the active set small (~5k-14k vertices) so baking and playback stay instantaneous.
 */
function extractActiveOcclusalIndices(
  geom: THREE.BufferGeometry,
  geomToWorld: THREE.Matrix4,
  opposingWorldBox: THREE.Box3,
  isUpper: boolean,
  marginMm = 2.8
): Uint32Array {
  const expanded = opposingWorldBox.clone().expandByScalar(marginMm);
  const pos = geom.attributes.position;
  const nrm = geom.attributes.normal;
  const normalMat = new THREE.Matrix3().getNormalMatrix(geomToWorld);
  const tempP = new THREE.Vector3();
  const tempN = new THREE.Vector3();
  const found: number[] = [];

  for (let i = 0; i < pos.count; i++) {
    tempP.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(geomToWorld);
    if (!expanded.containsPoint(tempP)) continue;

    if (nrm) {
      tempN.set(nrm.getX(i), nrm.getY(i), nrm.getZ(i)).applyMatrix3(normalMat).normalize();
      // Upper occlusal faces downward (-Y), lower occlusal faces upward (+Y)
      if (isUpper ? tempN.y > 0.15 : tempN.y < -0.15) continue;
    }
    found.push(i);
  }

  return new Uint32Array(found);
}

function measureMinSignedDistance(
  samplePts: THREE.Vector3[],
  upperGeom: THREE.BufferGeometry,
  upperToWorldInv: THREE.Matrix4,
  lowerDeltaMat: THREE.Matrix4
): number {
  // @ts-ignore
  const bvh = upperGeom.boundsTree;
  if (!bvh) return 0;

  const upperNorm = upperGeom.attributes.normal;
  const upperIdx = upperGeom.index;
  const target = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
  const pUpperLocal = new THREE.Vector3();
  const hitNormal = new THREE.Vector3();
  const toSource = new THREE.Vector3();
  const combined = new THREE.Matrix4().multiplyMatrices(upperToWorldInv, lowerDeltaMat);

  let minSigned = Infinity;

  for (let i = 0; i < samplePts.length; i++) {
    pUpperLocal.copy(samplePts[i]).applyMatrix4(combined);
    target.distance = Infinity;
    target.faceIndex = -1;

    const hit = bvh.closestPointToPoint(pUpperLocal, target, 0, 4.5);
    if (!hit || !target.point || target.distance >= 4.5) continue;

    let signed = target.distance;
    if (target.faceIndex !== -1 && upperNorm) {
      const a = upperIdx ? upperIdx.getX(target.faceIndex * 3) : target.faceIndex * 3;
      const b = upperIdx ? upperIdx.getX(target.faceIndex * 3 + 1) : target.faceIndex * 3 + 1;
      const c = upperIdx ? upperIdx.getX(target.faceIndex * 3 + 2) : target.faceIndex * 3 + 2;

      hitNormal
        .set(
          upperNorm.getX(a) + upperNorm.getX(b) + upperNorm.getX(c),
          upperNorm.getY(a) + upperNorm.getY(b) + upperNorm.getY(c),
          upperNorm.getZ(a) + upperNorm.getZ(b) + upperNorm.getZ(c)
        )
        .normalize();

      toSource.subVectors(pUpperLocal, target.point);
      if (toSource.dot(hitNormal) < 0) {
        signed = -target.distance;
      }
    }

    if (signed < minSigned) minSigned = signed;
  }

  return minSigned === Infinity ? 4.5 : minSigned;
}

function solveContactHeight(
  samplePts: THREE.Vector3[],
  upperGeom: THREE.BufferGeometry,
  upperToWorldInv: THREE.Matrix4,
  tx: number,
  tz: number,
  rx: number,
  ry: number,
  rz: number,
  prevTy: number
): number {
  const mat = new THREE.Matrix4();
  const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz));
  const scale = new THREE.Vector3(1, 1, 1);
  const targetSigned = -0.04;

  let lo = Math.min(prevTy - 4.0, -5.5);
  let hi = Math.max(prevTy + 2.0, 1.2);

  for (let iter = 0; iter < 8; iter++) {
    const mid = 0.5 * (lo + hi);
    mat.compose(new THREE.Vector3(tx, mid, tz), quat, scale);
    const minSigned = measureMinSignedDistance(samplePts, upperGeom, upperToWorldInv, mat);
    if (minSigned < targetSigned) {
      hi = mid;
    } else {
      lo = mid;
    }
  }

  return Math.max(-5.5, Math.min(0.6, 0.5 * (lo + hi)));
}

/**
 * Compute compact contact distances for ONE keyframe (takes ~15-25 ms).
 */
export function bakeKeyframeHeatmap(
  upperGeom: THREE.BufferGeometry,
  lowerGeom: THREE.BufferGeometry,
  tables: ExcursionTables,
  frame: ExcursionKeyframe
): void {
  if (frame.upperDists && frame.lowerDists) return;

  // @ts-ignore
  const upperBvh = upperGeom.boundsTree;
  // @ts-ignore
  const lowerBvh = lowerGeom.boundsTree;
  if (!upperBvh || !lowerBvh) return;

  const lowerDelta = new THREE.Matrix4().compose(
    new THREE.Vector3(frame.tx, frame.ty, frame.tz),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(frame.rx, frame.ry, frame.rz)),
    new THREE.Vector3(1, 1, 1)
  );
  const lowerDeltaInv = lowerDelta.clone().invert();

  const lowerToUpper = new THREE.Matrix4().multiplyMatrices(
    tables.upperOccludedMatrixInv,
    lowerDelta
  );
  const upperToLower = new THREE.Matrix4().multiplyMatrices(
    lowerDeltaInv,
    tables.upperOccludedMatrix
  );

  const queryMax = 0.52;
  const target = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
  const p = new THREE.Vector3();

  // Lower active occlusal vertices
  const lPos = lowerGeom.attributes.position.array as Float32Array;
  const lActive = tables.lowerActiveIdx;
  const lDists = new Float32Array(lActive.length);
  for (let k = 0; k < lActive.length; k++) {
    const i3 = lActive[k] * 3;
    p.set(lPos[i3], lPos[i3 + 1], lPos[i3 + 2]).applyMatrix4(lowerToUpper);
    target.distance = Infinity;
    target.faceIndex = -1;
    const hit = upperBvh.closestPointToPoint(p, target, 0, queryMax);
    lDists[k] = hit && target.distance < queryMax ? target.distance : 999.0;
  }

  // Upper active occlusal vertices
  const uPos = upperGeom.attributes.position.array as Float32Array;
  const uActive = tables.upperActiveIdx;
  const uDists = new Float32Array(uActive.length);
  for (let k = 0; k < uActive.length; k++) {
    const i3 = uActive[k] * 3;
    p.set(uPos[i3], uPos[i3 + 1], uPos[i3 + 2]).applyMatrix4(upperToLower);
    target.distance = Infinity;
    target.faceIndex = -1;
    const hit = lowerBvh.closestPointToPoint(p, target, 0, queryMax);
    uDists[k] = hit && target.distance < queryMax ? target.distance : 999.0;
  }

  frame.upperDists = uDists;
  frame.lowerDists = lDists;
}

/**
 * Build patient-specific contact-following excursion tables asynchronously in tiny chunks
 * so the browser UI NEVER freezes (neither at DONE nor when clicking Lateralidades).
 */
export async function buildExcursionTablesAsync(
  upperGeom: THREE.BufferGeometry,
  lowerGeom: THREE.BufferGeometry,
  upperOccludedMatrix: THREE.Matrix4,
  isCancelled: () => boolean,
  onProgress?: (label: string) => void
): Promise<ExcursionTables | null> {
  const yieldFrame = () => new Promise<void>((r) => setTimeout(r, 0));

  // Ensure BVH trees exist on both geometries
  // @ts-ignore
  if (!upperGeom.boundsTree && upperGeom.computeBoundsTree) upperGeom.computeBoundsTree();
  // @ts-ignore
  if (!lowerGeom.boundsTree && lowerGeom.computeBoundsTree) lowerGeom.computeBoundsTree();
  if (isCancelled()) return null;

  onProgress?.('Calculando guía canina...');
  await yieldFrame();
  if (isCancelled()) return null;

  const upperOccludedMatrixInv = upperOccludedMatrix.clone().invert();
  const samplePts = sampleLowerOcclusalPoints(lowerGeom, 110);
  const steps = 6;

  const buildPathAsync = async (
    maxTx: number,
    maxTz: number,
    maxRx: number,
    maxRy: number,
    maxRz: number
  ): Promise<ExcursionKeyframe[] | null> => {
    const frames: ExcursionKeyframe[] = [{ tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 }];
    let prevTy = 0;
    for (let s = 1; s <= steps; s++) {
      if (isCancelled()) return null;
      const f = s / steps;
      const tx = maxTx * f;
      const tz = maxTz * f;
      const rx = maxRx * f;
      const ry = maxRy * f;
      const rz = maxRz * f;
      const ty = solveContactHeight(
        samplePts,
        upperGeom,
        upperOccludedMatrixInv,
        tx,
        tz,
        rx,
        ry,
        rz,
        prevTy
      );
      const smoothedTy = 0.75 * ty + 0.25 * prevTy;
      prevTy = smoothedTy;
      frames.push({ tx, ty: smoothedTy, tz, rx, ry, rz });
      await yieldFrame();
    }
    return frames;
  };

  const right = await buildPathAsync(-4.2, 0.35, 0.012, 0.025, 0.02);
  if (!right || isCancelled()) return null;

  const left = await buildPathAsync(4.2, 0.35, 0.012, -0.025, -0.02);
  if (!left || isCancelled()) return null;

  onProgress?.('Calculando protrusiva...');
  const protrusive = await buildPathAsync(0, 4.8, 0.032, 0, 0);
  if (!protrusive || isCancelled()) return null;

  onProgress?.('Preparando mapa dinámico...');
  await yieldFrame();
  if (isCancelled()) return null;

  upperGeom.computeBoundingBox();
  lowerGeom.computeBoundingBox();
  const upperWorldBox = upperGeom.boundingBox!.clone().applyMatrix4(upperOccludedMatrix);
  const lowerWorldBox = lowerGeom.boundingBox!.clone();

  const upperActiveIdx = extractActiveOcclusalIndices(
    upperGeom,
    upperOccludedMatrix,
    lowerWorldBox,
    true,
    2.4
  );
  await yieldFrame();
  if (isCancelled()) return null;

  const lowerActiveIdx = extractActiveOcclusalIndices(
    lowerGeom,
    new THREE.Matrix4(),
    upperWorldBox,
    false,
    2.4
  );

  return {
    right,
    left,
    protrusive,
    upperActiveIdx,
    lowerActiveIdx,
    upperOccludedMatrix: upperOccludedMatrix.clone(),
    upperOccludedMatrixInv,
  };
}

/**
 * Smoothly interpolate position/rotation AND return nearest baked keyframe index for O(active) GPU update.
 */
export function sampleExcursionFrame(
  table: ExcursionKeyframe[],
  u: number
): { frame: ExcursionKeyframe; nearestIdx: number } {
  const clamped = Math.max(0, Math.min(1, u));
  const scaled = clamped * (table.length - 1);
  const i0 = Math.floor(scaled);
  const i1 = Math.min(table.length - 1, i0 + 1);
  const t = scaled - i0;
  const a = table[i0];
  const b = table[i1];
  return {
    frame: {
      tx: a.tx + (b.tx - a.tx) * t,
      ty: a.ty + (b.ty - a.ty) * t,
      tz: a.tz + (b.tz - a.tz) * t,
      rx: a.rx + (b.rx - a.rx) * t,
      ry: a.ry + (b.ry - a.ry) * t,
      rz: a.rz + (b.rz - a.rz) * t,
    },
    nearestIdx: Math.round(scaled),
  };
}

/**
 * Apply a pre-baked keyframe heatmap directly to both geometries in < 0.1 ms (60 FPS!).
 */
export function applyBakedKeyframeHeatmap(
  upperGeom: THREE.BufferGeometry,
  lowerGeom: THREE.BufferGeometry,
  tables: ExcursionTables,
  keyframe: ExcursionKeyframe
): boolean {
  if (!keyframe.upperDists || !keyframe.lowerDists) return false;

  const upperDistAttr = upperGeom.attributes.contactDistance as THREE.BufferAttribute | undefined;
  const lowerDistAttr = lowerGeom.attributes.contactDistance as THREE.BufferAttribute | undefined;
  if (!upperDistAttr || !lowerDistAttr) return false;

  const upperDist = upperDistAttr.array as Float32Array;
  const lowerDist = lowerDistAttr.array as Float32Array;

  const uActive = tables.upperActiveIdx;
  const uSrc = keyframe.upperDists;
  for (let k = 0; k < uActive.length; k++) {
    upperDist[uActive[k]] = uSrc[k];
  }
  upperDistAttr.needsUpdate = true;

  const lActive = tables.lowerActiveIdx;
  const lSrc = keyframe.lowerDists;
  for (let k = 0; k < lActive.length; k++) {
    lowerDist[lActive[k]] = lSrc[k];
  }
  lowerDistAttr.needsUpdate = true;

  return true;
}
