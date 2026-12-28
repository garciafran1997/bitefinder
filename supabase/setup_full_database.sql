-- ============================================================================
-- BiteFinder — Configuración completa desde cero (Tabla + Storage)
-- Ejecuta este script en el SQL Editor del proyecto Supabase que elijas.
-- ============================================================================

-- 1. Crear tabla reference_cases
CREATE TABLE IF NOT EXISTS public.reference_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_name text NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),

  -- Upper arch fingerprint
  upper_vertex_count integer NOT NULL,
  upper_width double precision NOT NULL,
  upper_depth double precision NOT NULL,
  upper_height double precision NOT NULL,
  upper_z_histogram jsonb NOT NULL,
  upper_surface_area double precision NOT NULL,

  -- Lower arch fingerprint
  lower_vertex_count integer NOT NULL,
  lower_width double precision NOT NULL,
  lower_depth double precision NOT NULL,
  lower_height double precision NOT NULL,
  lower_z_histogram jsonb NOT NULL,
  lower_surface_area double precision NOT NULL,

  -- Bite parameters
  facing_dir_x double precision NOT NULL,
  facing_dir_y double precision NOT NULL,
  facing_dir_z double precision NOT NULL,
  bite_angle_x double precision NOT NULL,
  bite_angle_y double precision NOT NULL,
  bite_angle_z double precision NOT NULL,
  bite_depth double precision NOT NULL,
  arch_type text NOT NULL,
  contact_ratio double precision NOT NULL,
  verified boolean NOT NULL DEFAULT true,

  -- Stored full STL files in Supabase Storage
  upper_stl_path text,
  lower_stl_path text,
  upper_stl_size bigint,
  lower_stl_size bigint
);

-- 2. Políticas de acceso para la tabla reference_cases
ALTER TABLE public.reference_cases ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow anon select reference_cases" ON public.reference_cases;
CREATE POLICY "Allow anon select reference_cases"
ON public.reference_cases FOR SELECT
USING (true);

DROP POLICY IF EXISTS "Allow anon insert reference_cases" ON public.reference_cases;
CREATE POLICY "Allow anon insert reference_cases"
ON public.reference_cases FOR INSERT
WITH CHECK (true);

DROP POLICY IF EXISTS "Allow anon update reference_cases" ON public.reference_cases;
CREATE POLICY "Allow anon update reference_cases"
ON public.reference_cases FOR UPDATE
USING (true);

DROP POLICY IF EXISTS "Allow anon delete reference_cases" ON public.reference_cases;
CREATE POLICY "Allow anon delete reference_cases"
ON public.reference_cases FOR DELETE
USING (true);

-- 3. Crear bucket 'stl-references' en Supabase Storage (límite 100 MB por archivo)
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('stl-references', 'stl-references', true, 104857600)
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit;

-- 4. Políticas de acceso para el bucket 'stl-references'
DROP POLICY IF EXISTS "Allow public read stl-references" ON storage.objects;
CREATE POLICY "Allow public read stl-references"
ON storage.objects FOR SELECT
USING (bucket_id = 'stl-references');

DROP POLICY IF EXISTS "Allow anon insert stl-references" ON storage.objects;
CREATE POLICY "Allow anon insert stl-references"
ON storage.objects FOR INSERT
WITH CHECK (bucket_id = 'stl-references');

DROP POLICY IF EXISTS "Allow anon update stl-references" ON storage.objects;
CREATE POLICY "Allow anon update stl-references"
ON storage.objects FOR UPDATE
USING (bucket_id = 'stl-references');

DROP POLICY IF EXISTS "Allow anon delete stl-references" ON storage.objects;
CREATE POLICY "Allow anon delete stl-references"
ON storage.objects FOR DELETE
USING (bucket_id = 'stl-references');
