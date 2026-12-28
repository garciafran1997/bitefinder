"""
BiteFinder — Scientific 6-DoF Dental Occlusion Solver (Python / NumPy / SciPy)

Finds Maximum Intercuspation Position (MIP) between an upper and lower dental arch
using:
  1. Automatic occlusal surface & anatomical arch-frame extraction (PCA).
  2. Fast normal-signed distance field via cKDTree (detects both proximity and
     true interpenetration without passing teeth through each other).
  3. Coarse-to-fine 6-DoF clinical optimization (Powell + Nelder-Mead) balancing:
     - Strict interpenetration barrier
     - Maximal intercuspation contact area
     - Bilateral tripod stability (Anterior + Posterior Left + Posterior Right)
     - Opposing-normal cusp-fossa / wear-facet engagement

Matrix convention (matching Three.js DentalAppViewer):
  The returned 4x4 transform M maps LOWER jaw points into occlusion with the
  static UPPER jaw: p_lower_occluded = R @ p_lower + t.
  `transformMatrix` is returned as a 16-element column-major list (Three.js
  Matrix4.elements format).
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Dict, Optional, Tuple

import numpy as np
from scipy.optimize import minimize
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation


@dataclass
class SolverConfig:
    coarse_samples: int = 600
    fine_samples: int = 1400
    penetration_tolerance_mm: float = 0.06
    contact_threshold_mm: float = 0.22
    near_contact_mm: float = 1.50
    max_rotation_deg: float = 10.0
    max_lateral_shift_mm: float = 8.0


def _normalize(v: np.ndarray, eps: float = 1e-12) -> np.ndarray:
    n = np.linalg.norm(v, axis=-1, keepdims=True)
    return v / np.maximum(n, eps)


def _voxel_downsample(
    points: np.ndarray, normals: np.ndarray, voxel_size: float
) -> Tuple[np.ndarray, np.ndarray]:
    """Fast grid-based spatial downsampling keeping one representative per voxel."""
    if len(points) == 0:
        return points, normals
    keys = np.floor(points / voxel_size).astype(np.int64)
    # Pack 3D integer keys into a structured view for fast np.unique
    mins = keys.min(axis=0)
    shifted = keys - mins
    dims = shifted.max(axis=0) + 1
    flat_keys = (
        shifted[:, 0] * (dims[1] * dims[2])
        + shifted[:, 1] * dims[2]
        + shifted[:, 2]
    )
    _, unique_idx = np.unique(flat_keys, return_index=True)
    return points[unique_idx], normals[unique_idx]


def _extract_occlusal_surface(
    points: np.ndarray,
    normals: np.ndarray,
    facing_dir: np.ndarray,
    max_points: int = 25000,
) -> Tuple[np.ndarray, np.ndarray]:
    """
    Extract vertices belonging to the occlusal surface of a dental arch.
    Combines:
      - Normal alignment toward the opposing arch (dot(n, facing_dir) > 0.15)
      - Occlusal height band (top 55% along facing_dir, discarding gingival base)
    """
    dots = points @ facing_dir
    h_min, h_max = float(np.percentile(dots, 5)), float(np.percentile(dots, 99.5))
    h_span = max(h_max - h_min, 1.0)
    height_cut = h_max - 0.55 * h_span

    n_dots = normals @ facing_dir
    mask = (n_dots > 0.12) & (dots >= height_cut)

    if np.count_nonzero(mask) < 300:
        # Relax filter if scan is partial or noisy
        mask = (n_dots > -0.05) & (dots >= h_max - 0.70 * h_span)
    if np.count_nonzero(mask) < 100:
        mask = np.ones(len(points), dtype=bool)

    occ_pts = points[mask]
    occ_nrm = _normalize(normals[mask])

    if len(occ_pts) > max_points:
        # Estimate voxel size to hit roughly max_points uniformly across the arch
        bbox = occ_pts.max(axis=0) - occ_pts.min(axis=0)
        area_approx = max(float(np.sort(bbox)[1] * np.sort(bbox)[2]), 100.0)
        voxel = max(0.15, float(np.sqrt(area_approx / max_points)))
        occ_pts, occ_nrm = _voxel_downsample(occ_pts, occ_nrm, voxel)

    return occ_pts.astype(np.float64), occ_nrm.astype(np.float64)


def _compute_arch_frame(
    occ_points: np.ndarray, closing_dir: np.ndarray
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """
    Compute an anatomical orthonormal basis (right_axis, ap_axis, closing_dir)
    for the occlusal arch using 2D PCA in the plane orthogonal to `closing_dir`.

    Returns:
      centroid, right_axis (ML), ap_axis (anterior-posterior), up_axis (closing_dir)
    """
    up = _normalize(closing_dir.astype(np.float64))
    centroid = occ_points.mean(axis=0)
    rel = occ_points - centroid
    # Project onto occlusal plane
    proj = rel - np.outer(rel @ up, up)

    cov = (proj.T @ proj) / max(len(proj), 1)
    eigvals, eigvecs = np.linalg.eigh(cov)
    # Largest two eigenvectors lie in the occlusal plane
    order = np.argsort(eigvals)[::-1]
    e1 = eigvecs[:, order[0]]
    e2 = eigvecs[:, order[1]]

    # Make strictly orthogonal to `up`
    e1 = _normalize(e1 - np.dot(e1, up) * up)
    e2 = _normalize(np.cross(up, e1))

    # In a dental arch (horseshoe/U-shape), width (ML) is typically the widest axis
    # and AP is perpendicular to it. Ensure right-handed frame.
    right_axis = e1
    ap_axis = e2
    return centroid, right_axis, ap_axis, up


def _classify_zone_masks(
    pts: np.ndarray,
    centroid: np.ndarray,
    right_axis: np.ndarray,
    ap_axis: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Split occlusal points into 3 anatomical stability zones:
      - Anterior (front 35% along AP axis)
      - Posterior Left
      - Posterior Right
    """
    rel = pts - centroid
    ml = rel @ right_axis
    ap = rel @ ap_axis

    # Determine which side of ap_axis is anterior (narrower arch width = incisors)
    ap_med = float(np.median(ap))
    pos_width = float(np.std(ml[ap >= ap_med])) if np.any(ap >= ap_med) else 1.0
    neg_width = float(np.std(ml[ap < ap_med])) if np.any(ap < ap_med) else 1.0
    if neg_width < pos_width:
        ap = -ap  # Flip so positive AP points toward the anterior incisors

    ap_cut = float(np.percentile(ap, 65))
    anterior = ap >= ap_cut
    post_left = (~anterior) & (ml < 0.0)
    post_right = (~anterior) & (ml >= 0.0)
    return anterior, post_left, post_right


