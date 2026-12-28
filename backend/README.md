---
title: BiteFinder 6-DoF Occlusion Engine
emoji: 🦷
colorFrom: pink
colorTo: blue
sdk: gradio
app_file: app.py
pinned: false
---

# BiteFinder Scientific 6-DoF Occlusion Backend

FastAPI + SciPy/Trimesh backend for automatic dental Maximum Intercuspation Position (MIP) solving.

## Endpoints
- `GET /health` — Health check
- `POST /solve-arrays` — Binary `Float32Array` positions & normals endpoint used by the BiteFinder web app
- `POST /solve-stl` — Direct `.stl` upload endpoint for testing / external CAD tools
