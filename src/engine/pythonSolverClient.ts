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

export async function isPythonSolverAvailable(timeoutMs = 1500): Promise<string | null> {
  const baseUrl = getPythonSolverUrl();
  if (!baseUrl) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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

export async function solveWithPythonBackend(
  baseUrl: string,
  upperPositions: Float32Array,
  upperNormals: Float32Array,
  lowerPositions: Float32Array,
  lowerNormals: Float32Array
): Promise<OcclusionResult> {
  const form = new FormData();
  form.append(
    'upper_pos',
    new Blob([upperPositions.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
    'upper_pos.bin'
  );
  form.append(
    'upper_norm',
    new Blob([upperNormals.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
    'upper_norm.bin'
  );
  form.append(
    'lower_pos',
    new Blob([lowerPositions.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
    'lower_pos.bin'
  );
  form.append(
    'lower_norm',
    new Blob([lowerNormals.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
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
