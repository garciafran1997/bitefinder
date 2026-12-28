"""
BiteFinder — FastAPI Scientific Occlusion Backend
Runs locally (uvicorn app:app --port 7860) or on Hugging Face Spaces (Docker, 16GB RAM free).
"""

from __future__ import annotations

import gc
import io
import numpy as np
import trimesh
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

from solver import solve_occlusion_arrays

app = FastAPI(
    title="BiteFinder Scientific 6-DoF Occlusion API",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health():
    return {"status": "ok", "engine": "python-scipy-6dof-v1"}


@app.post("/solve-arrays")
async def solve_arrays(
    upper_pos: UploadFile = File(...),
    upper_norm: UploadFile = File(...),
    lower_pos: UploadFile = File(...),
    lower_norm: UploadFile = File(...),
):
    """
    Fast binary endpoint called by BiteFinder frontend.
    Receives raw Float32Array buffers of vertex positions and normals.
    """
    try:
        u_pos = np.frombuffer(await upper_pos.read(), dtype=np.float32).reshape(-1, 3)
        u_nrm = np.frombuffer(await upper_norm.read(), dtype=np.float32).reshape(-1, 3)
        l_pos = np.frombuffer(await lower_pos.read(), dtype=np.float32).reshape(-1, 3)
        l_nrm = np.frombuffer(await lower_norm.read(), dtype=np.float32).reshape(-1, 3)

        if len(u_pos) < 50 or len(l_pos) < 50:
            raise HTTPException(status_code=400, detail="Meshes must have at least 50 vertices.")

        result = solve_occlusion_arrays(u_pos, u_nrm, l_pos, l_nrm)
        del u_pos, u_nrm, l_pos, l_nrm
        gc.collect()
        return result
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Solver error: {exc}") from exc


@app.post("/solve-stl")
async def solve_stl(
    upper_stl: UploadFile = File(...),
    lower_stl: UploadFile = File(...),
):
    """
    Direct STL file endpoint for testing or external CAD integrations.
    """
    try:
        u_bytes = await upper_stl.read()
        l_bytes = await lower_stl.read()

        upper_mesh = trimesh.load(io.BytesIO(u_bytes), file_type="stl", force="mesh")
        lower_mesh = trimesh.load(io.BytesIO(l_bytes), file_type="stl", force="mesh")

        result = solve_occlusion_arrays(
            np.asarray(upper_mesh.vertices, dtype=np.float32),
            np.asarray(upper_mesh.vertex_normals, dtype=np.float32),
            np.asarray(lower_mesh.vertices, dtype=np.float32),
            np.asarray(lower_mesh.vertex_normals, dtype=np.float32),
        )
        del upper_mesh, lower_mesh
        gc.collect()
        return result
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"STL solver error: {exc}") from exc


# Optional Gradio mount so Hugging Face Spaces runs this cleanly on FREE Gradio SDK
if __name__ == "__main__":
    import os
    import uvicorn

    try:
        import gradio as gr

        with gr.Blocks(title="BiteFinder 6-DoF Occlusion Engine") as demo:
            gr.Markdown(
                "# 🦷 BiteFinder Scientific 6-DoF Occlusion Engine\n"
                "API activa y lista para recibir peticiones desde **BiteFinder**.\n\n"
                "- `GET /health`\n"
                "- `POST /solve-arrays`\n"
                "- `POST /solve-stl`"
            )

        app = gr.mount_gradio_app(app, demo, path="/")
    except ImportError:
        pass

    port = int(os.environ.get("PORT", "7860"))
    uvicorn.run(app, host="0.0.0.0", port=port)
