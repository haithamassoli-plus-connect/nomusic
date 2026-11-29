"""Checks of tools/detector.py's data handling, without its data: python tests/detector_check.py
(with tools/detector-requirements.txt installed)."""

import os
import sys
import tempfile
import zipfile

import numpy as np
import soundfile as sf

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools"))
import detector  # noqa: E402

# The gate: a window the detector scores negative is skipped for sure only if the carry into it is known.
gate = lambda s, changed, k: tuple(v.tolist() for v in detector.gate(np.array(s, float), np.array(changed), ["a"] * len(k), np.array(k)))
assert gate([1, -1], [True, True], [0, 1]) == ([True, True], [True, True])  # carried
assert gate([-1], [True], [1]) == ([False], [False])  # its window before was not sampled
assert gate([-1, -1, -1], [True, True, True], [4, 5, 6]) == ([False] * 3, [False] * 3)  # the unknown carry goes on
assert gate([-1, -1, -1], [True, False, True], [4, 5, 6]) == ([False] * 3, [False, False, True])  # until an unchanged window
assert gate([-1], [True], [0]) == ([False], [True])  # nothing before the first window
assert gate([-1, 1], [True, True], [2, 3]) == ([False, True], [False, True])

with tempfile.TemporaryDirectory() as data:
    # A sermon missing from the cache is not looked for on YouTube.
    try:
        detector.audio(data, "sat_2")
        raise AssertionError("no error")
    except FileNotFoundError:
        pass

    # fetch_real rebuilds the missing sermons, not only when none is there, and keeps the ones it has.
    os.makedirs(f"{data}/audio")
    sf.write(f"{data}/audio/sat_1.wav", np.full(100, 0.5), 16000)
    sf.write(f"{data}/audio/sat_2.wav", np.full(100, 0.5), 16000)
    with open(f"{data}/audio/sat_2.wav", "r+b") as f:  # interrupted: the header says 100 frames
        f.truncate(os.path.getsize(f"{data}/audio/sat_2.wav") - 100)
    detector.episodes = lambda: {v: {"split": "train"} for v in ["sat_1", "sat_2", "abc"]}
    fetched = []

    def download(url, path):
        fetched.append(url)
        if url == detector.SAT:
            with zipfile.ZipFile(path, "w") as z:
                for sermon in (1, 2):
                    for part in (2, 10):  # numeric, not alphabetical, order
                        sf.write(f"{data}/seg.wav", np.full(10, part / 100), 16000)
                        z.write(f"{data}/seg.wav", f"SAT/audio dataset/sermon_{sermon}/{part}_x.wav")

    real_download, detector.download = detector.download, download
    detector.fetch_real(data)
    detector.download = real_download
    assert np.allclose(sf.read(f"{data}/audio/sat_2.wav")[0], [0.02] * 10 + [0.1] * 10, atol=1e-4)
    assert np.allclose(sf.read(f"{data}/audio/sat_1.wav")[0], 0.5, atol=1e-4)  # kept
    assert fetched[0] == detector.SAT and not os.path.exists(f"{data}/audio/sat_2.part.wav")

    # A calibration missing a recording's labels or judgement fails in strict mode; a judgement of other windows fails.
    labels = f"{data}/labels"
    os.makedirs(labels)
    detector.episodes = lambda: {"abc": {"split": "calib", "programme": "p"}}
    open(f"{labels}/abc.judge.npz", "w").close()  # orphan
    try:
        detector.real(labels, "calib", strict=True)
        raise AssertionError("no error")
    except SystemExit as error:
        assert "not labelled and judged: abc" in str(error)
    np.savez(f"{labels}/abc.npz", k=np.array([0, 1]), aud_1=np.zeros(1))
    mi = np.array([[np.nan] * 64, [0] * 64])
    for judgement in ({"k": np.array([0, 2]), "mi": mi}, {"mi": mi[::-1]}):  # of other windows, with k or without
        np.savez(f"{labels}/abc.judge.npz", **judgement)
        try:
            detector.real(labels, "calib", strict=True)
            raise AssertionError("no error")
        except SystemExit as error:
            assert "other windows" in str(error)

print("detector checks passed")
