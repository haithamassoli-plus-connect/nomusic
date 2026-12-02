"""Distil the shipped two-network mask into one U-Net.

The student starts from the shipped model's vocals U-Net, its sigmoid taken as
the mask itself, with its BatchNorm statistics frozen (their scale and shift
still train). Each step draws fresh windows (data.py), computes the extension's
input (dsp.js: centred Hann STFT, 512 frames by 1024 bins, the window scaled to
-24 dBFS RMS) and the teacher's mask on the fly, and fits the student with L1
on the mask, plus L1 weighted by the mix's magnitude, plus L1 weighted by the
known music's magnitude (normalised per window, so quiet music under speech
counts as much as loud music).

  python train.py RUN --steps 6000 --lr 3e-5 --ema 0.999 --p-podcast 0.35

Writes WORK/runs/RUN/{args.json,log.jsonl,last.pt,step-*.pt}; resumes from
last.pt.
"""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import numpy as np
import torch

import data
from spleeter import Teacher, UNet, load_unet

HERE = Path(__file__).resolve().parent
MODEL = HERE.parents[1] / "extension/model/spleeter-2stems.onnx"
N_FFT, HOP, BINS, FRAMES = 4096, 1024, 1024, 512
INPUT_RMS = 10 ** (-24 / 20)
MAX_INPUT_GAIN = 10 ** (30 / 20)


def device():
    return torch.device("mps" if torch.backends.mps.is_available() else "cpu")


class Frontend:
    """tests/reference.py's analysis on the GPU: (n, 2, samples) -> spectra (n, 2, 512, 1024)."""

    def __init__(self, dev):
        self.window = torch.hann_window(N_FFT, periodic=True, device=dev)

    def spec(self, x):
        n = x.shape[0]
        s = torch.stft(x.reshape(-1, x.shape[-1]), N_FFT, HOP, window=self.window, center=True,
                       pad_mode="reflect", return_complex=True)
        return s[:, :BINS, :FRAMES].transpose(1, 2).reshape(n, 2, FRAMES, BINS)

    def __call__(self, mix, *parts):
        gain = (INPUT_RMS / (mix.square().mean((1, 2)).sqrt() + 1e-9)).clamp(1 / MAX_INPUT_GAIN, MAX_INPUT_GAIN)
        g = gain[:, None, None, None]
        return [self.spec(y).abs() * g for y in (mix, *parts)]


def losses(student, target, mix_mag, music_mag):
    diff = (student - target).abs()
    mask_l1 = diff.mean((1, 2, 3))
    weighted = (diff * mix_mag).sum((1, 2, 3)) / (mix_mag.sum((1, 2, 3)) + 1e-9)
    music_energy = music_mag.sum((1, 2, 3))
    has_music = (music_energy > 1e-6 * mix_mag.sum((1, 2, 3))).float()
    music = (diff * music_mag).sum((1, 2, 3)) / (music_energy + 1e-9) * has_music
    return mask_l1, weighted, music, has_music


def agreement(student, target, mix_mag):
    """dB: the teacher's masked magnitudes over the difference from the student's."""
    t = target * mix_mag
    return 10 * torch.log10(t.square().sum((1, 2, 3)) / ((student - target) * mix_mag).square().sum((1, 2, 3)).clamp_min(1e-20))


