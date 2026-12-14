'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const createRenderer = require('./render.js');
const frames = 8082648;
const block = 44100 * 4;

function checksum(data) {
  for (let i = 0; i < data.length; i++) if (data[i] === 0) data[i] = 0;
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function main() {
  const render = await createRenderer(fs.readFileSync(__dirname + '/engine.wasm'));
  const file = fs.openSync(process.argv[2] || 'channels.f32', 'w');
  const expected = [];
  try {
    console.time('Song');
    for (let start = 0; start < frames; start += block) {
      const size = Math.min(block, frames - start);
      const pcm = render(start, size);
      const interleaved = new Float32Array(pcm.length);
      const mix = new Float32Array(size * 2);
      for (let ch = 0; ch < 32; ch++) {
        for (let i = 0; i < size; i++) {
          const value = pcm[ch * size + i];
          interleaved[32 * i + ch] = value;
          mix[(ch % 2) * size + i] += value;
        }
      }
      if (!mix.every(Number.isFinite)) throw Error('Invalid output at frame ' + start);
      expected.push([checksum(pcm), checksum(mix)]);
      fs.writeSync(file, interleaved);
    }
    console.timeEnd('Song');
    fs.writeFileSync(process.argv[3] || 'expected.json', JSON.stringify(expected, null, 2));
    for (const index of [12, 1, 37, 0, 28, 34, 45]) {
      const start = index * block;
      console.time('Seek ' + index);
      const pcm = render(start, Math.min(block, frames - start));
      console.timeEnd('Seek ' + index);
      if (checksum(pcm) !== expected[index][0]) throw Error('Mismatched seek ' + index);
    }
  } finally {
    fs.closeSync(file);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
