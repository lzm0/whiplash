"""Compile a SuperCollider NRT bundle list to the browser graph/score format.

Input: 32-output, 64-frame block size, 44.1 kHz Whiplash score.
No audio or audio stem is loaded. All outputs are independent of scsynth.

Wire format, little endian i32 unless specified:
  ndefs nevents
  for each definition:
    name layer ncoeffs ncontrols nunits coeffs[f32]
    for each unit: name rate special nin nout (source, output)[nin] rates[nout]
  for each event: block sampleOffset definitionIndex lastBlock controls[f32]
  name = i32 byte length and ASCII bytes, padded with 1..4 zeros for alignment.
Input source -1 means a constant. Layer 16 = master at the tail of group 1.
"""

from collections import Counter, defaultdict
import json
from pathlib import Path
import struct
import math
import hashlib

LAYERS = "kick bass brass lead clap hat snare sweep shaker horn pluck stab pad subdrop whistle bell master".split()
AUXILIARY = {"hornRoom": "horn", "brassLip": "brass", "hatStack": "hat", "partialStack": None}
SR, BLOCK = 44100, 64
TICKS = BLOCK * (1 << 32) // SR


def timecode(stamp):
    # SC_World.cpp's NRT algorithm uses inclusive end ticks and a fixed
    # (truncated) number of OSC ticks per block. It rounds diffTime to f32
    # before taking floor. The difference in ticks is exactly representable.
    b = max(0, (stamp - 1) // TICKS)
    diff = (stamp - b * TICKS) * (SR / (1 << 32)) + 0.5
    return b, min(BLOCK - 1, int(struct.unpack("f", struct.pack("f", diff))[0]))


class Reader:
    def __init__(self, data):
        self.data, self.pos = data, 0

    def raw(self, size):
        start = self.pos
        self.pos += size
        assert self.pos <= len(self.data)
        return self.data[start : self.pos]

    def read(self, fmt):
        s = struct.Struct(">" + fmt)
        return s.unpack(self.raw(s.size))

    def pstring(self):
        return self.raw(self.read("B")[0]).decode("ascii")

    def string(self):
        start = self.pos
        end = self.data.index(0, start)
        self.pos = (end + 4) & ~3
        return self.data[start:end].decode("ascii")

    def complete(self):
        return self.pos == len(self.data)


def ints(*values):
    return struct.pack("<%di" % len(values), *values)


def floats(values):
    return struct.pack("<%df" % len(values), *values)


def string(value):
    raw = value.encode("ascii")
    return ints(len(raw)) + raw + bytes(4 - len(raw) % 4)


def synthdef(blob, unit_counts, ops):
    src = Reader(blob)
    assert src.read("4sih") == (b"SCgf", 2, 1)
    name = src.pstring()
    # The resonance patch follows the bus of its parent note.
    layer = -1 if name == "partialStack" else LAYERS.index(AUXILIARY.get(name, name))
    constants = src.read("%df" % src.read("i")[0])
    defaults = src.read("%df" % src.read("i")[0])
    controls = {src.pstring(): src.read("i")[0] for _ in range(src.read("i")[0])}
    (nunit,) = src.read("i")
    graph = bytearray(
        string(name)
        + ints(layer, len(constants), len(defaults), nunit)
        + floats(constants)
    )
    rates = []
    calls = []
    for i in range(nunit):
        unit = src.pstring()
        rate, nin, nout, special = src.read("Biih")
        inputs = src.read("%di" % (2 * nin))
        outputs = src.read("%dB" % nout)
        for source, output in zip(inputs[::2], inputs[1::2]):
            assert -1 <= source < i and 0 <= output < (
                len(constants) if source < 0 else len(rates[source])
            )
        graph += string(unit) + ints(rate, special, nin, nout) + ints(*inputs, *outputs)
        rates.append(outputs)
        if rate in (1, 2):
            calls.append((i, BLOCK if rate == 2 else 1, unit))
        unit_counts[unit] += 1
        if unit in ("BinaryOpUGen", "UnaryOpUGen"):
            ops[unit][special] += 1
    assert src.read("h") == (0,) and src.complete()
    return (
        graph,
        calls,
        dict(name=name, layer=layer, controls=controls, defaults=defaults, units=nunit),
    )


def messages(src):
    prev = 0
    while not src.complete():
        bundle = Reader(src.raw(src.read("i")[0]))
        header, stamp = bundle.read("8sQ")
        assert header == b"#bundle\0" and stamp >= prev
        prev = stamp
        time = timecode(stamp)
        while not bundle.complete():
            r = Reader(bundle.raw(bundle.read("i")[0]))
            if r.data.startswith(b"\x00"):
                assert r.data == bytes(4) + b",\0\0\0"
                continue
            address, fmt = r.string(), r.string()
            assert fmt.startswith(",")
            yield time, address, fmt[1:], r
            assert r.complete(), (
                address,
                fmt,
                len(r.data),
                r.pos,
                r.data[r.pos :][:10],
            )


def controls(fmt, r, meta):
    v = list(meta["defaults"])
    names = meta["controls"]
    assert len(fmt) % 2 == 0
    for key, val in zip(fmt[::2], fmt[1::2]):
        assert key in "si" and val in "if"
        index = names[r.string()] if key == "s" else r.read("i")[0]
        v[index] = r.read(val)[0]
    if meta["layer"] == -1:
        assert v[names["out"]] in range(0, 32, 2)
    elif meta["layer"] < 16:
        assert v[names["out"]] == meta["layer"] * 2
    return v


def main(source, dest):
    defs, notes = bytearray(), bytearray()
    meta, layers = {}, Counter()
    unit_counts, ops = Counter(), defaultdict(Counter)
    programs = {}
    n = 0
    for (block, offset), address, fmt, r in messages(Reader(source.read_bytes())):
        if address == "/g_new":
            assert fmt == "iii" and r.read("iii") == (1, 0, 0)
        elif address == "/d_recv":
            assert fmt == "b"
            graph, calls, info = synthdef(r.raw(r.read("i")[0]), unit_counts, ops)
            r.pos = (r.pos + 3) & ~3  # OSC blob padding
            defs += graph
            programs[info["name"]] = calls
            assert info["name"] not in meta
            info["id"] = len(meta)
            meta[info["name"]] = info
        elif address == "/s_new":
            assert fmt.startswith("siii")
            m = meta[r.string()]
            master = m["layer"] == 16
            assert r.read("iii") == (-1, int(master), 1)
            values = controls(fmt[4:], r, m)
            # Keep the release and a guard for OffsetOut and the master follower.
            dur = 183.28 if master else values[m["controls"]["dur"]]
            last = block + math.ceil((dur + 0.25) * SR / BLOCK)
            notes += ints(block, offset, m["id"], last) + floats(values)
            layers[m["name"]] += 1
            n += 1
        else:
            raise ValueError(address)
    assert set(meta) == set(layers) == set(LAYERS) | set(AUXILIARY)
    write_kernels(programs, dest.with_name("kernels.h"))
    dest.write_bytes(ints(len(meta), n) + defs + notes)
    # Zig cannot see the .incbin dependency. Include a digest in the
    # assembly input so editing controls always invalidates its cache.
    digest = hashlib.sha256(dest.read_bytes()).hexdigest()
    assembly = Path("program.S.in").read_text()
    Path("program.S").write_text(f'// {digest}\n' + assembly)
    dest.with_suffix(".json").write_text(
        json.dumps(
            dict(
                sampleRate=SR,
                blockSize=BLOCK,
                length=8082648,
                layers=LAYERS,
                events=n,
                offset=8 + len(defs),
                definitions=meta,
                counts=layers,
                units=unit_counts,
                operators=ops,
            ),
            indent=2,
        )
        + "\n"
    )
    print("Definitions", len(meta), "events", n, "bytes", dest.stat().st_size)
    print("UGens:", dict(unit_counts))
    print(
        "Binary/Unary special numbers:",
        {op: sorted(values) for op, values in ops.items()},
    )


def write_kernels(programs, output):
    """Lower the ordered audio/control units of each SC graph to WebAssembly via C++."""
    with output.open("w") as f:
        print("// Generated by score.py from the compiled SynthDefs.", file=f)
        print("static void process(int instrument, Unit** units) {", file=f)
        print("    switch (instrument) {", file=f)
        for instrument, name in enumerate(programs):
            print(f"    case {instrument}: // {name}", file=f)
            for index, frames, unit in programs[name]:
                print(
                    f"        units[{index}]->mCalcFunc(units[{index}], {frames}); // {unit}",
                    file=f,
                )
            print("        break;", file=f)
        print("    }\n}", file=f)


if __name__ == "__main__":
    main(Path("performance.osc"), Path("program.bin"))
