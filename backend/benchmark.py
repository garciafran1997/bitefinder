"""
BiteFinder — Automatic Occlusion Benchmark against Real Supabase STLs

Downloads ground-truth (already well-occluded) upper/lower STL pairs from Supabase Storage,
caches them locally in `backend/.cache/`, artificially perturbs the lower jaw to simulate
a bad intraoral bite scan (open bite + lateral shift + tilt), runs `solve_occlusion_arrays`,
and measures the exact recovery error in millimeters and degrees!
"""

from __future__ import annotations

import gzip
import io
import os
from pathlib import Path
from typing import List, Dict

import numpy as np
import requests
import trimesh
from scipy.spatial.transform import Rotation

from solver import solve_occlusion_arrays

SUPABASE_URL = "https://fdtledshncgswjgnjoqi.supabase.co"
SUPABASE_KEY = "sb_publishable_TT6mRGVJDLn-Fj-EHF_Mjw_A6kvUxh2"
BUCKET = "stl-references"
CACHE_DIR = Path(__file__).parent / ".cache"


def fetch_cases_with_stls() -> List[Dict]:
    headers = {"apikey": SUPABASE_KEY, "Authorization": f"Bearer {SUPABASE_KEY}"}
    url = (
        f"{SUPABASE_URL}/rest/v1/reference_cases"
        "?select=id,case_name,upper_stl_path,lower_stl_path"
        "&upper_stl_path=not.is.null&lower_stl_path=not.is.null"
        "&order=uploaded_at.asc"
    )
    resp = requests.get(url, headers=headers, timeout=30)
    resp.raise_for_status()
    return resp.json()


def download_cached(stl_path: str) -> Path:
    local_path = CACHE_DIR / stl_path
    if local_path.exists() and local_path.stat().st_size > 0:
        return local_path
    local_path.parent.mkdir(parents=True, exist_ok=True)
    url = f"{SUPABASE_URL}/storage/v1/object/public/{BUCKET}/{stl_path}"
    print(f"  ↓ Descargando {stl_path} ...")
    with requests.get(url, stream=True, timeout=120) as r:
        r.raise_for_status()
        with open(local_path, "wb") as f:
            for chunk in r.iter_content(chunk_size=1024 * 1024):
                if chunk:
                    f.write(chunk)
    return local_path


def load_stl_mesh(path: Path) -> trimesh.Trimesh:
    """Load either plain .stl or gzip-compressed .stl.gz transparently."""
    if str(path).lower().endswith(".gz"):
        with gzip.open(path, "rb") as f:
            raw = f.read()
        return trimesh.load(io.BytesIO(raw), file_type="stl", force="mesh")
    return trimesh.load(path, force="mesh")


def run_benchmark():
    cases = fetch_cases_with_stls()
    if not cases:
        print("No se encontraron casos con STL en Supabase.")
        return

    print(f"=== BiteFinder Benchmark ({len(cases)} casos reales en Supabase) ===\n")

    # Realistic bad-bite perturbations (translation in mm, rotation in deg around lower centroid)
    perturbations = [
        ("Mordida abierta 4mm + giro 3°", np.array([1.2, -4.0, 0.8]), np.array([2.5, -1.5, 2.0])),
        ("Desviación lateral 2.5mm + inclinación 4°", np.array([-2.5, -3.0, 1.5]), np.array([-3.0, 2.0, -3.0])),
    ]

    all_rms = []
    all_rot = []
    all_times = []

    for c in cases:
        print(f"Caso '{c['case_name']}' ({c['id'][:8]}):")
        u_file = download_cached(c["upper_stl_path"])
        l_file = download_cached(c["lower_stl_path"])

        upper_mesh = load_stl_mesh(u_file)
        lower_mesh = load_stl_mesh(l_file)

        u_pos = np.asarray(upper_mesh.vertices, dtype=np.float64)
        u_nrm = np.asarray(upper_mesh.vertex_normals, dtype=np.float64)
        l_pos_gt = np.asarray(lower_mesh.vertices, dtype=np.float64)
        l_nrm_gt = np.asarray(lower_mesh.vertex_normals, dtype=np.float64)

        l_center = l_pos_gt.mean(axis=0)
        # Subsample 2000 GT vertices for RMS error metric
        rng = np.random.default_rng(123)
        eval_idx = rng.choice(len(l_pos_gt), size=min(2000, len(l_pos_gt)), replace=False)

        for label, d_trans, d_rot_deg in perturbations:
            # Apply artificial perturbation P to ground-truth lower jaw
            R_pert = Rotation.from_euler("xyz", d_rot_deg, degrees=True).as_matrix()
            t_pert = l_center - R_pert @ l_center + d_trans

            l_pos_bad = l_pos_gt @ R_pert.T + t_pert
            l_nrm_bad = l_nrm_gt @ R_pert.T

            # Solve!
            res = solve_occlusion_arrays(u_pos, u_nrm, l_pos_bad, l_nrm_bad)

            M_pred = np.array(res["matrixRowMajor"], dtype=np.float64)
            R_pred = M_pred[:3, :3]
            t_pred = M_pred[:3, 3]

            # Recovered lower vertices
            l_pos_rec = l_pos_bad[eval_idx] @ R_pred.T + t_pred
            vertex_errors = np.linalg.norm(l_pos_rec - l_pos_gt[eval_idx], axis=1)
            rms_mm = float(np.sqrt(np.mean(vertex_errors ** 2)))

            # Residual rotation error (R_pred @ R_pert should be Identity)
            R_err = R_pred @ R_pert
            rot_err_deg = float(np.rad2deg(Rotation.from_matrix(R_err).magnitude()))

            all_rms.append(rms_mm)
            all_rot.append(rot_err_deg)
            all_times.append(res["solveTimeMs"] / 1000.0)

            print(
                f"  • {label:<42} | RMS: {rms_mm:5.2f} mm | RotErr: {rot_err_deg:4.2f}° "
                f"| PenMax: {res['maxPenetrationMm']:4.2f} mm | Bal: {res['balanceScore']:3d}% "
                f"| Tiempo: {res['solveTimeMs']/1000:.2f}s"
            )
        print()

    if all_rms:
        print("=== RESUMEN GLOBAL ===")
        print(f"  Error RMS medio:     {np.mean(all_rms):.2f} mm")
        print(f"  Error rotación med.: {np.mean(all_rot):.2f}°")
        print(f"  Tiempo medio:        {np.mean(all_times):.2f} s")


if __name__ == "__main__":
    run_benchmark()
