from pathlib import Path

head = Path("sc/include/common/SC_Endian.h")
s = head.read_text()
s = s.replace("#elif defined(_WIN32)", "#elif defined(_WIN32) || defined(__wasm__)")
head.write_text(s)
head = Path("sc/include/plugin_interface/SC_SndBuf.h")
head.write_text(
    head.read_text().replace(
        "return val1 + val2 * pfrac;",
        "return float(double(val1) + double(val2) * double(pfrac));",
    )
)
base = Path("sc/external_libraries/nova-simd")
f = base / "vec/vec_base.hpp"
s = (
    f.read_text()
    .replace("WrappedType diff = 0;", "WrappedType diff = start;")
    .replace("u.f[i] = start + diff;", "u.f[i] = diff;")
    .replace(
        "return diff;\n    }\n\n    WrappedType set_exp",
        "return size * slope;\n    }\n\n    WrappedType set_exp",
    )
)
s = s.replace(
    "return arg1 * arg2 + arg3;",
    "vec result; for(int k=0;k<vec::size;k++) result.set(k, double(arg1.get(k))*double(arg2.get(k))+arg3.get(k)); return result;",
)
f.write_text(s)
f = base / "simd_ternary_arithmetic.hpp"
f.write_text(
    f.read_text().replace(
        "return value * mul + add;",
        "return float_type(double(value) * double(mul) + add);",
    )
)
f = Path("sc/server/plugins/MulAddUGens.cpp")
f.write_text(
    f.read_text().replace(
        "(in0(0) * in0(1)) + in0(2)", "float(double(in0(0)) * double(in0(1)) + in0(2))"
    )
)
