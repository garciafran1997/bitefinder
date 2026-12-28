"""
Paso 3 — BiteFinder 3D AI Dataset (PyTorch)

Loads ground-truth (properly occluded) upper & lower dental STL pairs from Supabase Storage
(cached in backend/.cache/), extracts normalized occlusal point clouds + normals (N x 6),
and generates synthetic bad-bite perturbations on the fly for 6-DoF pose regression training.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import List, Tuple

import numpy as np
import torch
from scipy.spatial.transform import Rotation
from torch.utils.data import Dataset
import trimesh

# Reuse Supabase download/cache helpers from backend/benchmark.py
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from benchmark import fetch_cases_with_stls, download_cached  # noqa: E402
from solver import _normalize, _extract_occlusal_surface  # noqa: E402


class DentalOcclusionDataset(Dataset):
    """
    Each item returns:
      upper_pc: (N, 6) float32 tensor [xyz_norm, nxnynz]
      lower_pc: (N, 6) float32 tensor [xyz_norm, nxnynz] (artificially perturbed)
      target:   (6,)   float32 tensor [tx_norm, ty_norm, tz_norm, rx_rad, ry_rad, rz_rad]
                representing the exact 6-DoF transform that restores ground-truth occlusion.
    """

    def __init__(
        self,
        num_points: int = 2048,
        samples_per_case: int = 200,
        max_trans_mm: float = 6.0,
        max_rot_deg: float = 8.0,
        scale_mm: float = 40.0,
        case_indices: List[int] | None = None,
    ):
        self.num_points = num_points
        self.samples_per_case = samples_per_case
        self.max_trans_mm = max_trans_mm
        self.max_rot_deg = max_rot_deg
        self.scale_mm = scale_mm

        all_cases = fetch_cases_with_stls()
        if case_indices is not None:
            all_cases = [all_cases[i] for i in case_indices if i < len(all_cases)]

        self.meshes: List[Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = []
        for c in all_cases:
            u_path = download_cached(c["upper_stl_path"])
            l_path = download_cached(c["lower_stl_path"])
            u_mesh = trimesh.load(u_path, force="mesh")
            l_mesh = trimesh.load(l_path, force="mesh")

            up = np.asarray(u_mesh.vertices, dtype=np.float64)
            un = _normalize(np.asarray(u_mesh.vertex_normals, dtype=np.float64))
            lp = np.asarray(l_mesh.vertices, dtype=np.float64)
            ln = _normalize(np.asarray(l_mesh.vertex_normals, dtype=np.float64))

            # Center both arches on the upper arch centroid so coordinates are translation-invariant
            origin = up.mean(axis=0)
            up = up - origin
            lp = lp - origin

            cdir = _normalize(-lp.mean(axis=0))
            uop, uon = _extract_occlusal_surface(up, un, -cdir, max_points=8000)
            lop, lon = _extract_occlusal_surface(lp, ln, cdir, max_points=8000)
            self.meshes.append((uop, uon, lop, lon))

    def __len__(self) -> int:
        return len(self.meshes) * self.samples_per_case

    def _sample(self, pts: np.ndarray, nrm: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        replace = len(pts) < self.num_points
        idx = np.random.choice(len(pts), size=self.num_points, replace=replace)
        return pts[idx], nrm[idx]

    def __getitem__(self, index: int):
        case_idx = index % len(self.meshes)
        uop, uon, lop, lon = self.meshes[case_idx]

        u_p, u_n = self._sample(uop, uon)
        l_p_gt, l_n_gt = self._sample(lop, lon)

        # Random bad-bite perturbation applied to lower arch around its centroid
        pivot = l_p_gt.mean(axis=0)
        d_trans = np.random.uniform(-self.max_trans_mm, self.max_trans_mm, size=3)
        d_rot_rad = np.deg2rad(np.random.uniform(-self.max_rot_deg, self.max_rot_deg, size=3))

        R_pert = Rotation.from_rotvec(d_rot_rad).as_matrix()
        t_pert = pivot - R_pert @ pivot + d_trans

        l_p_bad = l_p_gt @ R_pert.T + t_pert
        l_n_bad = l_n_gt @ R_pert.T

        # Exact inverse transform (restores l_p_bad -> l_p_gt)
        R_gt = R_pert.T
        rotvec_gt = Rotation.from_matrix(R_gt).as_rotvec()
        bad_pivot = l_p_bad.mean(axis=0)
        # Translation of bad_pivot to gt pivot
        t_gt = pivot - bad_pivot

        upper_feat = np.concatenate([u_p / self.scale_mm, u_n], axis=1).astype(np.float32)
        lower_feat = np.concatenate([l_p_bad / self.scale_mm, l_n_bad], axis=1).astype(np.float32)
        target = np.concatenate([t_gt / self.scale_mm, rotvec_gt], axis=0).astype(np.float32)

        return (
            torch.from_numpy(upper_feat),
            torch.from_numpy(lower_feat),
            torch.from_numpy(target),
        )
