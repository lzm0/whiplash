// The compiled module contains the entire instrument graph and score.
// This adapter converts SuperCollider's 64-frame vectors to planar blocks.
async function createRenderer(binary) {
  const channels = 32;
  const quantum = 64;
  const unavailable = () => 8; // WASI EBADF. The DSP has no file handles.
  const { instance } = await WebAssembly.instantiate(binary, {
    wasi_snapshot_preview1: {
      fd_close: unavailable,
      fd_fdstat_get: unavailable,
      fd_seek: unavailable,
      fd_write: unavailable,
      proc_exit(code) {
        throw Error('SuperCollider DSP exit ' + code);
      },
    },
  });
  const dsp = instance.exports;
  dsp._initialize();
  const error = dsp.init();
  if (error) {
    const name = new Uint8Array(dsp.memory.buffer, error, 64);
    throw Error('Missing UGen ' + new TextDecoder().decode(name).split('\0')[0]);
  }

  // A continuous run can reuse the last incomplete vector. On a seek the
  // server rebuilds any overlapping voices before the first requested frame.
  const tail = new Float32Array(channels * quantum);
  let next = -1,
    remaining = 0;

  return function render(start, frames) {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(frames) ||
      start < 0 ||
      frames < 1 ||
      start + frames > 8082648
    ) {
      throw RangeError('Render outside the score');
    }
    const pcm = new Float32Array(channels * frames);
    let done = 0;
    if (start !== next) {
      remaining = 0;
      dsp.seek(start - (start % quantum));
    } else if (remaining) {
      done = Math.min(remaining, frames);
      for (let i = 0; i < channels; i++) {
        const at = (i + 1) * quantum - remaining;
        pcm.set(tail.subarray(at, at + done), i * frames);
      }
      remaining -= done;
    }
    while (done < frames) {
      const skip = (start + done) % quantum;
      const need = frames - done + skip;
      const n = Math.min(16384, Math.ceil(need / quantum) * quantum);
      const pointer = dsp.render(n);
      if (!pointer) throw Error('Invalid render length');
      // A new voice can grow linear memory, invalidating earlier views.
      const vector = new Float32Array(dsp.memory.buffer, pointer, n * channels);
      const used = Math.min(need, n);
      remaining = n - used;
      for (let i = 0; i < channels; i++) {
        const at = n * i;
        pcm.set(vector.subarray(at + skip, at + used), i * frames + done);
        if (remaining) {
          tail.set(vector.subarray(at + used, at + n), (i + 1) * quantum - remaining);
        }
      }
      done += used - skip;
    }
    next = start + frames;
    return pcm;
  };
}

if (typeof module !== 'undefined') module.exports = createRenderer;
