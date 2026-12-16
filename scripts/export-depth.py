"""Export a single-image Depth Pro 2 S research derivative for ONNX Runtime Web."""
import hashlib
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
from PIL import Image
from depth_pro_2.model import PRESETS, create_model_and_transforms
from onnx import helper, numpy_helper

checkpoint, output = map(Path, sys.argv[1:3])
expected = '23ce46c7b39678e2e9d6983fbcfa2366e0f691ffedc300f6cb3efa082f2fc590'
if hashlib.sha256(checkpoint.read_bytes()).hexdigest() != expected:
    raise ValueError('Unexpected Depth Pro 2 S checkpoint')

config = replace(PRESETS['depthpro2-s'], checkpoint_uri=str(checkpoint), fov_checkpoint_uri=None)
model, transform = create_model_and_transforms(config, device='cpu')
image = Image.open(sys.argv[3]).convert('RGB').resize((384, 384))
x = transform(np.asarray(image).copy()).unsqueeze(0)
fp32 = output.with_suffix('.fp32.onnx')
with torch.no_grad():
    reference = model(x).numpy()
    torch.onnx.export(model, x, str(fp32), dynamo=False, opset_version=18,
                      input_names=['image'], output_names=['inverse_depth'])

# Keep activations in float32: dynamic activation quantization distorts inverse depth.
def compress_weights(graph):
    weights = {node.input[1] for node in graph.node if node.op_type == 'MatMul'}
    for tensor in list(graph.initializer):
        if tensor.name not in weights:
            continue
        name = tensor.name
        value = numpy_helper.to_array(tensor)
        scale = np.maximum(np.abs(value).max(axis=0) / 127, 1e-10)
        quantized = np.rint(value / scale).astype(np.int8)
        graph.initializer.remove(tensor)
        graph.initializer.extend([numpy_helper.from_array(quantized, name + '_q'),
                                  numpy_helper.from_array(scale, name + '_scale')])
        graph.node.insert(0, helper.make_node('DequantizeLinear',
                          [name + '_q', name + '_scale'], [name], axis=1))


export = onnx.load(fp32)
compress_weights(export.graph)
onnx.checker.check_model(export)
onnx.save(export, output)
session = ort.InferenceSession(str(output), providers=['CPUExecutionProvider'])
result = session.run(None, {'image': x.numpy()})[0]
correlation = np.corrcoef(reference.ravel(), result.ravel())[0, 1]
print('Inverse depth correlation with PyTorch:', correlation)
if result.shape != (1, 1, 384, 384) or not correlation > 0.95:
    raise ValueError('Depth export failed validation')
