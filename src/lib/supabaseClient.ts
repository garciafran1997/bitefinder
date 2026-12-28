/**
 * supabaseClient.ts
 * Thin REST wrapper around Supabase — uses native fetch, no SDK needed.
 */

const SUPABASE_URL = 'https://fdtledshncgswjgnjoqi.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_TT6mRGVJDLn-Fj-EHF_Mjw_A6kvUxh2';
const REST_URL = `${SUPABASE_URL}/rest/v1`;
const STORAGE_URL = `${SUPABASE_URL}/storage/v1`;
export const STL_STORAGE_BUCKET = 'stl-references';

const BASE_HEADERS: Record<string, string> = {
  apikey: SUPABASE_ANON_KEY,
  Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
  'Content-Type': 'application/json',
  Prefer: 'return=representation',
};

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ReferenceCase {
  id?: string;
  case_name: string;
  uploaded_at?: string;

  // Upper arch fingerprint
  upper_vertex_count: number;
  upper_width: number;
  upper_depth: number;
  upper_height: number;
  upper_z_histogram: number[];
  upper_surface_area: number;

  // Lower arch fingerprint
  lower_vertex_count: number;
  lower_width: number;
  lower_depth: number;
  lower_height: number;
  lower_z_histogram: number[];
  lower_surface_area: number;

  // Bite parameters extracted from pre-aligned STLs
  facing_dir_x: number;
  facing_dir_y: number;
  facing_dir_z: number;
  bite_angle_x: number;
  bite_angle_y: number;
  bite_angle_z: number;
  bite_depth: number;
  arch_type: string; // 'square' | 'tapered' | 'ovoid'
  contact_ratio: number;
  verified: boolean;

  // Stored full STL files in Supabase Storage (for benchmarking & 3D AI training)
  upper_stl_path?: string | null;
  lower_stl_path?: string | null;
  upper_stl_size?: number | null;
  lower_stl_size?: number | null;
}

/** Minimal seed passed to the occlusion solver to warm-start the search. */
export interface ReferenceSeed {
  facingDir: { x: number; y: number; z: number };
  bite_angle_x: number;
  bite_angle_y: number;
  bite_angle_z: number;
  bite_depth: number;
  similarity: number;   // 0–1
  caseName: string;
}

// ─── REST Helpers ────────────────────────────────────────────────────────────

export async function insertReferenceCase(
  data: Omit<ReferenceCase, 'id' | 'uploaded_at'>
): Promise<void> {
  const res = await fetch(`${REST_URL}/reference_cases`, {
    method: 'POST',
    headers: BASE_HEADERS,
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Supabase insert error: ${err}`);
  }
}

export async function getAllReferenceCases(): Promise<ReferenceCase[]> {
  const res = await fetch(
    `${REST_URL}/reference_cases?order=uploaded_at.desc`,
    { headers: BASE_HEADERS }
  );
  if (!res.ok) throw new Error('Error al obtener casos de referencia de Supabase');
  return res.json();
}

export async function deleteReferenceCase(
  id: string,
  stlPaths?: (string | null | undefined)[]
): Promise<void> {
  // Best-effort cleanup of stored STL files
  const validPaths = (stlPaths ?? []).filter((p): p is string => Boolean(p));
  if (validPaths.length > 0) {
    try {
      await deleteSTLFiles(validPaths);
    } catch (e) {
      console.warn('No se pudieron borrar los STL de Storage:', e);
    }
  }

  const res = await fetch(`${REST_URL}/reference_cases?id=eq.${id}`, {
    method: 'DELETE',
    headers: BASE_HEADERS,
  });
  if (!res.ok) throw new Error('Error al eliminar caso de Supabase');
}

// ─── Storage Helpers (Full STL Archive) ──────────────────────────────────────

function sanitizeSegment(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'case';
}

async function gzipFile(file: File): Promise<{ blob: Blob; compressed: boolean }> {
  if (typeof CompressionStream === 'undefined') {
    return { blob: file, compressed: false };
  }
  const stream = file.stream().pipeThrough(new CompressionStream('gzip'));
  const blob = await new Response(stream, {
    headers: { 'Content-Type': 'application/gzip' },
  }).blob();
  return { blob, compressed: true };
}

export async function uploadSTLFile(
  file: File,
  caseName: string,
  jaw: 'upper' | 'lower',
  folderId?: string
): Promise<{ path: string; size: number }> {
  const prefix = folderId ?? `${Date.now()}_${sanitizeSegment(caseName)}`;
  const { blob, compressed } = await gzipFile(file);
  const ext = compressed ? 'stl.gz' : 'stl';
  const objectPath = `${prefix}/${jaw}.${ext}`;

  const res = await fetch(`${STORAGE_URL}/object/${STL_STORAGE_BUCKET}/${objectPath}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      'Content-Type': compressed ? 'application/gzip' : 'application/octet-stream',
      'x-upsert': 'true',
    },
    body: blob,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(
      `Error subiendo STL (${jaw}) a Supabase Storage. Asegúrate de haber ejecutado supabase/step1_stl_storage.sql. Detalle: ${errText}`
    );
  }

  return { path: objectPath, size: blob.size };
}

export async function deleteSTLFiles(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const res = await fetch(`${STORAGE_URL}/object/${STL_STORAGE_BUCKET}`, {
    method: 'DELETE',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prefixes: paths }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Error eliminando STL de Storage: ${errText}`);
  }
}

export function getSTLPublicUrl(path: string): string {
  return `${STORAGE_URL}/object/public/${STL_STORAGE_BUCKET}/${path}`;
}

export async function countReferenceCases(): Promise<number> {
  const res = await fetch(
    `${REST_URL}/reference_cases?select=id`,
    {
      headers: {
        ...BASE_HEADERS,
        Prefer: 'count=exact',
        'Range-Unit': 'items',
        Range: '0-0',
      },
    }
  );
  const range = res.headers.get('content-range'); // e.g. "0-0/47"
  if (!range) return 0;
  const total = range.split('/')[1];
  return parseInt(total ?? '0', 10);
}
