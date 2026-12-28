"""
Paso 3 — Training Script for BitePoseNet (3D 6-DoF Occlusion AI)

Usage (once PyTorch is installed and you have 50-200+ real STL cases in Supabase):
  pip install -r backend/ai/requirements-ai.txt
  python backend/ai/train.py --epochs 40 --batch-size 16
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
from torch.utils.data import DataLoader

from dataset import DentalOcclusionDataset
from model import BitePoseNet

WEIGHTS_PATH = Path(__file__).parent / "weights" / "bite_pose_net.pt"


def train(epochs: int = 40, batch_size: int = 16, lr: float = 1e-3):
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"Entrenando BitePoseNet en: {device}")

    full_ds = DentalOcclusionDataset(samples_per_case=1)
    n_cases = len(full_ds.meshes)
    if n_cases < 2:
        print("Se necesitan al menos 2 casos con STL en Supabase para entrenar/validar.")
        return

    val_count = max(1, int(0.2 * n_cases))
    train_idx = list(range(0, n_cases - val_count))
    val_idx = list(range(n_cases - val_count, n_cases))
    print(f"Casos totales: {n_cases} | Train: {len(train_idx)} | Val: {len(val_idx)}")

    train_ds = DentalOcclusionDataset(samples_per_case=200, case_indices=train_idx)
    val_ds = DentalOcclusionDataset(samples_per_case=40, case_indices=val_idx)

    train_loader = DataLoader(train_ds, batch_size=batch_size, shuffle=True, drop_last=True)
    val_loader = DataLoader(val_ds, batch_size=batch_size, shuffle=False)

    model = BitePoseNet().to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=epochs)
    criterion = nn.SmoothL1Loss()

    best_val_mm = float("inf")
    WEIGHTS_PATH.parent.mkdir(parents=True, exist_ok=True)

    for epoch in range(1, epochs + 1):
        model.train()
        train_loss = 0.0
        for u_pc, l_pc, target in train_loader:
            u_pc, l_pc, target = u_pc.to(device), l_pc.to(device), target.to(device)
            optimizer.zero_grad()
            pred = model(u_pc, l_pc)
            # Weight rotation slightly higher because radians are smaller than normalized mm
            loss = criterion(pred[:, :3], target[:, :3]) + 2.0 * criterion(pred[:, 3:], target[:, 3:])
            loss.backward()
            optimizer.step()
            train_loss += float(loss.item())
        scheduler.step()

        # Validation in physical units (mm & degrees)
        model.eval()
        trans_errs, rot_errs = [], []
        with torch.no_grad():
            for u_pc, l_pc, target in val_loader:
                u_pc, l_pc, target = u_pc.to(device), l_pc.to(device), target.to(device)
                pred = model(u_pc, l_pc)
                t_err = torch.norm((pred[:, :3] - target[:, :3]) * train_ds.scale_mm, dim=-1)
                r_err = torch.rad2deg(torch.norm(pred[:, 3:] - target[:, 3:], dim=-1))
                trans_errs.extend(t_err.cpu().numpy().tolist())
                rot_errs.extend(r_err.cpu().numpy().tolist())

        mean_mm = float(np.mean(trans_errs))
        mean_deg = float(np.mean(rot_errs))
        print(
            f"Epoch {epoch:03d}/{epochs} | loss={train_loss/max(len(train_loader),1):.4f} "
            f"| val_trans={mean_mm:.2f} mm | val_rot={mean_deg:.2f}°"
        )

        if mean_mm < best_val_mm:
            best_val_mm = mean_mm
            torch.save(
                {
                    "model_state": model.state_dict(),
                    "scale_mm": train_ds.scale_mm,
                    "val_trans_mm": mean_mm,
                    "val_rot_deg": mean_deg,
                },
                WEIGHTS_PATH,
            )

    print(f"✅ Mejor modelo guardado en {WEIGHTS_PATH} (val_trans={best_val_mm:.2f} mm)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--epochs", type=int, default=40)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--lr", type=float, default=1e-3)
    args = parser.parse_args()
    train(args.epochs, args.batch_size, args.lr)
