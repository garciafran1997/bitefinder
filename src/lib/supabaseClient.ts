/**
 * supabaseClient.ts
 * Thin REST wrapper around Supabase — uses native fetch, no SDK needed.
 */

const SUPABASE_URL = 'https://iitvzztzbxherdhdreuq.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlpdHZ6enR6YnhoZXJkaGRyZXVxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODAzMjgwNzMsImV4cCI6MjA5NTkwNDA3M30.VPGJc8YKt_EaC5WH3vWtXzyw5gZ1MOQT-i32-J71xG8';
const REST_URL = `${SUPABASE_URL}/rest/v1`;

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

export async function deleteReferenceCase(id: string): Promise<void> {
  const res = await fetch(`${REST_URL}/reference_cases?id=eq.${id}`, {
    method: 'DELETE',
    headers: BASE_HEADERS,
  });
  if (!res.ok) throw new Error('Error al eliminar caso de Supabase');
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
