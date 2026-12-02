"""Export a student checkpoint as a drop-in for extension/model/spleeter-2stems.onnx.

Same contract as tools/build_model.py: input "x" float32 [2, num_splits, 512,
1024] (stereo first, the magnitudes at the model's input level), output "mask"
of the same shape, opset 13, IR version 8, every weight tensor stored as fp16
with a Cast back to fp32 when the session loads, so model.js and
tests/reference.py load it unchanged.

  python export.py CHECKPOINT OUT.onnx
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

import numpy as np
import onnx
import torch
from onnx import helper, numpy_helper

from spleeter import UNet


class Contract(torch.nn.Module):
    def __init__(self, net):
        super().__init__()
        self.net = net

    def forward(self, x):
        return self.net(x.permute(1, 0, 2, 3)).permute(1, 0, 2, 3)


def load(checkpoint: Path) -> UNet:
    state = torch.load(checkpoint, map_location="cpu")
    net = UNet(state.get("width", 1.0))
    net.load_state_dict(state["net"])
    return net.eval()


def export(net: UNet, out: Path) -> None:
    with tempfile.TemporaryDirectory() as work:
        raw = Path(work) / "raw.onnx"
        torch.onnx.export(Contract(net).eval(), (torch.zeros(2, 1, 512, 1024),), str(raw), dynamo=False,
                          opset_version=13, input_names=["x"], output_names=["mask"],
                          dynamic_axes={"x": {1: "num_splits"}, "mask": {1: "num_splits"}}, do_constant_folding=True)
        model = onnx.load(raw)
    graph = model.graph
    casts = []
    for init in graph.initializer:
        if init.data_type == onnx.TensorProto.FLOAT and len(init.dims) > 1:
            name = init.name
            init.CopyFrom(numpy_helper.from_array(numpy_helper.to_array(init).astype(np.float16), f"{name}_fp16"))
            casts.append(helper.make_node("Cast", [f"{name}_fp16"], [name], to=onnx.TensorProto.FLOAT))
    nodes = casts + list(graph.node)
    del graph.node[:]
    graph.node.extend(nodes)
    graph.name = "spleeter_student_mask"
    for value in (graph.input[0], graph.output[0]):
        dims = value.type.tensor_type.shape.dim
        for d, size in zip(dims, [2, "num_splits", 512, 1024]):
            if isinstance(size, str):
                d.dim_param = size
            else:
                d.dim_value = size
    model.ir_version = 8
    del model.metadata_props[:]
    model.producer_name = "musicless tools/student/export.py"
    onnx.checker.check_model(model)
    out.parent.mkdir(parents=True, exist_ok=True)
    onnx.save(model, out)
    print(f"wrote {out} ({out.stat().st_size / 2**20:.1f} MiB)")


if __name__ == "__main__":
    export(load(Path(sys.argv[1])), Path(sys.argv[2]))
