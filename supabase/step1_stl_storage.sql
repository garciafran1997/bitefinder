-- ============================================================================
-- BiteFinder — Paso 1: Almacenamiento de STLs completos en Supabase Storage
-- Ejecuta este script en el SQL Editor de tu proyecto Supabase.
-- ============================================================================

-- 1. Añadir columnas para guardar las rutas y tamaños de los STLs en reference_cases
ALTER TABLE public.reference_cases
  ADD COLUMN IF NOT EXISTS upper_stl_path text,
  ADD COLUMN IF NOT EXISTS lower_stl_path text,
  ADD COLUMN IF NOT EXISTS upper_stl_size bigint,
  ADD COLUMN IF NOT EXISTS lower_stl_size bigint;

-- 2. Crear el bucket 'stl-references' en Supabase Storage (límite 100 MB por archivo)
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('stl-references', 'stl-references', true, 104857600)
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit;

-- 3. Políticas de acceso para el bucket 'stl-references'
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
