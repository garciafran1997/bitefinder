/**
 * pythonSolverClient.ts
 * Connects BiteFinder frontend to the Scientific 6-DoF Python Backend (FastAPI).
 * Uses VITE_SOLVER_API_URL if configured, or http://localhost:7860 when running locally.
 * Falls back gracefully to the browser WebWorker if the Python API is unreachable.
 */

import * as THREE from 'three';
import type { OcclusionResult } from './OcclusionSolver';

const DEFAULT_LOCAL_API = 'http://localhost:7860';

export function getPythonSolverUrl(): string | null {
  const envUrl = import.meta.env.VITE_SOLVER_API_URL as string | undefined;
  if (envUrl && envUrl.trim() !== '') {
    return envUrl.trim().replace(/\/+$/, '');
  }
  // Automatically try local Python backend when running on localhost
  if (
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
  ) {
    return DEFAULT_LOCAL_API;
  }
  return null;
}

export async function isPythonSolverAvailable(timeoutMs?: number): Promise<string | null> {
  const baseUrl = getPythonSolverUrl();
  if (!baseUrl) return null;

  // Give remote free-tier servers (e.g. Render) up to 45s to wake from sleep,
  // while keeping localhost detection snappy (1.5s).
  const isLocal = baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1');
  const effectiveTimeout = timeoutMs ?? (isLocal ? 1500 : 45000);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: controller.signal });
    if (!res.ok) return null;
    return baseUrl;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function subsampleGeometry(
  positions: Float32Array,
  normals: Float32Array,
  maxVertices = 60000
): { pos: Float32Array; norm: Float32Array } {
  const count = Math.floor(positions.length / 3);
  if (count <= maxVertices) {
    return { pos: positions, norm: normals };
  }
  const stride = Math.ceil(count / maxVertices);
  const outCount = Math.ceil(count / stride);
  const pos = new Float32Array(outCount * 3);
  const norm = new Float32Array(outCount * 3);
  let dst = 0;
  for (let i = 0; i < count; i += stride) {
    const src = i * 3;
    pos[dst] = positions[src];
    pos[dst + 1] = positions[src + 1];
    pos[dst + 2] = positions[src + 2];
    norm[dst] = normals[src];
    norm[dst + 1] = normals[src + 1];
    norm[dst + 2] = normals[src + 2];
    dst += 3;
  }
  return { pos, norm };
}

export async function solveWithPythonBackend(
  baseUrl: string,
  upperPositions: Float32Array,
  upperNormals: Float32Array,
  lowerPositions: Float32Array,
  lowerNormals: Float32Array
): Promise<OcclusionResult> {
  // Subsample to <=60k vertices/arch so uploads stay ~2.5 MB and fit easily in 512 MB RAM servers
  const uSub = subsampleGeometry(upperPositions, upperNormals, 60000);
  const lSub = subsampleGeometry(lowerPositions, lowerNormals, 60000);

  const form = new FormData();
  form.append(
    'upper_pos',
    new Blob([uSub.pos.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
    'upper_pos.bin'
  );
  form.append(
    'upper_norm',
    new Blob([uSub.norm.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
    'upper_norm.bin'
  );
  form.append(
    'lower_pos',
    new Blob([lSub.pos.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
    'lower_pos.bin'
  );
  form.append(
    'lower_norm',
    new Blob([lSub.norm.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
    'lower_norm.bin'
  );

  const res = await fetch(`${baseUrl}/solve-arrays`, {
    method: 'POST',
    body: form,
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Python solver HTTP ${res.status}: ${detail}`);
  }

  const data = await res.json();

  return {
    transformMatrix: data.transformMatrix,
    occlusionOffset: new THREE.Vector3(
      data.occlusionOffset.x,
      data.occlusionOffset.y,
      data.occlusionOffset.z
    ),
    occlusionRotation: new THREE.Euler(
      data.occlusionRotation.x,
      data.occlusionRotation.y,
      data.occlusionRotation.z,
      data.occlusionRotation.order ?? 'XYZ'
    ),
    minimumDistance: data.minimumDistance ?? 0,
    totalContacts: data.totalContacts ?? 0,
    contactsAnterior: data.contactsAnterior ?? 0,
    contactsPostLeft: data.contactsPostLeft ?? 0,
    contactsPostRight: data.contactsPostRight ?? 0,
    balanceScore: data.balanceScore ?? 0,
    solveTimeMs: data.solveTimeMs ?? 0,
    iterations: data.iterations ?? 0,
    contactPoints: [],
    contactDistances: [],
  };
}
