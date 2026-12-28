"""
Paso 3 — Dual-Arch 3D PointNet 6-DoF Pose Predictor (PyTorch)

Predicts the initial 6-DoF rigid occlusion correction (translation + axis-angle rotation)
directly from upper and lower dental occlusal point clouds + surface normals.
Designed to warm-start `backend/solver.py` so the physical optimizer locks onto exact
sub-millimeter MIP in < 2 seconds without local minima.
"""

from __future__ import annotations

import torch
import torch.nn as nn


class SharedPointEncoder(nn.Module):
    """Per-point MLP + symmetric max/avg global pooling over (B, N, 6) point clouds."""

    def __init__(self, in_dim: int = 6, feat_dim: int = 256):
        super().__init__()
        self.mlp = nn.Sequential(
            nn.Conv1d(in_dim, 64, 1),
            nn.BatchNorm1d(64),
            nn.ReLU(inplace=True),
            nn.Conv1d(64, 128, 1),
            nn.BatchNorm1d(128),
            nn.ReLU(inplace=True),
            nn.Conv1d(128, feat_dim, 1),
            nn.BatchNorm1d(feat_dim),
            nn.ReLU(inplace=True),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # x: (B, N, 6) -> (B, 6, N)
        h = self.mlp(x.transpose(1, 2))
        max_pool = h.max(dim=-1).values
        avg_pool = h.mean(dim=-1)
        return torch.cat([max_pool, avg_pool], dim=-1)  # (B, 2 * feat_dim)


class BitePoseNet(nn.Module):
    """
    Siamese-style dual-arch 3D network predicting 6-DoF occlusion pose:
      output = [tx_norm, ty_norm, tz_norm, rx_rad, ry_rad, rz_rad]
    """

    def __init__(self, feat_dim: int = 256):
        super().__init__()
        self.encoder = SharedPointEncoder(in_dim=6, feat_dim=feat_dim)
        # Concatenate upper, lower, and their feature difference
        combined_dim = feat_dim * 2 * 3
        self.head = nn.Sequential(
            nn.Linear(combined_dim, 512),
            nn.BatchNorm1d(512),
            nn.ReLU(inplace=True),
            nn.Dropout(0.2),
            nn.Linear(512, 128),
            nn.ReLU(inplace=True),
            nn.Linear(128, 6),
        )

    def forward(self, upper_pc: torch.Tensor, lower_pc: torch.Tensor) -> torch.Tensor:
        fu = self.encoder(upper_pc)
        fl = self.encoder(lower_pc)
        fused = torch.cat([fu, fl, fu - fl], dim=-1)
        return self.head(fused)
