#!/bin/bash
set -eo pipefail
cd "$(dirname "$0")"
export ZIG_GLOBAL_CACHE_DIR="$PWD/.zig-global" ZIG_LOCAL_CACHE_DIR="$PWD/.zig-local"
mkdir -p obj
# The sclang compiler writes the same NRT events used by the desktop renderer.
if [[ "${1:-}" != --reuse-osc ]]; then
  if [[ -z "$SCLANG" && -x /Applications/SuperCollider.app/Contents/MacOS/sclang ]]; then
    SCLANG=/Applications/SuperCollider.app/Contents/MacOS/sclang
  fi
  "${SCLANG:-sclang}" -D Whiplash.scd compile
fi
python3 -B score.py
if [[ ! -d sc ]]; then
  mkdir sc
  tar -xzf vendor/sc-3.14.1.tar.gz -C sc --strip-components 1
  tar -xzf vendor/nova.tar.gz -C sc/external_libraries/nova-simd --strip-components 1
  python3 prepare.py
fi
flags=(
  -target wasm32-wasi -mexec-model=reactor -O3 -msimd128 -DNDEBUG
  -DSTATIC_PLUGINS -std=c++17 -fno-exceptions -fno-rtti
  -fno-strict-aliasing -ffp-contract=off -fwrapv
  -Isc/include/plugin_interface -Isc/include/common -Isc/include/server
  -Isc/common -Isc/external_libraries/boost -Isc/external_libraries/nova-simd
  -Wno-unused-command-line-argument -Wno-deprecated-declarations -Wno-nullability-completeness
)
files=(sc/server/plugins/{IO,LF,Osc,Filter,MulAdd,BinaryOp,UnaryOp,Delay,Pan,Noise,Reverb}UGens.cpp
       sc/common/Samp.cpp)

# Keep the vendor diagnostics with each object. Show them if a compile fails.
compile() {
  local file=$1 object="obj/${1##*/}.o" extra=()
  if [[ "$file" == engine.cpp || ! -e "$object" || "$file" -nt "$object" || build.sh -nt "$object" ]]; then
    echo "Compiling $file"
    if [[ $file == *LFUGens* ]]; then extra=(-DNOVA_SIMD); fi
    if ! zig c++ "${flags[@]}" "${extra[@]}" -c "$file" -o "$object" >"$object.log" 2>&1; then
      tail -40 "$object.log" >&2
      return 1
    fi
  fi
}

pids=()
objects=()
failed=0
for file in "${files[@]}"; do
  objects+=("obj/${file##*/}.o")
  compile "$file" &
  pids+=($!)
  if [[ ${#pids[@]} -ge 5 ]]; then
    wait "${pids[0]}" || failed=1
    pids=("${pids[@]:1}")
  fi
done
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
if [[ $failed != 0 ]]; then exit 1; fi

# The score and the generated execution plan are linked into one module.
zig cc -target wasm32-wasi -c program.S -o obj/program.o
compile engine.cpp
zig c++ "${flags[@]}" "${objects[@]}" obj/engine.cpp.o obj/program.o -o engine.wasm -Wl,--export=init \
  -Wl,--export=seek -Wl,--export=render -Wl,--export-memory -Wl,--strip-all
echo 'Built engine.wasm'
