"""Spleeter's 2-stem U-Net in PyTorch, loaded from the extension's model file.

The teacher is the shipped model exactly: both U-Nets with the fp16-rounded
weights `tools/build_model.py` stores, in fp32 arithmetic, combined into the
mask (v + eps/2) / (v + 2a + eps). The student is one U-Net whose sigmoid is
the mask itself; `width` scales every layer's channels (1 is Spleeter's own).
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import onnx
import torch
import torch.nn.functional as F
from onnx import numpy_helper
from torch import nn

EPS = 1e-10
MUSIC_WEIGHT = 2.0
CHANNELS = (16, 32, 64, 128, 256, 512)
BN_EPS = 1e-3


class UNet(nn.Module):
    """Spleeter's U-Net: (n, 2, 512, 1024) magnitudes -> (n, 2, 512, 1024) sigmoid.

    Encoder: 5x5 stride-2 convs with TensorFlow "same" padding (1 before, 2
    after), BatchNorm and LeakyReLU 0.2; the sixth conv feeds the decoder raw.
    Decoder: 5x5 stride-2 transposed convs cropped [1:-2], ReLU, BatchNorm, and
    a skip from the matching encoder conv (before its BatchNorm); a final
    dilated 4x4 conv gives one output per stereo channel."""

    def __init__(self, width: float = 1.0):
        super().__init__()
        ch = [max(1, round(c * width)) for c in CHANNELS]
        self.down = nn.ModuleList()
        self.down_bn = nn.ModuleList()
        prev = 2
        for i, c in enumerate(ch):
            self.down.append(nn.Conv2d(prev, c, 5, stride=2))
            if i < 5:
                self.down_bn.append(nn.BatchNorm2d(c, eps=BN_EPS))
            prev = c
        self.up = nn.ModuleList()
        self.up_bn = nn.ModuleList()
        outs = ch[4::-1] + [1]  # 256, 128, 64, 32, 16, 1
        for i, c in enumerate(outs):
            self.up.append(nn.ConvTranspose2d(prev, c, 5, stride=2))
            self.up_bn.append(nn.BatchNorm2d(c, eps=BN_EPS))
            prev = c * 2 if i < 5 else c
        self.last = nn.Conv2d(1, 2, 4, dilation=2, padding=3)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        skips = []
        h = x
        for i, conv in enumerate(self.down):
            h = conv(F.pad(h, (1, 2, 1, 2)))
            if i < 5:
                skips.append(h)
                h = F.leaky_relu(self.down_bn[i](h), 0.2)
        for i, up in enumerate(self.up):
            h = self.up_bn[i](F.relu(up(h)[..., 1:-2, 1:-2]))
            if i < 5:
                h = torch.cat([skips[4 - i], h], 1)
        return torch.sigmoid(self.last(h))

    def freeze_batchnorm(self) -> None:
        """Keep the BatchNorm statistics (training a warm start with them live
        wrecked it in the #70 spike), but still learn their scale and shift."""
        for bn in [*self.down_bn, *self.up_bn]:
            bn.eval()


def _tensors(path: Path) -> dict[str, np.ndarray]:
    model = onnx.load(path)
    t = {}
    for init in model.graph.initializer:
        name = init.name[: -len("_fp16")] if init.name.endswith("_fp16") else init.name
        t[name] = numpy_helper.to_array(init).astype(np.float32)
    for node in model.graph.node:  # the exporter shares identical BatchNorm statistics
        if node.op_type == "Identity" and node.input[0] in t:
            t[node.output[0]] = t[node.input[0]]
    return t


def load_unet(path: Path, prefix: str) -> UNet:
    """One of the shipped model's U-Nets: prefix "v_" (vocals) or "a_" (accompaniment)."""
    t = _tensors(path)
    net = UNet()
    names = ["conv", "conv1", "conv2", "conv3", "conv4", "conv5"]
    state = {}
    for i, name in enumerate(names):
        state[f"down.{i}.weight"] = t[f"{prefix}{name}.weight"]
        state[f"down.{i}.bias"] = t[f"{prefix}{name}.bias"]
    for i in range(5):
        bn = "bn" if i == 0 else f"bn{i}"
        for k in ("weight", "bias", "running_mean", "running_var"):
            state[f"down_bn.{i}.{k}"] = t[f"{prefix}{bn}.{k}"]
    for i in range(6):
        state[f"up.{i}.weight"] = t[f"{prefix}up{i + 1}.weight"]
        state[f"up.{i}.bias"] = t[f"{prefix}up{i + 1}.bias"]
        for k in ("weight", "bias", "running_mean", "running_var"):
            state[f"up_bn.{i}.{k}"] = t[f"{prefix}bn{i + 5}.{k}"]
    state["last.weight"] = t[f"{prefix}up7.weight"]
    state["last.bias"] = t[f"{prefix}up7.bias"]
    full = net.state_dict()
    for k, v in state.items():
        full[k] = torch.from_numpy(v)
    net.load_state_dict(full)
    return net.eval()


class Teacher(nn.Module):
    """The shipped model: (n, 2, 512, 1024) magnitudes -> its vocal mask."""

    def __init__(self, path: Path):
        super().__init__()
        self.vocals = load_unet(path, "v_")
        self.accomp = load_unet(path, "a_")
        for p in self.parameters():
            p.requires_grad_(False)
        self.eval()

    @torch.no_grad()
    def forward(self, x: torch.Tensor) -> torch.Tensor:
        v = self.vocals(x) * x
        a = self.accomp(x) * x
        return (v + EPS / 2) / (v + MUSIC_WEIGHT * a + EPS)
