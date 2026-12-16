#!/usr/bin/env bash
# Research only. Review web/public/depthpro2-license.txt before running.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
revision=aa389cbb0b74341664ed663a0966c859905cd6c0

git init -q "$work/source"
git -C "$work/source" fetch --depth=1 https://github.com/apple-aiml-research/ml-depth-pro-2.git "$revision"
git -C "$work/source" checkout -q --detach FETCH_HEAD
cmp "$work/source/LICENSE_MODEL" web/public/depthpro2-license.txt
curl -fLSs --retry 3 https://ml-site.cdn-apple.com/models/depth-pro-2/depthpro2-s-bgcc6f8bg3.pt -o "$work/s.pt"

uv venv --python 3.12 "$work/env"
python="$work/env/bin/python"
uv pip install --python "$python" --torch-backend cpu torch==2.9.1 torchvision==0.24.1 \
  timm==1.0.32 onnx==1.23.2 onnxruntime==1.32.0 av==19.1.0 pillow-heif==1.9.0
PYTHONPATH="$work/source/src" OMP_NUM_THREADS=2 "$python" scripts/export-depth.py \
  "$work/s.pt" "$work/s.onnx" "$work/source/assets/example.jpg"
SNELL_DEPTH_ONNX="$work/s.onnx" node scripts/prepare-assets.mjs