def _sample_uniform(
    pts: np.ndarray, nrm: np.ndarray, n_samples: int, seed: int = 42
) -> Tuple[np.ndarray, np.ndarray]:
    if len(pts) <= n_samples:
        return pts, nrm
    rng = np.random.default_rng(seed)
    idx = rng.choice(len(pts), size=n_samples, replace=False)
    return pts[idx], nrm[idx]


def _evaluate_signed_distances(
    transformed_pts: np.ndarray,
    transformed_nrm: np.ndarray,
    upper_tree: cKDTree,
    upper_pts: np.ndarray,
    upper_nrm: np.ndarray,
    max_query_dist: float = 12.0,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Compute fast normal-signed distance from lower occlusal points to the upper
    occlusal surface:
      - Positive: separation gap (mm)
      - Negative: interpenetration depth (mm)

    Also returns unsigned Euclidean distance and opposing normal alignment score.
    """
    dists, idx = upper_tree.query(
        transformed_pts, k=1, distance_upper_bound=max_query_dist, workers=-1
    )
    valid = np.isfinite(dists) & (idx < len(upper_pts))

    signed = np.full(len(transformed_pts), max_query_dist, dtype=np.float64)
    normal_align = np.zeros(len(transformed_pts), dtype=np.float64)

    if np.any(valid):
        v_pts = transformed_pts[valid]
        v_nrm = transformed_nrm[valid]
        q_pts = upper_pts[idx[valid]]
        q_nrm = upper_nrm[idx[valid]]

        # Vector from nearest upper surface point to lower point
        diff = v_pts - q_pts
        # Upper normal points outward (toward lower jaw).
        # If dot(diff, q_nrm) > 0 -> lower point is OUTSIDE upper tooth (gap).
        # If dot(diff, q_nrm) < 0 -> lower point is INSIDE upper tooth (penetration!).
        proj = np.einsum("ij,ij->i", diff, q_nrm)
        euc = dists[valid]

        # Smooth sign: use Euclidean magnitude with sign from normal projection
        # Only mark as penetrating when point is close enough that local tangent plane is valid
        is_pen = (proj < 0.0) & (euc < 3.5)
        s = np.where(is_pen, -euc, euc)
        signed[valid] = s

        # Opposing normals (lower faces up, upper faces down -> dot ~ -1)
        normal_align[valid] = np.clip(-np.einsum("ij,ij->i", v_nrm, q_nrm), 0.0, 1.0)

    return signed, dists, normal_align


def _build_transform(
    params: np.ndarray,
    pivot: np.ndarray,
    right_axis: np.ndarray,
    ap_axis: np.ndarray,
    up_axis: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray]:
    """
    Build rotation matrix R (3x3) and translation vector t (3,) from 6 parameters:
      params = [t_right, t_ap, t_up, r_right, r_ap, r_up]
    where translations are in mm and rotations are in radians around `pivot`.
    """
    t_local = params[:3]
    r_local = params[3:6]

    # Basis matrix B whose columns are [right_axis, ap_axis, up_axis]
    B = np.column_stack([right_axis, ap_axis, up_axis])
    rotvec_world = B @ r_local
    R = Rotation.from_rotvec(rotvec_world).as_matrix()
    t_world = B @ t_local

    # p' = R @ (p - pivot) + pivot + t_world = R @ p + (pivot - R @ pivot + t_world)
    t = pivot - R @ pivot + t_world
    return R, t


def solve_occlusion_arrays(
    upper_positions: np.ndarray,
    upper_normals: np.ndarray,
    lower_positions: np.ndarray,
    lower_normals: np.ndarray,
    config: Optional[SolverConfig] = None,
    diagnostic_matrix: Optional[np.ndarray] = None,
) -> Dict:
    """
    Solve 6-DoF dental occlusion from raw vertex position & normal arrays (N, 3).

    diagnostic_matrix: optional 4x4 row-major ground-truth transform (benchmark only).
    When provided, the objective is also evaluated at the ground-truth pose so we can
    tell whether failures come from the cost function or from the optimizer.
    """
    t0 = time.perf_counter()
    cfg = config or SolverConfig()

    upper_pos = np.asarray(upper_positions, dtype=np.float64).reshape(-1, 3)
    upper_nrm = _normalize(np.asarray(upper_normals, dtype=np.float64).reshape(-1, 3))
    lower_pos = np.asarray(lower_positions, dtype=np.float64).reshape(-1, 3)
    lower_nrm = _normalize(np.asarray(lower_normals, dtype=np.float64).reshape(-1, 3))

    # 1. Estimate closing direction (Lower -> Upper)
    upper_center = upper_pos.mean(axis=0)
    lower_center = lower_pos.mean(axis=0)
    closing_dir = _normalize(upper_center - lower_center)

    # 2. Extract occlusal surfaces
    upper_occ_pts, upper_occ_nrm = _extract_occlusal_surface(
        upper_pos, upper_nrm, -closing_dir, max_points=30000
    )
    lower_occ_pts, lower_occ_nrm = _extract_occlusal_surface(
        lower_pos, lower_nrm, closing_dir, max_points=20000
    )

    # 3. Anatomical arch frame & stability zones on lower arch
    lower_pivot, right_axis, ap_axis, up_axis = _compute_arch_frame(
        lower_occ_pts, closing_dir
    )
    upper_occ_centroid = upper_occ_pts.mean(axis=0)

    # Build fast cKDTree on the FULL upper arch (voxel-downsampled).
    # Using the full surface (incl. lingual incisor faces) is critical for a correct
    # inside/outside sign in the overbite region; the occlusal-only subset gives false collisions.
    voxel = 0.35
    upper_sdf_pts, upper_sdf_nrm = _voxel_downsample(upper_pos, upper_nrm, voxel)
    while len(upper_sdf_pts) > 25000:
        voxel *= 1.25
        upper_sdf_pts, upper_sdf_nrm = _voxel_downsample(upper_pos, upper_nrm, voxel)
    upper_sdf_nrm = _normalize(upper_sdf_nrm)
    upper_tree = cKDTree(upper_sdf_pts)
    upper_occ_pts, upper_occ_nrm = upper_sdf_pts, upper_sdf_nrm

    # Downsample lower occlusal points for coarse & fine optimization
    coarse_pts, coarse_nrm = _sample_uniform(
        lower_occ_pts, lower_occ_nrm, cfg.coarse_samples, seed=42
    )
    fine_pts, fine_nrm = _sample_uniform(
        lower_occ_pts, lower_occ_nrm, cfg.fine_samples, seed=7
    )

    c_ant, c_pl, c_pr = _classify_zone_masks(coarse_pts, lower_pivot, right_axis, ap_axis)
    f_ant, f_pl, f_pr = _classify_zone_masks(fine_pts, lower_pivot, right_axis, ap_axis)

    # 4. Stage 1 — Initial vertical & gentle lateral gap closing
    # Project centroid difference into anatomical frame
    delta_c = upper_occ_centroid - lower_pivot
    init_t_right = float(np.clip(np.dot(delta_c, right_axis), -cfg.max_lateral_shift_mm, cfg.max_lateral_shift_mm))
    init_t_ap = float(np.clip(np.dot(delta_c, ap_axis), -cfg.max_lateral_shift_mm, cfg.max_lateral_shift_mm))
    init_t_up_est = float(np.dot(delta_c, up_axis))

    # 1D scan along closing axis (up_axis) to find exact first-contact height
    seat_pts = coarse_pts[:350]
    seat_nrm = coarse_nrm[:350]

    def _seat_score(t_r: float, t_a: float, u: float) -> float:
        R, t = _build_transform(
            np.array([t_r, t_a, u, 0.0, 0.0, 0.0]),
            lower_pivot, right_axis, ap_axis, up_axis,
        )
        pts_t = seat_pts @ R.T + t
        signed, _, _ = _evaluate_signed_distances(
            pts_t, seat_nrm, upper_tree, upper_occ_pts, upper_occ_nrm, max_query_dist=25.0
        )
        pen_excess = np.maximum(0.0, -signed - 0.25)
        pos = np.clip(signed, 0.0, 15.0)
        # Close the gap until the calibrated collision barrier stops the jaw
        return float(np.mean(pos) + 250.0 * np.mean(pen_excess ** 2) + 20.0 * np.mean(pen_excess))

    def _scan_vertical(t_r: float, t_a: float, center_up: float, half_range: float = 18.0) -> float:
        # Two-stage search: 3 mm grid, then 0.6 mm refinement around the best height
        grid = np.arange(center_up - half_range, center_up + half_range + 1e-6, 3.0)
        scores = [_seat_score(t_r, t_a, u) for u in grid]
        u0 = float(grid[int(np.argmin(scores))])
        fine = np.arange(u0 - 1.8, u0 + 1.8 + 1e-6, 0.6)
        scores_f = [_seat_score(t_r, t_a, u) for u in fine]
        return float(fine[int(np.argmin(scores_f))])

    # Compare starting from current lateral position vs centroid-aligned lateral position
    u_zero = _scan_vertical(0.0, 0.0, init_t_up_est)
    u_aligned = _scan_vertical(init_t_right, init_t_ap, init_t_up_est)

    # 5. Clinical 6-DoF Objective Function
    max_rot_rad = np.deg2rad(cfg.max_rotation_deg)
    eval_counter = [0]

    def make_objective(
        pts: np.ndarray,
        nrm: np.ndarray,
        m_ant: np.ndarray,
        m_pl: np.ndarray,
        m_pr: np.ndarray,
        query_dist: float,
    ):
        def objective(params: np.ndarray) -> float:
            eval_counter[0] += 1

            # Soft bounds penalty to keep search physically plausible
            bound_pen = 0.0
            for idx_t in (0, 1):
                excess = abs(params[idx_t]) - cfg.max_lateral_shift_mm
                if excess > 0:
                    bound_pen += 50.0 * excess * excess
            for idx_r in (3, 4, 5):
                excess = abs(params[idx_r]) - max_rot_rad
                if excess > 0:
                    bound_pen += 500.0 * excess * excess

            R, t = _build_transform(params, lower_pivot, right_axis, ap_axis, up_axis)
            pts_t = pts @ R.T + t
            nrm_t = nrm @ R.T

            signed, _, n_align = _evaluate_signed_distances(
                pts_t, nrm_t, upper_tree, upper_occ_pts, upper_occ_nrm, max_query_dist=query_dist
            )

            # (A) Near-hard interpenetration barrier, calibrated on real ground-truth scans:
            # in correct bites the deepest overlap is <= ~0.45 mm and only ~1% of points exceed 0.2 mm.
            pen_excess = np.maximum(0.0, -signed - 0.25)
            k_deep = max(5, int(0.01 * len(pen_excess)))
            deep = np.partition(pen_excess, len(pen_excess) - k_deep)[-k_deep:]
            pen_cost = float(
                90.0 * np.mean(deep ** 2) + 12.0 * np.mean(deep) + 250.0 * np.mean(pen_excess ** 2)
            )
            # Soft cap on the fraction of moderately penetrating points (GT ~0.4-1.0% below -0.2mm)
            frac_pen = float(np.mean(signed < -0.2))
            if frac_pen > 0.009:
                pen_cost += 120.0 * (frac_pen - 0.009)

            # (B) Maximal Intercuspation: pull the closest 15% of occlusal points into contact
            pos = np.clip(signed, 0.0, 5.0)
            k_close = max(40, int(0.15 * len(pos)))
            closest_pos = np.partition(pos, k_close)[:k_close]
            mip_cost = float(1.5 * np.mean(closest_pos))

            # (C) Contact Area + Cusp-Fossa Facet Engagement Reward (non-penetrating contacts only)
            in_contact = (signed >= -0.25) & (signed <= cfg.contact_threshold_mm)
            near_contact = (signed > cfg.contact_threshold_mm) & (signed <= 0.6)
            contact_reward = float(
                1.6 * np.mean(in_contact * (0.5 + 0.5 * n_align))
                + 0.5 * np.mean(near_contact * (0.5 + 0.5 * n_align))
            )

            # (D) Bilateral Tripod Stability (Posterior Left + Posterior Right + Anterior)
            tripod_cost = 0.0
            zone_medians = []
            for zmask in (m_pl, m_pr, m_ant):
                if np.count_nonzero(zmask) >= 15:
                    z_pos = pos[zmask]
                    kz = max(5, int(0.12 * len(z_pos)))
                    z_med = float(np.mean(np.partition(z_pos, kz)[:kz]))
                    zone_medians.append(z_med)
                    tripod_cost += 0.45 * z_med
            if len(zone_medians) >= 2:
                tripod_cost += 0.55 * float(np.std(zone_medians))

            return bound_pen + pen_cost + mip_cost + tripod_cost - contact_reward

        return objective

    # 6. Multi-Start Coarse Optimization over a wide lateral/AP grid.
    # Each grid seed is first re-seated vertically (closed until the collision barrier stops it),
    # then scored. This avoids getting trapped in a neighbouring cusp basin.
    coarse_obj = make_objective(coarse_pts, coarse_nrm, c_ant, c_pl, c_pr, query_dist=12.0)

    candidates = []
    for dr in (-3.0, 0.0, 3.0):
        for da in (-4.0, 0.0, 4.0):
            u_seat = _scan_vertical(dr, da, u_zero, half_range=8.0)
            candidates.append(np.array([dr, da, u_seat, 0.0, 0.0, 0.0]))
    for tilt in (np.deg2rad(3.0), -np.deg2rad(3.0)):
        candidates.append(np.array([0.0, 0.0, u_zero, tilt, 0.0, 0.0]))
        candidates.append(np.array([0.0, 0.0, u_zero, 0.0, tilt, 0.0]))

    scored_seeds = sorted(
        [(coarse_obj(c), c) for c in candidates], key=lambda x: x[0]
    )

    best_coarse_val = 1e18
    best_coarse_x = scored_seeds[0][1]

    # Fast coarse polish of the 2 best seated seeds
    for _, seed_x in scored_seeds[:2]:
        res_c = minimize(
            coarse_obj,
            seed_x,
            method="Powell",
            options={"maxiter": 25, "xtol": 2e-2, "ftol": 2e-3},
        )
        if res_c.fun < best_coarse_val:
            best_coarse_val = float(res_c.fun)
            best_coarse_x = res_c.x.copy()

    # 7. Fine Sub-Millimeter Refinement (Nelder-Mead on denser occlusal cloud)
    fine_obj = make_objective(fine_pts, fine_nrm, f_ant, f_pl, f_pr, query_dist=6.0)
    # Build well-scaled initial simplex (0.4 mm translation, 0.8 deg rotation)
    simplex = np.tile(best_coarse_x, (7, 1))
    step_scales = np.array([0.4, 0.4, 0.3, np.deg2rad(0.8), np.deg2rad(0.8), np.deg2rad(0.8)])
    for j in range(6):
        simplex[j + 1, j] += step_scales[j]

    res_f = minimize(
        fine_obj,
        best_coarse_x,
        method="Nelder-Mead",
        options={
            "initial_simplex": simplex,
            "maxiter": 130,
            "xatol": 2e-3,
            "fatol": 5e-4,
        },
    )

    best_x = res_f.x if res_f.fun <= fine_obj(best_coarse_x) else best_coarse_x
    R_final, t_final = _build_transform(
        best_x, lower_pivot, right_axis, ap_axis, up_axis
    )

    diagnostic = None
    if diagnostic_matrix is not None:
        M_gt = np.asarray(diagnostic_matrix, dtype=np.float64)
        R_gt, t_gt = M_gt[:3, :3], M_gt[:3, 3]
        B = np.column_stack([right_axis, ap_axis, up_axis])
        r_local = B.T @ Rotation.from_matrix(R_gt).as_rotvec()
        t_local = B.T @ (t_gt - lower_pivot + R_gt @ lower_pivot)
        gt_params = np.concatenate([t_local, r_local])
        diagnostic = {
            "gt_params": gt_params.tolist(),
            "found_params": np.asarray(best_x).tolist(),
            "gt_cost": float(fine_obj(gt_params)),
            "found_cost": float(fine_obj(best_x)),
            "gt_coarse_cost": float(coarse_obj(gt_params)),
            "found_coarse_cost": float(coarse_obj(best_x)),
        }

    # 8. Compute final clinical metrics on fine occlusal cloud
    final_pts = fine_pts @ R_final.T + t_final
    final_nrm = fine_nrm @ R_final.T
    final_signed, final_euc, _ = _evaluate_signed_distances(
        final_pts, final_nrm, upper_tree, upper_occ_pts, upper_occ_nrm, max_query_dist=5.0
    )

    contact_mask = final_signed <= cfg.contact_threshold_mm
    c_ant_count = int(np.count_nonzero(contact_mask & f_ant))
    c_pl_count = int(np.count_nonzero(contact_mask & f_pl))
    c_pr_count = int(np.count_nonzero(contact_mask & f_pr))
    total_contacts = c_ant_count + c_pl_count + c_pr_count

    max_post = max(c_pl_count, c_pr_count)
    min_post = min(c_pl_count, c_pr_count)
    balance_score = round((min_post / max_post) * 100.0) if max_post > 0 else 0

    min_dist = float(np.min(np.maximum(0.0, final_euc))) if len(final_euc) else 0.0
    max_pen = float(np.max(np.maximum(0.0, -final_signed))) if len(final_signed) else 0.0

    # Assemble 4x4 row-major matrix and Three.js column-major 16-element array
    M = np.eye(4, dtype=np.float64)
    M[:3, :3] = R_final
    M[:3, 3] = t_final
    transform_matrix_col_major = M.T.reshape(-1).tolist()

    euler_xyz = Rotation.from_matrix(R_final).as_euler("xyz", degrees=False)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0

    return {
        "transformMatrix": transform_matrix_col_major,
        "matrixRowMajor": M.tolist(),
        "occlusionOffset": {"x": float(t_final[0]), "y": float(t_final[1]), "z": float(t_final[2])},
        "occlusionRotation": {
            "x": float(euler_xyz[0]),
            "y": float(euler_xyz[1]),
            "z": float(euler_xyz[2]),
            "order": "XYZ",
        },
        "minimumDistance": round(min_dist, 4),
        "maxPenetrationMm": round(max_pen, 4),
        "totalContacts": total_contacts,
        "contactsAnterior": c_ant_count,
        "contactsPostLeft": c_pl_count,
        "contactsPostRight": c_pr_count,
        "balanceScore": int(balance_score),
        "solveTimeMs": round(elapsed_ms, 1),
        "iterations": int(eval_counter[0]),
        "engine": "python-scipy-6dof-v1",
        "diagnostic": diagnostic,
    }