@torch.no_grad()
def validate(net, teacher, front, val, dev, batch=4):
    training_modes = [(layer, layer.training) for layer in net.modules()]
    net.eval()
    out = {"loss": [], "agreement_db": [], "music_kept_delta_db": []}
    mixes, musics = val
    for i in range(0, len(mixes), batch):
        mix = torch.from_numpy(mixes[i : i + batch]).to(dev)
        music = torch.from_numpy(musics[i : i + batch]).to(dev)
        mix_mag, music_mag = front(mix, music)
        t, s = teacher(mix_mag), net(mix_mag)
        a, b, c, has = losses(s, t, mix_mag, music_mag)
        out["loss"] += (a + b + c).tolist()
        out["agreement_db"] += agreement(s, t, mix_mag).tolist()
        kept = lambda m: 10 * torch.log10((m * music_mag).square().sum((1, 2, 3)).clamp_min(1e-30))
        delta = (kept(s) - kept(t))[has > 0]
        out["music_kept_delta_db"] += delta.tolist()
    for layer, was_training in training_modes:
        layer.training = was_training
    return {"val_loss": float(np.mean(out["loss"])), "val_agreement_db": float(np.median(out["agreement_db"])),
            "val_music_kept_delta_db": float(np.median(out["music_kept_delta_db"]))}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("run")
    parser.add_argument("--steps", type=int, default=12000)
    parser.add_argument("--batch", type=int, default=4)
    parser.add_argument("--lr", type=float, default=1e-4)
    parser.add_argument("--warmup", type=int, default=200)
    parser.add_argument("--mask-weight", type=float, default=1.0, help="unweighted mask L1")
    parser.add_argument("--music-weight", type=float, default=1.0)
    parser.add_argument("--p-podcast", type=float, default=0.0, help="fraction from the optional local podcast cache")
    parser.add_argument("--width", type=float, default=1.0, help="1 starts from the vocals U-Net; else from scratch")
    parser.add_argument("--workers", type=int, default=5)
    parser.add_argument("--ema", type=float, default=0.0, help="decay of an exponential moving average of the weights, saved as ema (0: off)")
    parser.add_argument("--init", help="start from this checkpoint's weights (a fine-tune), not the vocals U-Net")
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--val-windows", type=int, default=64)
    parser.add_argument("--val-every", type=int, default=1000)
    parser.add_argument("--save-every", type=int, default=2000)
    args = parser.parse_args()
    if not 0 <= args.p_podcast <= 1 or args.workers < 0:
        parser.error("--p-podcast must be between 0 and 1 and --workers must be nonnegative")

    out = data.WORK / "runs" / args.run
    out.mkdir(parents=True, exist_ok=True)
    (out / "args.json").write_text(json.dumps(vars(args), indent=2))
    torch.manual_seed(args.seed)
    dev = device()
    teacher = Teacher(MODEL).to(dev)
    net = (load_unet(MODEL, "v_") if args.width == 1 else UNet(args.width)).to(dev)
    if args.init:
        net.load_state_dict(torch.load(args.init, map_location=dev)["net"])
    net.train()
    if args.width == 1:
        net.freeze_batchnorm()
    ema = None
    if args.ema:
        ema = torch.optim.swa_utils.AveragedModel(net, multi_avg_fn=torch.optim.swa_utils.get_ema_multi_avg_fn(args.ema))
    opt = torch.optim.AdamW(net.parameters(), lr=args.lr, weight_decay=0.0)
    schedule = lambda step: min(1, (step + 1) / args.warmup) * 0.5 * (1 + math.cos(math.pi * min(step, args.steps) / args.steps))
    sched = torch.optim.lr_scheduler.LambdaLR(opt, schedule)
    step, elapsed = 0, 0.0
    if (out / "last.pt").exists():
        state = torch.load(out / "last.pt", map_location=dev)
        net.load_state_dict(state["net"])
        if ema is not None and "ema" in state:
            ema.load_state_dict(state["ema"])
        opt.load_state_dict(state["opt"])
        sched.load_state_dict(state["sched"])
        step, elapsed = state["step"], state["elapsed"]
        print(f"resumed at step {step}", flush=True)

    front = Frontend(dev)
    val = data.fixed("val", args.val_windows, seed=1234, p_podcast=args.p_podcast)
    worker_options = {"persistent_workers": True, "prefetch_factor": 4} if args.workers else {}
    loader = torch.utils.data.DataLoader(data.Windows("train", args.seed * 1000 + step, args.p_podcast),
                                         batch_size=args.batch, num_workers=args.workers, **worker_options)
    log = open(out / "log.jsonl", "a")

    def record(entry):
        entry.update(step=step, windows=step * args.batch, minutes=round(elapsed / 60, 2), lr=sched.get_last_lr()[0])
        log.write(json.dumps(entry) + "\n")
        log.flush()
        print(json.dumps(entry), flush=True)

    def save(name):
        torch.save({"net": net.state_dict(), "opt": opt.state_dict(), "sched": sched.state_dict(), "step": step,
                    "elapsed": elapsed, "width": args.width, **({"ema": ema.state_dict()} if ema else {})},
                   out / f"{name}.tmp")
        (out / f"{name}.tmp").rename(out / name)

    def weights(name):
        """The weights alone, for export.py (the moving average when there is one)."""
        torch.save({"net": (ema.module if ema else net).state_dict(), "step": step, "width": args.width}, out / name)

    if step == 0:
        record(validate(ema.module if ema else net, teacher, front, val, dev))
    started = time.time() - elapsed
    running = []
    for mix, music in loader:
        if step >= args.steps:
            break
        mix, music = mix.to(dev), music.to(dev)
        mix_mag, music_mag = front(mix, music)
        target = teacher(mix_mag)
        pred = net(mix_mag)
        a, b, c, _ = losses(pred, target, mix_mag, music_mag)
        loss = (args.mask_weight * a + b + args.music_weight * c).mean()
        opt.zero_grad(set_to_none=True)
        loss.backward()
        opt.step()
        sched.step()
        if ema is not None:
            ema.update_parameters(net)
        step += 1
        elapsed = time.time() - started
        running.append([a.mean().item(), b.mean().item(), c.mean().item()])
        if step % 50 == 0:
            r = np.mean(running, 0)
            running = []
            record({"train_mask_l1": r[0], "train_weighted": r[1], "train_music": r[2],
                    "windows_per_s": round(step * args.batch / elapsed, 2)})
        if step % args.val_every == 0 or step == args.steps:
            record(validate(ema.module if ema else net, teacher, front, val, dev))
            save("last.pt")
        if step % args.save_every == 0 or step == args.steps:
            weights(f"step-{step:06d}.pt")
    save("last.pt")
    weights("final.pt")


if __name__ == "__main__":
    main()
