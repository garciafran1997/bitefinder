"""
Safely migrates uncompressed .stl files in Supabase Storage (`stl-references`)
to lossless .stl.gz, caches them locally in `backend/.cache/`, updates
`reference_cases` paths & sizes, and deletes the old uncompressed .stl objects.
"""

from __future__ import annotations

import gzip
from pathlib import Path
import requests

from benchmark import SUPABASE_URL, SUPABASE_KEY, BUCKET, CACHE_DIR, fetch_cases_with_stls, download_cached

HEADERS_JSON = {
    "apikey": SUPABASE_KEY,
    "Authorization": f"Bearer {SUPABASE_KEY}",
    "Content-Type": "application/json",
}


def compress_and_upload(old_path: str) -> tuple[str, int, int]:
    """Download/cache old_path, gzip it, upload as .stl.gz, return (new_path, old_size, new_size)."""
    local_old = download_cached(old_path)
    raw = local_old.read_bytes()
    old_size = len(raw)

    if old_path.lower().endswith(".gz"):
        return old_path, old_size, old_size

    new_path = old_path + ".gz"
    local_new = CACHE_DIR / new_path
    local_new.parent.mkdir(parents=True, exist_ok=True)

    gz_bytes = gzip.compress(raw, compresslevel=6)
    local_new.write_bytes(gz_bytes)
    new_size = len(gz_bytes)

    upload_url = f"{SUPABASE_URL}/storage/v1/object/{BUCKET}/{new_path}"
    r = requests.post(
        upload_url,
        headers={
            "apikey": SUPABASE_KEY,
            "Authorization": f"Bearer {SUPABASE_KEY}",
            "Content-Type": "application/gzip",
            "x-upsert": "true",
        },
        data=gz_bytes,
        timeout=120,
    )
    r.raise_for_status()
    return new_path, old_size, new_size


def delete_old_objects(paths: list[str]):
    if not paths:
        return
    r = requests.delete(
        f"{SUPABASE_URL}/storage/v1/object/{BUCKET}",
        headers=HEADERS_JSON,
        json={"prefixes": paths},
        timeout=60,
    )
    r.raise_for_status()


def main():
    cases = fetch_cases_with_stls()
    print(f"Revisando {len(cases)} casos con STL en Supabase...\n", flush=True)

    total_before = 0
    total_after = 0
    migrated = 0

    for c in cases:
        u_old = c["upper_stl_path"]
        l_old = c["lower_stl_path"]
        if u_old.lower().endswith(".gz") and l_old.lower().endswith(".gz"):
            # Ensure cached locally
            download_cached(u_old)
            download_cached(l_old)
            continue

        print(f"Caso '{c['case_name']}' ({c['id'][:8]}):", flush=True)
        u_new, u_old_sz, u_new_sz = compress_and_upload(u_old)
        l_new, l_old_sz, l_new_sz = compress_and_upload(l_old)

        # Update DB row first before deleting old uncompressed files
        patch_url = f"{SUPABASE_URL}/rest/v1/reference_cases?id=eq.{c['id']}"
        r = requests.patch(
            patch_url,
            headers=HEADERS_JSON,
            json={
                "upper_stl_path": u_new,
                "lower_stl_path": l_new,
                "upper_stl_size": u_new_sz,
                "lower_stl_size": l_new_sz,
            },
            timeout=30,
        )
        r.raise_for_status()

        # Delete old uncompressed objects from Storage
        to_delete = [p for p in (u_old, l_old) if not p.lower().endswith(".gz")]
        delete_old_objects(to_delete)

        old_mb = (u_old_sz + l_old_sz) / (1024 * 1024)
        new_mb = (u_new_sz + l_new_sz) / (1024 * 1024)
        total_before += u_old_sz + l_old_sz
        total_after += u_new_sz + l_new_sz
        migrated += 1
        print(f"  ✅ {old_mb:.1f} MB -> {new_mb:.1f} MB (-{(1 - new_mb/old_mb)*100:.0f}%)", flush=True)

    print("\n=== RESUMEN DE COMPRESIÓN ===", flush=True)
    print(f"Casos comprimidos: {migrated}", flush=True)
    if total_before > 0:
        print(
            f"Espacio antes: {total_before/(1024*1024):.1f} MB -> "
            f"Después: {total_after/(1024*1024):.1f} MB "
            f"(ahorrado: {(total_before - total_after)/(1024*1024):.1f} MB)",
            flush=True,
        )


if __name__ == "__main__":
    main()
