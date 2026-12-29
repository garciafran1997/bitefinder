/**
 * dynamicOcclusion.ts
 * Virtual Dental Articulator with real BVH tooth-to-tooth contact guidance
 * and fast live contact-heatmap updates during mandibular excursions
 * (Right Canine Guidance, Left Canine Guidance, and Protrusive Incisal Guidance).
 */

import * as THREE from 'three';

export interface ExcursionKeyframe {
  tx: number;
  ty: number;
  tz: number;
  rx: number;
  ry: number;
  rz: number;
}

export interface ExcursionTables {
  right: ExcursionKeyframe[];
  left: ExcursionKeyframe[];
  protrusive: ExcursionKeyframe[];
  upperActiveIdx: Uint32Array;
  lowerActiveIdx: Uint32Array;
  /** Occluded upper geometry (upperTransform + occlusionMatrix^-1 applied) with BVH */
  upperOccludedMatrix: THREE.Matrix4;
  upperOccludedMatrixInv: THREE.Matrix4;
}

/**
 * Sample ~maxSamples occlusal vertices from the lower arch (top 45% in Y, facing upward).
 */
function sampleLowerOcclusalPoints(
  lowerGeom: THREE.BufferGeometry,
  maxSamples = 420
): THREE.Vector3[] {
  const pos = lowerGeom.attributes.position;
  const nrm = lowerGeom.attributes.normal;
  lowerGeom.computeBoundingBox();
  const box = lowerGeom.boundingBox!;
  const yCut = box.max.y - (box.max.y - box.min.y) * 0.48;

  const candidates: number[] = [];
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    if (y >= yCut && (!nrm || nrm.getY(i) > 0.1)) {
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
 * Extract indices of vertices inside the opposing arch's expanded bounding box
 * so live heatmap updates only query vertices that can physically come into contact.
 */
function extractActiveIndices(
  geom: THREE.BufferGeometry,
  geomToWorld: THREE.Matrix4,
  opposingWorldBox: THREE.Box3,
  marginMm = 6.5,
  maxVerts = 32000
): Uint32Array {
  const expanded = opposingWorldBox.clone().expandByScalar(marginMm);
  const pos = geom.attributes.position;
  const temp = new THREE.Vector3();
  const found: number[] = [];

  for (let i = 0; i < pos.count; i++) {
    temp.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(geomToWorld);
    if (expanded.containsPoint(temp)) {
      found.push(i);
    }
  }

  // If mesh is super high-res (>32k active verts), keep all in a strided set?
  // No — if we stride, skipped vertices would stay uncolored! Better: keep all active vertices
  // up to a tighter margin so every triangle in the contact zone updates smoothly.
  if (found.length > maxVerts && marginMm > 3.5) {
    return extractActiveIndices(geom, geomToWorld, opposingWorldBox, 3.5, maxVerts * 2);
  }
  return new Uint32Array(found);
}

/**
 * Compute whether lower occlusal sample points penetrate the upper arch BVH at a given
 * lower-jaw translation (tx, ty, tz) and small rotation (rx, ry, rz).
 * Returns minimum signed distance (negative = penetration, positive = gap).
 */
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
  const pWorld = new THREE.Vector3();
  const pUpperLocal = new THREE.Vector3();
  const hitNormal = new THREE.Vector3();
  const toSource = new THREE.Vector3();

  // Combined matrix: lower local -> shifted world -> upper local
  const combined = new THREE.Matrix4().multiplyMatrices(upperToWorldInv, lowerDeltaMat);

  let minSigned = Infinity;

  for (let i = 0; i < samplePts.length; i++) {
    pUpperLocal.copy(samplePts[i]).applyMatrix4(combined);

    target.distance = Infinity;
    target.faceIndex = -1;

    const hit = bvh.closestPointToPoint(pUpperLocal, target, 0, 5.0);
    if (!hit || !target.point || target.distance >= 5.0) continue;

    let signed = target.distance;

    // Determine inside vs outside using the hit face normal
    if (target.faceIndex !== -1 && upperNorm) {
      let a: number, b: number, c: number;
      if (upperIdx) {
        a = upperIdx.getX(target.faceIndex * 3);
        b = upperIdx.getX(target.faceIndex * 3 + 1);
        c = upperIdx.getX(target.faceIndex * 3 + 2);
      } else {
        a = target.faceIndex * 3;
        b = target.faceIndex * 3 + 1;
        c = target.faceIndex * 3 + 2;
      }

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

    if (signed < minSigned) {
      minSigned = signed;
    }
  }

  // Fallback if all points were >5mm away
  void pWorld;
  return minSigned === Infinity ? 5.0 : minSigned;
}

/**
 * Find the exact vertical contact height `ty` via binary search so the lower arch
 * glides in real physical tooth-to-tooth contact along the upper canine/incisal slope.
 */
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

  // Target contact: slight real contact (~ -0.05 mm to +0.02 mm) without deep interpenetration
  const targetSigned = -0.04;

  let lo = Math.min(prevTy - 4.5, -6.0);
  let hi = Math.max(prevTy + 2.5, 1.5);

  for (let iter = 0; iter < 10; iter++) {
    const mid = 0.5 * (lo + hi);
    mat.compose(new THREE.Vector3(tx, mid, tz), quat, scale);
    const minSigned = measureMinSignedDistance(samplePts, upperGeom, upperToWorldInv, mat);

    if (minSigned < targetSigned) {
      // Penetrating too much -> move lower jaw DOWN (more negative Y)
      hi = mid;
    } else {
      // Still a gap -> move lower jaw UP (toward upper teeth)
      lo = mid;
    }
  }

  // Clamp so the jaw never jumps wildly upward or drops absurdly low
  return Math.max(-6.0, Math.min(0.8, 0.5 * (lo + hi)));
}

/**
 * Build real contact-following excursion trajectories for Right Canine Guidance,
 * Left Canine Guidance, and Protrusive Incisal Guidance.
 */
export function buildExcursionTables(
  upperGeom: THREE.BufferGeometry,
  lowerGeom: THREE.BufferGeometry,
  upperOccludedMatrix: THREE.Matrix4
): ExcursionTables {
  // Ensure BVH trees exist on both geometries
  // @ts-ignore
  if (!upperGeom.boundsTree && upperGeom.computeBoundsTree) upperGeom.computeBoundsTree();
  // @ts-ignore
  if (!lowerGeom.boundsTree && lowerGeom.computeBoundsTree) lowerGeom.computeBoundsTree();

  const upperOccludedMatrixInv = upperOccludedMatrix.clone().invert();
  const samplePts = sampleLowerOcclusalPoints(lowerGeom, 420);

  const steps = 14;

  const buildPath = (
    maxTx: number,
    maxTz: number,
    maxRx: number,
    maxRy: number,
    maxRz: number
  ): ExcursionKeyframe[] => {
    const frames: ExcursionKeyframe[] = [
      { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 },
    ];
    let prevTy = 0;
    for (let s = 1; s <= steps; s++) {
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
      // Smooth slight step noise while staying locked to the real tooth slope
      const smoothedTy = 0.75 * ty + 0.25 * prevTy;
      prevTy = smoothedTy;
      frames.push({ tx, ty: smoothedTy, tz, rx, ry, rz });
    }
    return frames;
  };

  // Right lateral (Guía Canina Derecha: -X), Left lateral (+X), Protrusive (+Z)
  const right = buildPath(-4.2, 0.35, 0.012, 0.025, 0.02);
  const left = buildPath(4.2, 0.35, 0.012, -0.025, -0.02);
  const protrusive = buildPath(0, 4.8, 0.032, 0, 0);

  // Build active-zone vertex lists for fast live heatmap updates
  upperGeom.computeBoundingBox();
  lowerGeom.computeBoundingBox();
  const upperWorldBox = upperGeom.boundingBox!.clone().applyMatrix4(upperOccludedMatrix);
  const lowerWorldBox = lowerGeom.boundingBox!.clone();

  const upperActiveIdx = extractActiveIndices(
    upperGeom,
    upperOccludedMatrix,
    lowerWorldBox,
    6.5
  );
  const lowerActiveIdx = extractActiveIndices(
    lowerGeom,
    new THREE.Matrix4(),
    upperWorldBox,
    6.5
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
 * Sample an ExcursionKeyframe smoothly at normalized excursion fraction `u` in [0, 1].
 */
export function sampleExcursionFrame(
  table: ExcursionKeyframe[],
  u: number
): ExcursionKeyframe {
  const clamped = Math.max(0, Math.min(1, u));
  const scaled = clamped * (table.length - 1);
  const i0 = Math.floor(scaled);
  const i1 = Math.min(table.length - 1, i0 + 1);
  const t = scaled - i0;
  const a = table[i0];
  const b = table[i1];
  return {
    tx: a.tx + (b.tx - a.tx) * t,
    ty: a.ty + (b.ty - a.ty) * t,
    tz: a.tz + (b.tz - a.tz) * t,
    rx: a.rx + (b.rx - a.rx) * t,
    ry: a.ry + (b.ry - a.ry) * t,
    rz: a.rz + (b.rz - a.rz) * t,
  };
}

/**
 * Fast live contact heatmap update on both jaws during mandibular excursions.
 * Uses only the pre-filtered occlusal active vertices + tight 0.55 mm BVH pruning
 * so the contact scale updates in real time as the canines/incisors glide!
 */
export function updateDynamicContactHeatmap(
  upperGeom: THREE.BufferGeometry,
  lowerGeom: THREE.BufferGeometry,
  tables: ExcursionTables,
  frame: ExcursionKeyframe
): void {
  // @ts-ignore
  const upperBvh = upperGeom.boundsTree;
  // @ts-ignore
  const lowerBvh = lowerGeom.boundsTree;
  if (!upperBvh || !lowerBvh) return;

  const upperDistAttr = upperGeom.attributes.contactDistance as THREE.BufferAttribute | undefined;
  const lowerDistAttr = lowerGeom.attributes.contactDistance as THREE.BufferAttribute | undefined;
  if (!upperDistAttr || !lowerDistAttr) return;

  const upperDist = upperDistAttr.array as Float32Array;
  const lowerDist = lowerDistAttr.array as Float32Array;

  // Lower jaw delta matrix in world space
  const lowerDelta = new THREE.Matrix4().compose(
    new THREE.Vector3(frame.tx, frame.ty, frame.tz),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(frame.rx, frame.ry, frame.rz)),
    new THREE.Vector3(1, 1, 1)
  );
  const lowerDeltaInv = lowerDelta.clone().invert();

  // lowerLocal -> upperLocal = upperOccludedMatrixInv * lowerDelta
  const lowerToUpper = new THREE.Matrix4().multiplyMatrices(
    tables.upperOccludedMatrixInv,
    lowerDelta
  );
  // upperLocal -> lowerLocal = lowerDeltaInv * upperOccludedMatrix
  const upperToLower = new THREE.Matrix4().multiplyMatrices(
    lowerDeltaInv,
    tables.upperOccludedMatrix
  );

  const queryMax = 0.55; // matches the 0.50 mm Dental Heatmap Legend
  const target = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
  const p = new THREE.Vector3();

  // 1. Update LOWER jaw active occlusal vertices against UPPER BVH
  const lPos = lowerGeom.attributes.position.array as Float32Array;
  const lActive = tables.lowerActiveIdx;
  for (let k = 0; k < lActive.length; k++) {
    const idx = lActive[k];
    const i3 = idx * 3;
    p.set(lPos[i3], lPos[i3 + 1], lPos[i3 + 2]).applyMatrix4(lowerToUpper);

    target.distance = Infinity;
    target.faceIndex = -1;
    const hit = upperBvh.closestPointToPoint(p, target, 0, queryMax);
    lowerDist[idx] = hit && target.distance < queryMax ? target.distance : 999.0;
  }
  lowerDistAttr.needsUpdate = true;

  // 2. Update UPPER jaw active occlusal vertices against LOWER BVH
  const uPos = upperGeom.attributes.position.array as Float32Array;
  const uActive = tables.upperActiveIdx;
  for (let k = 0; k < uActive.length; k++) {
    const idx = uActive[k];
    const i3 = idx * 3;
    p.set(uPos[i3], uPos[i3 + 1], uPos[i3 + 2]).applyMatrix4(upperToLower);

    target.distance = Infinity;
    target.faceIndex = -1;
    const hit = lowerBvh.closestPointToPoint(p, target, 0, queryMax);
    upperDist[idx] = hit && target.distance < queryMax ? target.distance : 999.0;
  }
  upperDistAttr.needsUpdate = true;
}
